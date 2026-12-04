/**
 * One-off maintenance backfill for doctor commission ledger data.
 *
 * It re-runs the application's own recalculation
 * (services/api.ts -> recalculatePatientDoctorCommissions) for every patient
 * that has doctor_commission_entries rows or payments, so stored ledger rows and
 * treatments.doctor_earnings are rebuilt with the current commission rules - for
 * example the earliest-first MLS deduction in utils/doctorCommissionLedger.ts.
 *
 * Examples:
 *   npx tsx scripts/recalculateAllCommissions.ts --dry-run
 *   npx tsx scripts/recalculateAllCommissions.ts --yes
 *   npx tsx scripts/recalculateAllCommissions.ts --yes --location=<location-uuid> --from=2026-01-01 --to=2026-12-31
 *   npx tsx scripts/recalculateAllCommissions.ts --yes --patients=<patient-uuid>,<patient-uuid> --verbose
 *
 * Optional environment variables (the browser app keeps using the hardcoded
 * defaults in services/supabase.ts):
 *   SUPABASE_URL               project to recalculate against
 *   SUPABASE_SERVICE_ROLE_KEY  service-role key (bypasses RLS, recommended)
 *   SUPABASE_ANON_KEY          anon key fallback (the app's normal access path)
 *
 * Recalculation is idempotent - unchanged rows are diffed and skipped - so an
 * interrupted run can simply be started again.
 */

import { pathToFileURL } from 'node:url';
import { mapWithConcurrency } from '../utils/reportBatching';

const PAGE_SIZE = 1000;
const DEFAULT_CONCURRENCY = 2;
const MAX_CONCURRENCY = 8;
const DEFAULT_RETRIES = 1;
const MAX_RETRIES = 5;
const PROGRESS_EVERY = 10;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export type RecalculateCommissionsOptions = {
  locationId: string;
  from: string;
  to: string;
  patientIds: string[];
  limit: number;
  concurrency: number;
  retries: number;
  ledgerOnly: boolean;
  dryRun: boolean;
  confirmed: boolean;
  verbose: boolean;
  help: boolean;
};

export type SupabaseRuntimeConfig = { url?: string; key?: string };

type ScopedTableQuery<T> = (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>;

export const USAGE = [
  'Usage: npx tsx scripts/recalculateAllCommissions.ts [options]',
  '',
  'Rebuilds doctor_commission_entries and treatments.doctor_earnings with the',
  "application's current commission rules for every discovered patient.",
  '',
  'Options:',
  '  --dry-run            Discover the scope and print it without writing anything',
  '  --yes                Confirm the write run (writes are skipped otherwise)',
  '  --location=<uuid>    Only patients with treatments/ledger rows at this location',
  '  --from=YYYY-MM-DD    Only patients with ledger rows or payments on/after this date',
  '  --to=YYYY-MM-DD      Only patients with ledger rows or payments on/before this date',
  '  --patients=<ids>     Explicit comma-separated patient ids (skips discovery)',
  '  --limit=<n>          Stop after n patients (default 0 = all)',
  '  --concurrency=<n>    Patients recalculated in parallel (default 2, max 8)',
  '  --retries=<n>        Retries per patient after a failure (default 1, max 5)',
  '  --ledger-only        Skip the payments scan during discovery (faster)',
  '  --verbose            Log every patient instead of every 10th',
  '  --help               Show this help',
  '',
  'Environment (optional):',
  '  SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_ANON_KEY)',
  '  Without them the defaults configured in services/supabase.ts are used.'
].join('\n');

const log = (...parts: unknown[]): void => {
  console.log(`[${new Date().toISOString()}]`, ...parts);
};

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const readFlagValue = (flag: string, raw: string): string => {
  const value = String(raw ?? '').trim();
  if (!value) throw new Error(`${flag} expects a value (use ${flag}=<value>).`);
  return value;
};

const readInteger = (flag: string, raw: string, min: number, max: number): number => {
  const value = Number(readFlagValue(flag, raw));
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${flag} expects an integer between ${min} and ${max}.`);
  }
  return value;
};

const readDate = (flag: string, raw: string): string => {
  const value = readFlagValue(flag, raw);
  // Round-tripping through Date rejects impossible calendar dates such as
  // 2026-02-30 that still match the digit pattern.
  const parsed = new Date(`${value}T00:00:00Z`);
  const normalized = Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString().slice(0, 10);
  if (!DATE_PATTERN.test(value) || normalized !== value) {
    throw new Error(`${flag} expects a valid calendar date in YYYY-MM-DD format.`);
  }
  return value;
};

export const parseArgs = (argv: string[]): RecalculateCommissionsOptions => {
  const options: RecalculateCommissionsOptions = {
    locationId: '',
    from: '',
    to: '',
    patientIds: [],
    limit: 0,
    concurrency: DEFAULT_CONCURRENCY,
    retries: DEFAULT_RETRIES,
    ledgerOnly: false,
    dryRun: false,
    confirmed: false,
    verbose: false,
    help: false
  };

  argv.forEach((argument) => {
    const separatorIndex = argument.indexOf('=');
    const flag = separatorIndex === -1 ? argument : argument.slice(0, separatorIndex);
    const rawValue = separatorIndex === -1 ? '' : argument.slice(separatorIndex + 1);

    switch (flag) {
      case '--location':
        options.locationId = readFlagValue(flag, rawValue);
        break;
      case '--from':
        options.from = readDate(flag, rawValue);
        break;
      case '--to':
        options.to = readDate(flag, rawValue);
        break;
      case '--patients':
        options.patientIds = readFlagValue(flag, rawValue).split(',').map((id) => id.trim()).filter(Boolean);
        break;
      case '--limit':
        options.limit = readInteger(flag, rawValue, 0, Number.MAX_SAFE_INTEGER);
        break;
      case '--concurrency':
        options.concurrency = readInteger(flag, rawValue, 1, MAX_CONCURRENCY);
        break;
      case '--retries':
        options.retries = readInteger(flag, rawValue, 0, MAX_RETRIES);
        break;
      case '--ledger-only':
        options.ledgerOnly = true;
        break;
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--yes':
      case '-y':
        options.confirmed = true;
        break;
      case '--verbose':
      case '-v':
        options.verbose = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${argument}`);
    }
  });

  if (options.from && options.to && options.from > options.to) {
    throw new Error('--from must be on or before --to.');
  }

  return options;
};

export const isWithinDateRange = (date: string | null | undefined, from: string, to: string): boolean => {
  const value = String(date || '').trim().slice(0, 10);
  if (!value) return !from && !to;
  if (from && value < from) return false;
  if (to && value > to) return false;
  return true;
};

export const applySupabaseEnvironment = (env: NodeJS.ProcessEnv = process.env): void => {
  const url = String(env.SUPABASE_URL || '').trim();
  const key = String(env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || '').trim();
  if (!url && !key) return;
  if (!url || !key) {
    throw new Error(
      'Set both SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_ANON_KEY), or neither to use the project configured in services/supabase.ts.'
    );
  }
  (globalThis as typeof globalThis & { __SUPABASE_CONFIG__?: SupabaseRuntimeConfig }).__SUPABASE_CONFIG__ = { url, key };
};

export type PatientScopeEntry = {
  patientId: string;
  ledgerRows: number;
  paymentRows: number;
  locationIds: Set<string>;
};

type LedgerScopeRow = { patient_id: string | null; location_id: string | null; payment_date: string | null };
type PaymentScopeRow = { patient_id: string | null; payment_date: string | null; created_at: string | null };
type TreatmentLocationRow = { patient_id: string | null; location_id: string | null };

const isMissingRelation = (error: unknown): boolean => {
  const candidate = error as { code?: string; message?: string } | null;
  const message = String(candidate?.message || '').toLowerCase();
  return candidate?.code === '42P01'
    || message.includes('does not exist')
    || message.includes('could not find the table')
    || message.includes('schema cache');
};

const fetchAllRows = async <T,>(label: string, query: ScopedTableQuery<T>): Promise<T[]> => {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await query(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Failed to read ${label}: ${error.message || String(error)}`);
    const page = data || [];
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
  }
};

/**
 * Discovers every patient that has ledger rows or payments, remembering how many
 * rows each patient contributed so the plan/summary output is meaningful.
 */
export const collectPatientScope = async (
  supabase: any,
  options: RecalculateCommissionsOptions
): Promise<Map<string, PatientScopeEntry>> => {
  const scope = new Map<string, PatientScopeEntry>();
  const ensureEntry = (patientId: string): PatientScopeEntry => {
    const existing = scope.get(patientId);
    if (existing) return existing;
    const created: PatientScopeEntry = { patientId, ledgerRows: 0, paymentRows: 0, locationIds: new Set<string>() };
    scope.set(patientId, created);
    return created;
  };

  // Payments have no location column, so a location filter is resolved through
  // the patient's treatments (the same location_id the ledger stores).
  const patientsAtLocation = new Set<string>();
  if (options.locationId) {
    const treatmentRows = await fetchAllRows<TreatmentLocationRow>('treatments', (from, to) => supabase
      .from('treatments')
      .select('patient_id, location_id')
      .eq('location_id', options.locationId)
      .order('id', { ascending: true })
      .range(from, to));
    treatmentRows.forEach((row) => {
      if (row.patient_id) patientsAtLocation.add(String(row.patient_id));
    });
    log(`Location filter ${options.locationId}: ${patientsAtLocation.size} patient(s) with treatments there.`);
  }

  let ledgerRows: LedgerScopeRow[] = [];
  try {
    ledgerRows = await fetchAllRows<LedgerScopeRow>('doctor_commission_entries', (from, to) => {
      let query = supabase
        .from('doctor_commission_entries')
        .select('patient_id, location_id, payment_date')
        .order('id', { ascending: true });
      if (options.from) query = query.gte('payment_date', options.from);
      if (options.to) query = query.lte('payment_date', options.to);
      return query.range(from, to);
    });
  } catch (error) {
    if (!isMissingRelation(error)) throw error;
    log('WARN: doctor_commission_entries is not installed; discovering patients from payments only.');
  }

  ledgerRows.forEach((row) => {
    const patientId = row.patient_id ? String(row.patient_id) : '';
    if (!patientId) return;
    if (options.locationId && String(row.location_id || '') !== options.locationId) return;
    const entry = ensureEntry(patientId);
    entry.ledgerRows += 1;
    if (row.location_id) entry.locationIds.add(String(row.location_id));
  });

  if (!options.ledgerOnly) {
    const paymentRows = await fetchAllRows<PaymentScopeRow>('payments', (from, to) => supabase
      .from('payments')
      .select('patient_id, payment_date, created_at')
      .order('id', { ascending: true })
      .range(from, to));
    paymentRows.forEach((row) => {
      const patientId = row.patient_id ? String(row.patient_id) : '';
      if (!patientId) return;
      if (options.locationId && !patientsAtLocation.has(patientId)) return;
      const paymentDate = row.payment_date || (row.created_at ? String(row.created_at).slice(0, 10) : '');
      if (!isWithinDateRange(paymentDate, options.from, options.to)) return;
      ensureEntry(patientId).paymentRows += 1;
    });
  }

  return scope;
};

export const selectTargets = (
  scope: Map<string, PatientScopeEntry>,
  options: RecalculateCommissionsOptions
): PatientScopeEntry[] => {
  const targets = options.patientIds.length > 0
    ? options.patientIds.map((patientId) => scope.get(patientId) || {
        patientId,
        ledgerRows: 0,
        paymentRows: 0,
        locationIds: new Set<string>()
      })
    : Array.from(scope.values()).sort((left, right) => left.patientId.localeCompare(right.patientId));
  return options.limit > 0 ? targets.slice(0, options.limit) : targets;
};

export type PatientRecalculationResult = {
  patientId: string;
  ledgerRowsBefore: number;
  entriesUpserted: number;
  entriesDeleted: number;
  treatmentsUpdated: number;
  treatmentsScanned: number;
  attempts: number;
  durationMs: number;
  error: string | null;
};

type RecalculatedTotals = {
  entriesUpserted: number;
  entriesDeleted: number;
  treatmentsUpdated: number;
  treatmentsScanned: number;
};

/**
 * Runs the recalculation sequentially per patient (bounded concurrency) with
 * per-patient retries. A failing patient never aborts the batch - the error is
 * captured so the run can finish and report everything that still needs work.
 */
export const runRecalculation = async (
  targets: PatientScopeEntry[],
  options: RecalculateCommissionsOptions,
  recalculate: (patientId: string) => Promise<RecalculatedTotals>
): Promise<PatientRecalculationResult[]> => {
  const total = targets.length;
  const maxAttempts = options.retries + 1;
  const startedAt = Date.now();
  let completed = 0;

  const reportProgress = (message: string): void => {
    completed += 1;
    if (!options.verbose && completed % PROGRESS_EVERY !== 0 && completed !== total) return;
    const elapsedSeconds = (Date.now() - startedAt) / 1000;
    const etaSeconds = completed > 0 ? (elapsedSeconds / completed) * (total - completed) : 0;
    log(`[${completed}/${total}] ${message} (${elapsedSeconds.toFixed(1)}s elapsed, ~${etaSeconds.toFixed(0)}s left)`);
  };

  return mapWithConcurrency(targets, options.concurrency, async (target) => {
    const patientStartedAt = Date.now();
    let lastError = '';

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const summary = await recalculate(target.patientId);
        const result: PatientRecalculationResult = {
          patientId: target.patientId,
          ledgerRowsBefore: target.ledgerRows,
          entriesUpserted: summary.entriesUpserted,
          entriesDeleted: summary.entriesDeleted,
          treatmentsUpdated: summary.treatmentsUpdated,
          treatmentsScanned: summary.treatmentsScanned,
          attempts: attempt,
          durationMs: Date.now() - patientStartedAt,
          error: null
        };
        reportProgress(`patient ${target.patientId}: entries +${result.entriesUpserted} -${result.entriesDeleted}, treatments updated ${result.treatmentsUpdated}`);
        return result;
      } catch (error) {
        lastError = describeError(error);
        if (attempt < maxAttempts) {
          log(`Retrying patient ${target.patientId} (attempt ${attempt + 1}/${maxAttempts}): ${lastError}`);
          await delay(500 * attempt);
        }
      }
    }

    const failed: PatientRecalculationResult = {
      patientId: target.patientId,
      ledgerRowsBefore: target.ledgerRows,
      entriesUpserted: 0,
      entriesDeleted: 0,
      treatmentsUpdated: 0,
      treatmentsScanned: 0,
      attempts: maxAttempts,
      durationMs: Date.now() - patientStartedAt,
      error: lastError || 'Unknown error'
    };
    reportProgress(`patient ${target.patientId}: FAILED - ${failed.error}`);
    return failed;
  });
};

const formatCount = (value: number): string => value.toLocaleString('en-US');

export const printSummary = (results: PatientRecalculationResult[], elapsedMs: number): number => {
  const failures = results.filter((result) => result.error);
  const changed = results.filter((result) => !result.error
    && (result.entriesUpserted > 0 || result.entriesDeleted > 0 || result.treatmentsUpdated > 0));
  const totals = results.reduce((sum, result) => ({
    treatments: sum.treatments + result.treatmentsScanned,
    upserted: sum.upserted + result.entriesUpserted,
    deleted: sum.deleted + result.entriesDeleted,
    earnings: sum.earnings + result.treatmentsUpdated
  }), { treatments: 0, upserted: 0, deleted: 0, earnings: 0 });

  console.log('');
  log(`Recalculation finished in ${(elapsedMs / 1000).toFixed(1)}s`);
  console.log(`  patients processed         : ${formatCount(results.length)}`);
  console.log(`  patients with changes      : ${formatCount(changed.length)}`);
  console.log(`  treatments scanned         : ${formatCount(totals.treatments)}`);
  console.log(`  ledger rows upserted       : ${formatCount(totals.upserted)}`);
  console.log(`  ledger rows deleted        : ${formatCount(totals.deleted)}`);
  console.log(`  treatment earnings updated : ${formatCount(totals.earnings)}`);
  console.log(`  errors                     : ${formatCount(failures.length)}`);
  failures.slice(0, 20).forEach((failure) => {
    console.log(`   - ${failure.patientId}: ${failure.error}`);
  });
  if (failures.length > 20) {
    console.log(`   ... and ${formatCount(failures.length - 20)} more; re-run the same command to retry (recalculation is idempotent).`);
  }

  return failures.length > 0 ? 1 : 0;
};

export const main = async (argv: string[] = process.argv.slice(2)): Promise<number> => {
  let options: RecalculateCommissionsOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`Argument error: ${describeError(error)}\n`);
    console.error(USAGE);
    return 2;
  }

  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  try {
    applySupabaseEnvironment();
  } catch (error) {
    console.error(`Configuration error: ${describeError(error)}`);
    return 2;
  }

  // Imported only after the optional environment override is applied, because
  // services/supabase.ts reads it while the client is initialised.
  const { supabase, supabaseUrl } = await import('../services/supabase');
  const { recalculatePatientDoctorCommissions } = await import('../services/api');
  log(`Supabase project: ${supabaseUrl}`);

  let targets: PatientScopeEntry[];
  let scopeTotals = { ledgerRows: 0, paymentRows: 0 };
  const explicitPatients = options.patientIds.length > 0;
  try {
    if (explicitPatients) {
      log(`Using ${options.patientIds.length} explicit patient id(s); skipping discovery.`);
      targets = selectTargets(new Map(), options);
    } else {
      log('Discovering patients with ledger rows or payments...');
      const scope = await collectPatientScope(supabase, options);
      targets = selectTargets(scope, options);
      scopeTotals = targets.reduce((sum, target) => ({
        ledgerRows: sum.ledgerRows + target.ledgerRows,
        paymentRows: sum.paymentRows + target.paymentRows
      }), { ledgerRows: 0, paymentRows: 0 });
    }
  } catch (error) {
    console.error(`Discovery failed: ${describeError(error)}`);
    return 1;
  }

  console.log('');
  if (explicitPatients) {
    log(`Scope: ${formatCount(targets.length)} explicitly requested patient(s)`);
  } else {
    log(`Scope: ${formatCount(targets.length)} patient(s) | ledger rows ${formatCount(scopeTotals.ledgerRows)} | payments ${formatCount(scopeTotals.paymentRows)}`);
  }
  log(`Filters: location=${options.locationId || '(any)'} from=${options.from || '(any)'} to=${options.to || '(any)'} limit=${options.limit > 0 ? options.limit : '(none)'}`);
  log(`Concurrency: ${options.concurrency} | retries: ${options.retries}`);

  if (targets.length === 0) {
    log('Nothing to do.');
    return 0;
  }

  if (options.dryRun) {
    log('Dry run: no ledger rows or treatment earnings were written.');
    return 0;
  }

  if (!options.confirmed) {
    log('Refusing to write without --yes. Review the scope above, then re-run with --yes to apply it.');
    return 0;
  }

  const startedAt = Date.now();
  const results = await runRecalculation(targets, options, recalculatePatientDoctorCommissions);
  return printSummary(results, Date.now() - startedAt);
};

const isExecutedDirectly = (): boolean => {
  const entry = process.argv[1];
  if (!entry) return false;
  const normalize = (value: string): string => decodeURIComponent(value).replace(/\\/g, '/').toLowerCase();
  try {
    return normalize(pathToFileURL(entry).href) === normalize(import.meta.url);
  } catch {
    return false;
  }
};

if (isExecutedDirectly()) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`Fatal: ${describeError(error)}`);
      process.exitCode = 1;
    });
}
