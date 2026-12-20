// SECURITY-MANIFEST-REVIEW-P1A — manifest validator regressions (scripts/check-security-gates.mjs).
// SGE-*: every entry's expiry must be a real YYYY-MM-DD calendar date, valid through that UTC day and
// expired from the next; anything else fails closed, whatever the evidenceType or status. The pure
// cases pass a fixed reference date (no clock); the CLI cases run the real checker against a synthetic
// manifest in a temp directory, using dates far enough from any real "today" (2000-01-01 / 2999-12-31)
// to stay deterministic. No real manifest, scanner, network or secret value is involved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { checkExpiry, reconcileGitleaks, normalizeGitleaks } from '../../scripts/check-security-gates.mjs';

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

// ---- SGH-*: commit-bound history-only gitleaks allowance (untracked vendored bundle) ----

const C1 = 'a'.repeat(40);
const C2 = 'b'.repeat(40);
const VP = 'knowledge-work-plugins/partner-built/zoom-plugin';
const CUR = [{ rule: 'gcp-api-key', file: 'firebase-applet-config.json', line: 3 }];
const HO = [{ rule: 'curl-auth-header', file: `${VP}/skills/a.md`, line: 10, commit: C1 }];
const hist = (...fs) => fs.map((f) => ({ commit: '', ...f }));

test('SGH-01 a history finding matches a history-only tuple only with the same commit', () => {
  const at = (commit) => reconcileGitleaks(CUR, { history: hist({ ...HO[0], commit }), expectedHistory: HO });
  assert.deepEqual(at(C1), []);
  assert.match(at(C2).join('\n'), /gitleaks history: UNEXPECTED secret finding in vendored path: curl-auth-header .*a\.md:10/);
  assert.match(at('').join('\n'), /UNEXPECTED/, 'a commit-less report never satisfies a commit-bound tuple');
});

test('SGH-02 a history-only tuple never authorizes a current-tree finding', () => {
  const p = reconcileGitleaks(CUR, { current: [...CUR, { ...HO[0], commit: '' }], expectedHistory: HO });
  assert.match(p.join('\n'), /gitleaks current-tree: UNEXPECTED secret finding in vendored path/);
});

test('SGH-03 a new line or rule in the same history-only path is rejected', () => {
  for (const f of [{ ...HO[0], line: 11 }, { ...HO[0], rule: 'generic-api-key' }]) {
    assert.match(reconcileGitleaks(CUR, { history: hist(f), expectedHistory: HO }).join('\n'), /UNEXPECTED/, JSON.stringify(f));
  }
});

test('SGH-04 existing commit-less history-only tuples keep rule+file+line matching', () => {
  const legacy = [{ rule: 'gcp-api-key', file: 'dist/x.js', line: 1 }];
  assert.deepEqual(reconcileGitleaks(CUR, { history: hist({ ...legacy[0], commit: C2 }), expectedHistory: legacy }), []);
});

test('SGH-05 normalizeGitleaks carries the reporting commit (empty in --no-git mode)', () => {
  assert.deepEqual(normalizeGitleaks([{ RuleID: 'r', File: '/repo/a', StartLine: 2, Commit: C1 }, { RuleID: 'r', File: '/scan/a', StartLine: 2 }]),
    [{ rule: 'r', file: 'a', line: 2, commit: C1 }, { rule: 'r', file: 'a', line: 2, commit: '' }]);
});

const hoEntry = (extra = {}) => base('K-HO', {
  evidenceType: 'gitleaks', path: VP, historyOnly: true, historyOnlyFindingCount: 1,
  historyOnlyFindings: [{ rule: 'curl-auth-header', file: `${VP}/skills/a.md`, line: 10, commit: C1 }], ...extra,
});

test('SGH-06 a well-formed history-only entry passes although its path is absent from the checkout', () => {
  const r = gates([...Object.values(KINDS), hoEntry()]);
  assert.equal(r.code, 0, r.out);
});

test('SGH-07 a malformed history-only entry fails closed', () => {
  const t = (x) => hoEntry({ historyOnlyFindings: [{ rule: 'curl-auth-header', file: `${VP}/skills/a.md`, line: 10, commit: C1, ...x }] });
  const cases = [
    [hoEntry({ expectedFindings: [{ rule: 'r', file: 'docs/fixture.md', line: 1 }] }), /must carry no expectedFindings or containingFiles/],
    [hoEntry({ containingFiles: [{ file: 'docs/fixture.md', blobOid: OID }] }), /must carry no expectedFindings or containingFiles/],
    [hoEntry({ historyOnlyFindings: [], historyOnlyFindingCount: 0 }), /requires a non-empty historyOnlyFindings/],
    [hoEntry({ historyOnlyFindingCount: 2 }), /historyOnlyFindingCount \(2\) != historyOnlyFindings\.length \(1\)/],
    [t({ commit: undefined }), /40-hex commit/], [t({ commit: 'abc' }), /40-hex commit/], [t({ line: 0 }), /positive integer line/],
    [t({ file: 'src/app.ts' }), /outside the entry path/],
    [hoEntry({ historyOnlyFindingCount: 2, historyOnlyFindings: [HO[0], HO[0]].map((h) => ({ ...h, file: `${VP}/skills/a.md` })) }), /duplicate history-only finding/],
    [hoEntry({ expiry: 'never' }), /K-HO: expiry must be a real YYYY-MM-DD calendar date/],
    [hoEntry({ expiry: '2000-01-01' }), /K-HO: entry expired/],
    [base('K-HO', { evidenceType: 'manual_static', path: 'src/app.ts', historyOnly: true }), /historyOnly is only valid on a gitleaks entry/],
  ];
  for (const [entry, re] of cases) {
    const r = gates([...Object.values(KINDS), entry]);
    assert.equal(r.code, 1, `${re}: ${r.out}`);
    assert.match(r.out, re);
  }
});

test('SGH-08 the real manifest: the untracked bundle has only its 31 commit-bound history tuples, no current allowance', () => {
  const m = JSON.parse(readFileSync(join(ROOT, 'docs/phase-4/m2-security-gate-manifest.json'), 'utf8'));
  const ho = m.findings.filter((f) => f.historyOnly === true);
  assert.deepEqual(ho.map((f) => [f.id, f.expiry, f.historyOnlyFindingCount, f.historyOnlyFindings.length]), [['TMPOS-VENDORED-PLUGIN-BUNDLE-HISTORY', '2027-02-28', 31, 31]]);
  assert.ok(ho[0].historyOnlyFindings.every((h) => h.commit === '2d8d8401ddcf8bf433befac9ac77b3ee8c1cb53a' && h.file.startsWith(`${VP}/`)));
  assert.equal(m.findings.some((f) => f.id === 'TMPOS-VENDORED-PLUGIN-BUNDLE'), false, 'the current-tree exception is retired, not renewed');
  const current = m.findings.flatMap((f) => [...(f.expectedFindings || []), ...(f.containingFiles || [])]);
  assert.equal(current.some((x) => x.file.startsWith('knowledge-work-plugins/')), false);
});
