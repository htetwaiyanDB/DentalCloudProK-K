import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applySupabaseEnvironment,
  isWithinDateRange,
  parseArgs,
  runRecalculation,
  selectTargets,
  type PatientScopeEntry
} from './recalculateAllCommissions';

const scopeEntry = (patientId: string, overrides: Partial<PatientScopeEntry> = {}): PatientScopeEntry => ({
  patientId,
  ledgerRows: 0,
  paymentRows: 0,
  locationIds: new Set<string>(),
  ...overrides
});

describe('recalculateAllCommissions script', () => {
  describe('parseArgs', () => {
    it('defaults to a read-only scope that writes nothing', () => {
      expect(parseArgs([])).toEqual({
        locationId: '',
        from: '',
        to: '',
        patientIds: [],
        limit: 0,
        concurrency: 2,
        retries: 1,
        ledgerOnly: false,
        dryRun: false,
        confirmed: false,
        verbose: false,
        help: false
      });
    });

    it('parses filters and the write confirmation', () => {
      const options = parseArgs([
        '--yes',
        '--location=loc-1',
        '--from=2026-01-01',
        '--to=2026-03-31',
        '--limit=25',
        '--concurrency=4',
        '--retries=0',
        '--ledger-only',
        '--verbose'
      ]);

      expect(options).toMatchObject({
        confirmed: true,
        locationId: 'loc-1',
        from: '2026-01-01',
        to: '2026-03-31',
        limit: 25,
        concurrency: 4,
        retries: 0,
        ledgerOnly: true,
        verbose: true
      });
    });

    it('splits explicit patient ids and drops blank entries', () => {
      expect(parseArgs(['--patients=a, b ,,c']).patientIds).toEqual(['a', 'b', 'c']);
    });

    it('rejects unsafe or malformed input', () => {
      expect(() => parseArgs(['--unknown'])).toThrow(/Unknown argument/);
      expect(() => parseArgs(['--concurrency=99'])).toThrow(/between 1 and 8/);
      expect(() => parseArgs(['--retries=10'])).toThrow(/between 0 and 5/);
      expect(() => parseArgs(['--from=2026-13-01'])).toThrow(/YYYY-MM-DD/);
      expect(() => parseArgs(['--from=2026-02-01', '--to=2026-01-01'])).toThrow(/--from must be on or before --to/);
      expect(() => parseArgs(['--limit'])).toThrow(/expects a value/);
    });
  });

  describe('isWithinDateRange', () => {
    it('keeps undated rows only when no range is requested', () => {
      expect(isWithinDateRange(null, '', '')).toBe(true);
      expect(isWithinDateRange(undefined, '2026-01-01', '')).toBe(false);
    });

    it('compares inclusive ISO boundaries', () => {
      expect(isWithinDateRange('2026-01-01', '2026-01-01', '2026-01-31')).toBe(true);
      expect(isWithinDateRange('2026-01-31', '2026-01-01', '2026-01-31')).toBe(true);
      expect(isWithinDateRange('2025-12-31', '2026-01-01', '')).toBe(false);
      expect(isWithinDateRange('2026-02-01T10:00:00Z', '', '2026-01-31')).toBe(false);
    });
  });

  describe('applySupabaseEnvironment', () => {
    afterEach(() => {
      delete (globalThis as typeof globalThis & { __SUPABASE_CONFIG__?: unknown }).__SUPABASE_CONFIG__;
    });

    it('leaves the built-in project configuration untouched without env vars', () => {
      applySupabaseEnvironment({} as NodeJS.ProcessEnv);
      expect((globalThis as typeof globalThis & { __SUPABASE_CONFIG__?: unknown }).__SUPABASE_CONFIG__).toBeUndefined();
    });

    it('prefers the service-role key and requires a matching url', () => {
      applySupabaseEnvironment({
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-key',
        SUPABASE_ANON_KEY: 'anon-key'
      } as NodeJS.ProcessEnv);

      expect((globalThis as typeof globalThis & { __SUPABASE_CONFIG__?: unknown }).__SUPABASE_CONFIG__).toEqual({
        url: 'https://example.supabase.co',
        key: 'service-key'
      });
      expect(() => applySupabaseEnvironment({ SUPABASE_URL: 'https://example.supabase.co' } as NodeJS.ProcessEnv))
        .toThrow(/both SUPABASE_URL/);
    });
  });

  describe('selectTargets', () => {
    const scope = new Map<string, PatientScopeEntry>([
      ['patient-b', scopeEntry('patient-b', { ledgerRows: 2, paymentRows: 1, locationIds: new Set(['loc-1']) })],
      ['patient-a', scopeEntry('patient-a', { paymentRows: 3 })]
    ]);

    it('sorts discovered patients and applies the limit', () => {
      expect(selectTargets(scope, parseArgs(['--limit=1'])).map((target) => target.patientId)).toEqual(['patient-a']);
      expect(selectTargets(scope, parseArgs([])).map((target) => target.patientId)).toEqual(['patient-a', 'patient-b']);
    });

    it('honours explicit patient ids even when discovery did not return them', () => {
      const targets = selectTargets(scope, parseArgs(['--patients=patient-z,patient-b']));

      expect(targets.map((target) => target.patientId)).toEqual(['patient-z', 'patient-b']);
      expect(targets[0]).toMatchObject({ ledgerRows: 0, paymentRows: 0 });
      expect(targets[1].ledgerRows).toBe(2);
    });
  });

  describe('runRecalculation', () => {
    it('retries a failing patient and keeps processing the rest', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const attempts: Record<string, number> = {};

      const results = await runRecalculation(
        [scopeEntry('patient-a'), scopeEntry('patient-b')],
        parseArgs(['--retries=1', '--concurrency=1']),
        async (patientId) => {
          attempts[patientId] = (attempts[patientId] || 0) + 1;
          if (patientId === 'patient-b' && attempts[patientId] === 1) throw new Error('temporary failure');
          return {
            entriesUpserted: patientId === 'patient-a' ? 2 : 1,
            entriesDeleted: 0,
            treatmentsUpdated: 1,
            treatmentsScanned: 1
          };
        }
      );

      expect(attempts).toEqual({ 'patient-a': 1, 'patient-b': 2 });
      expect(results.map((result) => ({
        patientId: result.patientId,
        error: result.error,
        attempts: result.attempts,
        entriesUpserted: result.entriesUpserted
      }))).toEqual([
        { patientId: 'patient-a', error: null, attempts: 1, entriesUpserted: 2 },
        { patientId: 'patient-b', error: null, attempts: 2, entriesUpserted: 1 }
      ]);
    });

    it('records a patient that keeps failing without aborting the batch', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});

      const results = await runRecalculation(
        [scopeEntry('patient-a')],
        parseArgs(['--retries=0']),
        async () => {
          throw new Error('permission denied');
        }
      );

      expect(results).toEqual([
        expect.objectContaining({ patientId: 'patient-a', error: 'permission denied', attempts: 1, entriesUpserted: 0 })
      ]);
    });
  });
});
