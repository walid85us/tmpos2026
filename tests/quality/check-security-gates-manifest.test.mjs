// SECURITY-MANIFEST-REVIEW-P1A — manifest validator regressions (scripts/check-security-gates.mjs).
// SGE-*: every entry's expiry must be a real YYYY-MM-DD calendar date, valid through that UTC day and
// expired from the next; anything else fails closed, whatever the evidenceType or status. The pure
// cases pass a fixed reference date (no clock); the CLI cases run the real checker against a synthetic
// manifest in a temp directory, using dates far enough from any real "today" (2000-01-01 / 2999-12-31)
// to stay deterministic. No real manifest, scanner, network or secret value is involved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { checkExpiry } from '../../scripts/check-security-gates.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHECKER = join(ROOT, 'scripts', 'check-security-gates.mjs');
const MALFORMED = /expiry must be a real YYYY-MM-DD calendar date/;
const e = (expiry, id = 'E') => ({ id, expiry });
const ok = (expiry, today) => assert.deepEqual(checkExpiry(e(expiry), today), [], `${expiry} @ ${today}`);
const expired = (expiry, today) => assert.match(checkExpiry(e(expiry), today).join('\n'), /E: entry expired/, `${expiry} @ ${today}`);
const malformed = (expiry) => assert.match(checkExpiry(e(expiry), '2026-12-20').join('\n'), MALFORMED, String(JSON.stringify(expiry)));

test('SGE-01 a valid date is accepted through its expiry day and rejected from the next UTC day', () => {
  ok('2027-01-31', '2026-12-20');
  ok('2026-12-31', '2026-12-31');      // expiry day itself
  expired('2026-12-31', '2027-01-01'); // the following day (year boundary)
  ok('2027-01-31', '2027-01-31');
  expired('2027-01-31', '2027-02-01'); // month boundary
  expired('2000-01-01', '2026-12-20');
});

test('SGE-02 a missing or empty expiry fails closed', () => {
  for (const v of [undefined, null, '']) malformed(v);
  assert.match(checkExpiry({ id: 'E' }, '2026-12-20').join('\n'), MALFORMED, 'key absent');
});

test('SGE-03 a non-string expiry fails closed (it never reaches a string comparison)', () => {
  for (const v of [20270131, 2027, 0, true, false, {}, [], ['2027-01-31'], { y: 2027 }]) malformed(v);
});

test('SGE-04 a string in any other format fails closed', () => {
  for (const v of ['never', 'TBD', 'n/a', '2027/01/31', '31-01-2027', '01-31-2027', '20270131', '2027-1-31', '2027-01-1',
    '2027-01-31T00:00:00Z', '2027-01-31 ', ' 2027-01-31', '2027-01-31\n', '+02027-01-31', '２０２７-０１-３１', '2027-01-31x']) malformed(v);
});

test('SGE-05 an impossible calendar date fails closed', () => {
  for (const v of ['2027-02-29', '2027-02-30', '2027-04-31', '2027-13-01', '2027-00-10', '2027-01-00', '2027-01-32', '2027-99-99']) malformed(v);
});

test('SGE-06 leap-year boundaries follow the Gregorian calendar', () => {
  for (const v of ['2028-02-29', '2400-02-29']) ok(v, '2026-12-20');
  ok('2000-02-29', '2000-02-29'); // divisible by 400: a real day (and so expired, not malformed, after it)
  for (const v of ['2027-02-29', '2100-02-29', '1900-02-29']) malformed(v);
  ok('2028-02-29', '2028-02-29');
  expired('2028-02-29', '2028-03-01');
});

test('SGE-07 9999-12-31 is a real date and passes: duration is a governance policy, not this rule', () => {
  ok('9999-12-31', '2026-12-20');
});

test('SGE-08 a malformed reference date fails closed instead of comparing', () => {
  for (const today of [undefined, '', '2026-12-32', 20261220, 'now']) {
    assert.match(checkExpiry(e('2027-01-31'), today).join('\n'), /cannot evaluate expiry/, String(today));
  }
});

// ---- CLI: every entry kind the validator accepts, through the real checker ----
const OID = '0'.repeat(40);
const base = (id, extra) => ({
  id, fingerprint: `fixture:${id}`, severity: 'low', gate: 'G-FIXTURE', milestone: 'M0', rationale: 'synthetic fixture',
  compensatingControl: 'none', removalCriterion: 'none', expiry: '2999-12-31', status: 'open', ...extra,
});
const KINDS = {
  'manual_static': base('K-MANUAL', { evidenceType: 'manual_static', path: 'src/app.ts' }),
  'manual_static resolved': base('K-RESOLVED', { evidenceType: 'manual_static', path: 'src/app.ts', status: 'resolved', removalEvidence: 'fixture' }),
  'semgrep loose': base('K-SG-LOOSE', { evidenceType: 'semgrep', rule: 'fixture-rule', path: 'src/app.ts' }),
  'semgrep exact': base('K-SG-EXACT', {
    evidenceType: 'semgrep', rule: 'tmpos-raw-cardholder-data-field', path: 'server/fixture.test.ts', severity: 'high', blocker: true,
    ownerApproval: 'fixture', expectedFindingCount: 1, expectedFindings: [{ rule: 'tmpos-raw-cardholder-data-field', file: 'server/fixture.test.ts', line: 1 }],
    containingFiles: [{ file: 'server/fixture.test.ts', blobOid: OID }],
  }),
  'gitleaks': base('K-GL', {
    evidenceType: 'gitleaks', path: 'docs/fixture.md', expectedFindingCount: 1,
    expectedFindings: [{ rule: 'generic-api-key', file: 'docs/fixture.md', line: 1 }], containingFiles: [{ file: 'docs/fixture.md', blobOid: OID }],
  }),
  'dependency_audit': base('K-DEP', { evidenceType: 'dependency_audit', package: 'fixture-pkg', advisories: ['GHSA-0000-0000-0000'], scope: 'dev', reachability: 'dev_only' }),
  'runtime_test': base('K-RT', { evidenceType: 'runtime_test' }),
  'emulator_test': base('K-EMU', { evidenceType: 'emulator_test' }),
};

function gates(findings) {
  const dir = mkdtempSync(join(tmpdir(), 'sg-manifest-'));
  try {
    for (const f of ['src/app.ts', 'server/fixture.test.ts', 'docs/fixture.md']) { mkdirSync(join(dir, dirname(f)), { recursive: true }); writeFileSync(join(dir, f), 'fixture\n'); }
    mkdirSync(join(dir, 'docs/phase-4'), { recursive: true });
    const policy = { evidenceTypes: ['semgrep', 'dependency_audit', 'gitleaks', 'manual_static', 'runtime_test', 'emulator_test'] };
    writeFileSync(join(dir, 'docs/phase-4/m2-security-gate-manifest.json'), JSON.stringify({ schema: 'fixture', policy, findings }));
    const env = { ...process.env };
    delete env.SEMGREP_RESULTS; delete env.GITLEAKS_CURRENT; delete env.GITLEAKS_HISTORY;
    const r = spawnSync(process.execPath, [CHECKER], { cwd: dir, env, encoding: 'utf8' });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const withExpiry = (kind, expiry) => Object.entries(KINDS).map(([k, f]) => {
  if (k !== kind) return f;
  const g = { ...f };
  if (expiry === undefined) delete g.expiry; else g.expiry = expiry;
  return g;
});

test('SGE-09 the all-valid synthetic manifest passes (control for SGE-10/11)', () => {
  const r = gates(Object.values(KINDS));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /manifest OK — 8 itemized findings/);
});

test('SGE-10 a malformed expiry fails the gate on every entry kind and status', () => {
  for (const kind of Object.keys(KINDS)) {
    for (const v of [undefined, '', 'never', 20270131, '2027-1-31', '2027-02-30', '2027-01-31T00:00:00Z']) {
      const r = gates(withExpiry(kind, v));
      assert.equal(r.code, 1, `${kind} ${JSON.stringify(v)}: ${r.out}`);
      assert.match(r.out, new RegExp(`${KINDS[kind].id}: expiry must be a real YYYY-MM-DD calendar date`), `${kind} ${JSON.stringify(v)}`);
    }
  }
});

test('SGE-11 a past expiry fails the gate on every entry kind and status', () => {
  for (const kind of Object.keys(KINDS)) {
    const r = gates(withExpiry(kind, '2000-01-01'));
    assert.equal(r.code, 1, `${kind}: ${r.out}`);
    assert.match(r.out, new RegExp(`${KINDS[kind].id}: entry expired \\(2000-01-01 <`), kind);
  }
});
