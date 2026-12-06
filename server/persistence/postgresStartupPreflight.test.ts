// Phase 4.0 M6-ENTRY-P1 — postgresStartupPreflight.ts: the pure judgments (evaluateRuntimeLogin,
// evaluateMigrationLedger), the pinned constants (REQUIRED_MIGRATIONS, APPROVED_ROLE_GRANTS) bound to the
// real migration files, and createPostgresStartupPreflight over a FAKE SupervisedPgClient — no database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APPROVED_ROLE_GRANTS, LEDGER_READ_GRANT, LEDGER_READ_POLICY, PREFLIGHT_BOUNDS, REQUIRED_MIGRATIONS, RUNTIME_PRIVILEGE_ROLES,
  createPostgresStartupPreflight, evaluateMigrationLedger, evaluateParameterLogging, evaluateRuntimeLogin,
} from './postgresStartupPreflight.js';
import type {
  LedgerFacts, LedgerRowFacts, LedgerViolation, MembershipFacts, ParameterLoggingFacts, ReachedRoleFacts, RuntimeLoginFacts, RuntimeLoginViolation,
} from './postgresStartupPreflight.js';
import type { PgTransactionScope, SupervisedPgClient, TransactionBounds } from './supervisedPgClient.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = resolve(HERE, '..', 'platform-identity', 'migrations');

// --- A. REQUIRED_MIGRATIONS and APPROVED_ROLE_GRANTS, bound to the real migration files ------------------

// M6 public function search_path (migration 040): 001..040, each pinned to its up file's sha256.
test('the migrations directory holds exactly the up files 001..040, and REQUIRED_MIGRATIONS is each one\'s sha256', () => {
  const upFiles = readdirSync(MIGRATIONS_DIR).filter((f) => /\.up\.sql$/.test(f));
  const versions = upFiles.map((f) => /^(\d{3})_/.exec(f)?.[1]).sort();
  assert.deepEqual(versions, Array.from({ length: 40 }, (_, i) => String(i + 1).padStart(3, '0')),
    'the up files are exactly 001..040: a new migration must update the pin');
  assert.deepEqual(REQUIRED_MIGRATIONS.map((m) => m.version), versions, 'REQUIRED_MIGRATIONS names the same versions, in order');
  for (const { version, checksum } of REQUIRED_MIGRATIONS) {
    const file = upFiles.find((f) => f.startsWith(`${version}_`));
    assert.ok(file !== undefined, `an up file for ${version} exists`);
    const bytes = readFileSync(join(MIGRATIONS_DIR, file as string));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    assert.equal(checksum, sha256, `REQUIRED_MIGRATIONS[${version}] is the migration engine's own sha256 of the up file`);
    assert.match(checksum, /^[0-9a-f]{64}$/, `${version}: a lowercase hex sha256 digest`);
  }
  assert.ok(Object.isFrozen(REQUIRED_MIGRATIONS));
});

test('APPROVED_ROLE_GRANTS is sorted, unique, and every line is role|a-or-r|type|identity|privileges with a known role', () => {
  // Sorted field by field (role, kind, type, identity, privileges), not as one joined string with '|'
  // separators — under a plain string sort a space (in "table column") would sort before the pipe that
  // follows "table", which is not the order the list is kept in.
  const byField = (a: string, b: string): number => {
    const pa = a.split('|');
    const pb = b.split('|');
    for (let i = 0; i < 5; i++) {
      if (pa[i] < pb[i]) return -1;
      if (pa[i] > pb[i]) return 1;
    }
    return 0;
  };
  assert.deepEqual([...APPROVED_ROLE_GRANTS].sort(byField), [...APPROVED_ROLE_GRANTS], 'sorted');
  assert.equal(new Set(APPROVED_ROLE_GRANTS).size, APPROVED_ROLE_GRANTS.length, 'unique');
  const knownRoles = new Set(Object.keys(RUNTIME_PRIVILEGE_ROLES));
  assert.deepEqual([...knownRoles].sort(), ['tmpos_app', 'tmpos_audit_writer']);
  for (const line of APPROVED_ROLE_GRANTS) {
    const parts = line.split('|');
    assert.equal(parts.length, 5, `${line}: role|kind|type|identity|privileges`);
    const [role, kind, type, identity] = parts;
    assert.ok(knownRoles.has(role), `${line}: a known role`);
    assert.ok(kind === 'a' || kind === 'r', `${line}: kind is 'a' or 'r'`);
    assert.ok(type.length > 0, `${line}: a non-empty object type`);
    assert.ok(identity.length > 0, `${line}: a non-empty identity`);
  }
  assert.ok(Object.isFrozen(APPROVED_ROLE_GRANTS));
});

// --- B. evaluateRuntimeLogin: the least-privilege facts -----------------------------------------------

const BASE_LOGIN = Object.freeze({
  canLogin: true, superuser: false, createRole: false, createDb: false, replication: false, bypassRls: false, inherit: true, ownRole: true,
});
const BASE_MEMBERSHIPS: readonly MembershipFacts[] = Object.freeze([
  Object.freeze({ role: 'tmpos_app', adminOption: false, inheritOption: true }),
  Object.freeze({ role: 'tmpos_audit_writer', adminOption: false, inheritOption: true }),
]);
const BASE_REACHED: readonly ReachedRoleFacts[] = Object.freeze([
  Object.freeze({ role: 'tmpos_app', canLogin: false, unsafeAttribute: false, marker: RUNTIME_PRIVILEGE_ROLES.tmpos_app }),
  Object.freeze({ role: 'tmpos_audit_writer', canLogin: false, unsafeAttribute: false, marker: RUNTIME_PRIVILEGE_ROLES.tmpos_audit_writer }),
]);
const BASE_FACTS: RuntimeLoginFacts = Object.freeze({
  login: BASE_LOGIN,
  memberships: BASE_MEMBERSHIPS,
  reached: BASE_REACHED,
  loginOwned: 0,
  rolesOwned: 0,
  roleMemberships: 0,
  foreignDependencies: 0,
  publicExposure: 0,
  loginGrants: Object.freeze([LEDGER_READ_GRANT]),
  roleGrants: APPROVED_ROLE_GRANTS,
  databaseCreate: false,
  databaseTemporary: false,
  schemaCreate: 0,
});

test('evaluateRuntimeLogin: the exact approved least-privilege facts clear every check', () => {
  assert.deepEqual(evaluateRuntimeLogin(BASE_FACTS), []);
});

test('evaluateRuntimeLogin: one targeted case per violation code', () => {
  const cases: Array<[RuntimeLoginViolation, RuntimeLoginFacts]> = [
    ['login_unknown', { ...BASE_FACTS, login: null }],
    ['login_cannot_login', { ...BASE_FACTS, login: { ...BASE_LOGIN, canLogin: false } }],
    ['login_superuser', { ...BASE_FACTS, login: { ...BASE_LOGIN, superuser: true } }],
    ['login_createrole', { ...BASE_FACTS, login: { ...BASE_LOGIN, createRole: true } }],
    ['login_createdb', { ...BASE_FACTS, login: { ...BASE_LOGIN, createDb: true } }],
    ['login_replication', { ...BASE_FACTS, login: { ...BASE_LOGIN, replication: true } }],
    ['login_bypassrls', { ...BASE_FACTS, login: { ...BASE_LOGIN, bypassRls: true } }],
    ['login_role_switched', { ...BASE_FACTS, login: { ...BASE_LOGIN, ownRole: false } }],
    ['login_owns_objects', { ...BASE_FACTS, loginOwned: 1 }],
    ['login_privilege_unexpected', { ...BASE_FACTS, loginGrants: [LEDGER_READ_GRANT, 'a|table|public.foo|SELECT'] }],
    ['login_ledger_read_missing', { ...BASE_FACTS, loginGrants: [] }],
    ['membership_missing', { ...BASE_FACTS, memberships: [BASE_MEMBERSHIPS[0]] }],
    ['membership_unexpected', { ...BASE_FACTS, memberships: [...BASE_MEMBERSHIPS, { role: 'extra_role', adminOption: false, inheritOption: true }] }],
    ['membership_admin_option', { ...BASE_FACTS, memberships: [{ ...BASE_MEMBERSHIPS[0], adminOption: true }, BASE_MEMBERSHIPS[1]] }],
    ['membership_not_inherited', { ...BASE_FACTS, memberships: [{ ...BASE_MEMBERSHIPS[0], inheritOption: false }, BASE_MEMBERSHIPS[1]] }],
    ['role_attribute_unsafe', { ...BASE_FACTS, reached: [{ ...BASE_REACHED[0], unsafeAttribute: true }, BASE_REACHED[1]] }],
    ['role_attribute_unsafe', { ...BASE_FACTS, reached: [{ ...BASE_REACHED[0], canLogin: true }, BASE_REACHED[1]] }],
    ['role_marker_invalid', { ...BASE_FACTS, reached: [{ ...BASE_REACHED[0], marker: 'wrong-marker' }, BASE_REACHED[1]] }],
    ['role_marker_invalid', { ...BASE_FACTS, reached: [{ ...BASE_REACHED[0], marker: null }, BASE_REACHED[1]] }],
    ['role_owns_objects', { ...BASE_FACTS, rolesOwned: 1 }],
    ['role_membership_unexpected', { ...BASE_FACTS, roleMemberships: 1 }],
    ['foreign_database_dependency', { ...BASE_FACTS, foreignDependencies: 1 }],
    ['public_privilege_unexpected', { ...BASE_FACTS, publicExposure: 1 }],
    ['role_privilege_unexpected', { ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, 'tmpos_app|a|table|public.extra|SELECT'] }],
    ['database_create_privilege', { ...BASE_FACTS, databaseCreate: true }],
    ['database_temporary_privilege', { ...BASE_FACTS, databaseTemporary: true }],
    ['schema_create_privilege', { ...BASE_FACTS, schemaCreate: 1 }],
  ];
  for (const [code, facts] of cases) {
    assert.deepEqual(evaluateRuntimeLogin(facts), [code], `${code}: ${JSON.stringify(facts)}`);
  }
});

test('B1 evaluateRuntimeLogin: the ledger read policy is allowed beside the grant, never required; any other policy line is unexpected', () => {
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, loginGrants: [LEDGER_READ_GRANT, LEDGER_READ_POLICY] }), []);
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, loginGrants: [LEDGER_READ_GRANT] }), []);
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, loginGrants: [LEDGER_READ_POLICY] }), ['login_ledger_read_missing']);
  for (const other of [
    'r|policy|other_policy on public.schema_migrations|SELECT,PERMISSIVE,ROW SECURITY',
    'r|policy|tmpos_runtime_ledger_read on public.schema_migrations|ALL,PERMISSIVE,ROW SECURITY',
    'r|policy|tmpos_runtime_ledger_read on public.schema_migrations|SELECT,RESTRICTIVE,ROW SECURITY',
    'r|policy|tmpos_runtime_ledger_read on public.customers|SELECT,PERMISSIVE,ROW SECURITY',
  ]) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, loginGrants: [LEDGER_READ_GRANT, LEDGER_READ_POLICY, other] }),
      ['login_privilege_unexpected'], other);
  }
});

test('M7A-CUSTOMERS-P7: a runtime login that can still EXECUTE 023\'s profile read (024 revokes it) is refused; one missing a 024 grant is refused too', () => {
  const PROFILE_023 = 'tmpos_app|a|function|tmpos_customer_contact.m7a_contact_profile(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid)|EXECUTE';
  assert.ok(!APPROVED_ROLE_GRANTS.includes(PROFILE_023), 'not approved since 024: the runtime\'s only profile path is 024\'s');
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, PROFILE_023] }), ['role_privilege_unexpected'],
    'a database at 024 whose grant was given back');
  for (const line of [
    'tmpos_app|a|function|tmpos_customer_edit.m7a_customer_profile(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid)|EXECUTE',
    'tmpos_app|a|function|tmpos_customer_edit.m7a_customer_update(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.text,boolean,pg_catalog.text,boolean,pg_catalog.text)|EXECUTE',
    'tmpos_app|a|schema|tmpos_customer_edit|USAGE',
  ]) {
    assert.ok(APPROVED_ROLE_GRANTS.includes(line), line);
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: APPROVED_ROLE_GRANTS.filter((g) => g !== line) }), ['role_privilege_missing'], line);
  }
  // A database still at 023 (its profile grant present, 024's absent): both refusals at once.
  const at023 = [...APPROVED_ROLE_GRANTS.filter((g) => !g.includes('tmpos_customer_edit')), PROFILE_023];
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: at023 }).sort(), ['role_privilege_missing', 'role_privilege_unexpected']);
});

test('M7A-CUSTOMERS-P8: a runtime login missing either of 025\'s two grants is refused; a database at 024 (none of them) is refused', () => {
  const SEARCH_GRANTS = [
    'tmpos_app|a|function|tmpos_customer_search.m7a_customer_search(pg_catalog.text,pg_catalog.uuid,pg_catalog.text,pg_catalog.uuid,integer)|EXECUTE',
    'tmpos_app|a|schema|tmpos_customer_search|USAGE',
  ];
  assert.deepEqual(APPROVED_ROLE_GRANTS.filter((g) => g.includes('tmpos_customer_search')), SEARCH_GRANTS, 'exactly the two grants 025 issues');
  for (const line of SEARCH_GRANTS) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: APPROVED_ROLE_GRANTS.filter((g) => g !== line) }), ['role_privilege_missing'], line);
  }
  const at024 = APPROVED_ROLE_GRANTS.filter((g) => !g.includes('tmpos_customer_search'));
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: at024 }), ['role_privilege_missing'], 'the P7 database: the P8 runtime refuses it');
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, 'tmpos_app|a|function|tmpos_customer_search.m7a_customer_search_v2(pg_catalog.text)|EXECUTE'] }),
    ['role_privilege_unexpected'], 'a second search routine granted beside 025\'s');
  assert.equal(REQUIRED_MIGRATIONS[REQUIRED_MIGRATIONS.length - 1].version, '040', 'the newest required migration');
});

test('M5-INVOICES-AUTH-P1: a runtime login missing any of 026\'s three grants is refused; a database at 025 (none of them) is refused', () => {
  const INVOICE_GRANTS = [
    'tmpos_app|a|function|tmpos_role_invoice.m7a_invoice_role_level_set(pg_catalog.text,pg_catalog.text,pg_catalog.text,pg_catalog.uuid,bigint)|EXECUTE',
    'tmpos_app|a|function|tmpos_role_invoice.m7a_invoice_role_level_states(pg_catalog.uuid)|EXECUTE',
    'tmpos_app|a|schema|tmpos_role_invoice|USAGE',
  ];
  assert.deepEqual(APPROVED_ROLE_GRANTS.filter((g) => g.includes('tmpos_role_invoice')), INVOICE_GRANTS, 'exactly the three grants 026 issues');
  for (const line of INVOICE_GRANTS) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: APPROVED_ROLE_GRANTS.filter((g) => g !== line) }), ['role_privilege_missing'], line);
  }
  const at025 = APPROVED_ROLE_GRANTS.filter((g) => !g.includes('tmpos_role_invoice'));
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: at025 }), ['role_privilege_missing'], 'the 025 database: this runtime refuses it');
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, 'tmpos_app|a|function|tmpos_role_invoice.m7a_invoice_role_level_set_v2(pg_catalog.text)|EXECUTE'] }),
    ['role_privilege_unexpected'], 'a second Invoices routine granted beside 026\'s');
});

test('M7B-INVOICES-P1: a runtime login missing any of 028\'s grants still approved is refused; a database at 027 (none of them) is refused', () => {
  // 028 issued four grants; M7B-INVOICES-P1-R3's 031 revoked the first, its save routine's EXECUTE, and granted its own save
  // routine's in schema tmpos_invoice_edit instead, which M7B-INVOICES-P1-R4's 032 replaced in turn (the tests below pin them).
  // M7B-INVOICES-DISCARD-P1's 033 revoked the get's and the page's EXECUTE, granting its own open-only reads in schema
  // tmpos_invoice_discard instead (pinned below), so 028's schema USAGE is the one 028 grant still approved.
  const DRAFT_GRANTS = ['tmpos_app|a|schema|tmpos_invoice_draft|USAGE'];
  // M7B-INVOICES-P2: 029 added the edit routine's EXECUTE in the same schema and M7B-INVOICES-P2-R1's 030 moved it to its own
  // schema tmpos_invoice_edit; the test below pins it.
  assert.deepEqual(APPROVED_ROLE_GRANTS.filter((g) => g.includes('tmpos_invoice_draft') && !g.includes('m7b_invoice_draft_update(')), DRAFT_GRANTS,
    'exactly the one 028 grant 031 and 033 leave (the schema\'s USAGE) — no table privilege, no read routine of 028\'s');
  for (const line of DRAFT_GRANTS) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: APPROVED_ROLE_GRANTS.filter((g) => g !== line) }), ['role_privilege_missing'], line);
  }
  const at027 = APPROVED_ROLE_GRANTS.filter((g) => !g.includes('tmpos_invoice_draft') && !g.includes('tmpos_invoice_edit') && !g.includes('tmpos_invoice_discard'));
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: at027 }), ['role_privilege_missing'], 'the 027 database: this runtime refuses it');
  for (const extra of ['tmpos_app|a|table|tmpos_invoice_draft.invoice_draft|SELECT', 'tmpos_app|a|table|tmpos_invoice_draft.invoice_draft_line|INSERT']) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, extra] }), ['role_privilege_unexpected'], `a table privilege: ${extra}`);
  }
});

test('M7B-INVOICES-P2-R1: a runtime login missing either of 030\'s two grants is refused; a database at 029 (its edit EXECUTE, neither of 030\'s) is refused both ways; the trigger functions and the draft tables are granted nothing', () => {
  const EDIT_GRANTS = [
    'tmpos_app|a|function|tmpos_invoice_edit.m7b_invoice_draft_update_v2(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.uuid,pg_catalog.jsonb,bigint)|EXECUTE',
    'tmpos_app|a|schema|tmpos_invoice_edit|USAGE',
  ];
  const EDIT_029 = 'tmpos_app|a|function|tmpos_invoice_draft.m7b_invoice_draft_update(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.uuid,pg_catalog.jsonb,bigint)|EXECUTE';
  assert.deepEqual(APPROVED_ROLE_GRANTS.filter((g) => g.includes('tmpos_invoice_edit') && !g.includes('m7b_invoice_draft_create_v3(')), EDIT_GRANTS,
    'exactly the two grants 030 issues — none on its trigger function (032\'s save grant in the same schema is pinned below)');
  assert.deepEqual(APPROVED_ROLE_GRANTS.filter((g) => g.includes('m7b_invoice_draft_update(') || g.includes('m7b_invoice_draft_immutable(')), [],
    '029\'s edit EXECUTE is no longer approved: 030 revokes it, and its trigger function was never granted');
  for (const line of EDIT_GRANTS) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: APPROVED_ROLE_GRANTS.filter((g) => g !== line) }), ['role_privilege_missing'], line);
  }
  // The 029 database: none of 030's, 031's or 032's grants, 029's edit EXECUTE and 028's save EXECUTE.
  const at029 = [...APPROVED_ROLE_GRANTS.filter((g) => !EDIT_GRANTS.includes(g) && !g.includes('m7b_invoice_draft_create_v3(')), EDIT_029,
    'tmpos_app|a|function|tmpos_invoice_draft.m7b_invoice_draft_create(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.jsonb,bigint)|EXECUTE'];
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: at029 }), ['role_privilege_missing', 'role_privilege_unexpected'],
    'the 029 database: this runtime refuses it — 030\'s grants are missing and 029\'s is unexpected');
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, EDIT_029] }), ['role_privilege_unexpected'], '029\'s edit EXECUTE left beside 030\'s');
  for (const extra of [
    'tmpos_app|a|function|tmpos_invoice_draft.m7b_invoice_draft_immutable()|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_edit.m7b_invoice_level_guard()|EXECUTE',
    'tmpos_app|a|table|tmpos_invoice_draft.invoice_draft|UPDATE',
    'tmpos_app|a|table|tmpos_invoice_draft.invoice_draft_line|DELETE',
  ]) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, extra] }), ['role_privilege_unexpected'], extra);
  }
  assert.equal(REQUIRED_MIGRATIONS[REQUIRED_MIGRATIONS.length - 1].version, '040', 'the newest required migration');
});

test('M7B-INVOICES-P1-R3: 031\'s save EXECUTE, which 032 revokes, is no longer approved; a database at 030 (028\'s save EXECUTE, neither 031\'s nor 032\'s) is refused both ways', () => {
  const CREATE_032 = 'tmpos_app|a|function|tmpos_invoice_edit.m7b_invoice_draft_create_v3(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.jsonb,bigint)|EXECUTE';
  const CREATE_031 = 'tmpos_app|a|function|tmpos_invoice_edit.m7b_invoice_draft_create_v2(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.jsonb,bigint)|EXECUTE';
  const CREATE_028 = 'tmpos_app|a|function|tmpos_invoice_draft.m7b_invoice_draft_create(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.jsonb,bigint)|EXECUTE';
  assert.deepEqual(APPROVED_ROLE_GRANTS.filter((g) => g === CREATE_031 || g === CREATE_028), [],
    '031\'s and 028\'s save EXECUTE are no longer approved: 032 and 031 revoke them');
  const at030 = [...APPROVED_ROLE_GRANTS.filter((g) => g !== CREATE_032), CREATE_028];
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: at030 }), ['role_privilege_missing', 'role_privilege_unexpected'],
    'the 030 database: this runtime refuses it — 032\'s grant is missing and 028\'s save EXECUTE is unexpected');
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, CREATE_028] }), ['role_privilege_unexpected'], '028\'s save EXECUTE left beside 032\'s');
  assert.equal(REQUIRED_MIGRATIONS[REQUIRED_MIGRATIONS.length - 1].version, '040', 'the newest required migration');
});

test('M7B-INVOICES-P1-R4: a runtime login missing 032\'s one grant is refused; a database at 031 (031\'s save EXECUTE, not 032\'s) is refused both ways; the Customers guard\'s trigger function is granted nothing', () => {
  const CREATE_GRANT = 'tmpos_app|a|function|tmpos_invoice_edit.m7b_invoice_draft_create_v3(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.jsonb,bigint)|EXECUTE';
  const CREATE_031 = 'tmpos_app|a|function|tmpos_invoice_edit.m7b_invoice_draft_create_v2(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.jsonb,bigint)|EXECUTE';
  assert.deepEqual(APPROVED_ROLE_GRANTS.filter((g) => g.includes('m7b_invoice_draft_create')), [CREATE_GRANT],
    'exactly the one grant 032 issues — 031\'s save EXECUTE is no longer approved: 032 revokes it');
  assert.deepEqual(APPROVED_ROLE_GRANTS.filter((g) => g.includes('tmpos_invoice_edit')), [
    CREATE_GRANT,
    'tmpos_app|a|function|tmpos_invoice_edit.m7b_invoice_draft_update_v2(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.uuid,pg_catalog.jsonb,bigint)|EXECUTE',
    'tmpos_app|a|schema|tmpos_invoice_edit|USAGE',
  ], 'schema tmpos_invoice_edit: 032\'s save grant beside 030\'s two, nothing on either trigger function, and no further schema USAGE (030\'s serves all)');
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: APPROVED_ROLE_GRANTS.filter((g) => g !== CREATE_GRANT) }), ['role_privilege_missing'], CREATE_GRANT);
  const at031 = [...APPROVED_ROLE_GRANTS.filter((g) => g !== CREATE_GRANT), CREATE_031];
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: at031 }), ['role_privilege_missing', 'role_privilege_unexpected'],
    'the 031 database: this runtime refuses it — 032\'s grant is missing and 031\'s save EXECUTE is unexpected');
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, CREATE_031] }), ['role_privilege_unexpected'], '031\'s save EXECUTE left beside 032\'s');
  const GUARD_032 = 'tmpos_app|a|function|tmpos_invoice_edit.m7b_customers_level_guard()|EXECUTE';
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, GUARD_032] }), ['role_privilege_unexpected'], GUARD_032);
  assert.equal(REQUIRED_MIGRATIONS[REQUIRED_MIGRATIONS.length - 1].version, '040', 'the newest required migration');
});

test('M7B-INVOICES-DISCARD-P1 DSC-17 AC-12: a runtime login missing any of 033\'s four grants is refused; a database at 032 (028\'s get and page EXECUTE, none of 033\'s) is refused both ways; 028\'s reads left beside 033\'s, the guards, the anchor and the audit writer are granted nothing', () => {
  const DISCARD_GRANTS = [
    'tmpos_app|a|function|tmpos_invoice_discard.m7b_invoice_draft_discard(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint)|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_discard.m7b_invoice_draft_get_v2(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid)|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_discard.m7b_invoice_draft_page_v2(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,integer)|EXECUTE',
    'tmpos_app|a|schema|tmpos_invoice_discard|USAGE',
  ];
  const READS_028 = [
    'tmpos_app|a|function|tmpos_invoice_draft.m7b_invoice_draft_get(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid)|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_draft.m7b_invoice_draft_page(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,integer)|EXECUTE',
  ];
  assert.deepEqual(APPROVED_ROLE_GRANTS.filter((g) => g.includes('tmpos_invoice_discard')), DISCARD_GRANTS,
    'exactly the four grants 033 issues: three routines\' EXECUTE and the schema\'s USAGE, all to tmpos_app');
  assert.deepEqual(APPROVED_ROLE_GRANTS.filter((g) => READS_028.includes(g)), [], '028\'s two reads are no longer approved: 033 revokes them');
  for (const line of DISCARD_GRANTS) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: APPROVED_ROLE_GRANTS.filter((g) => g !== line) }), ['role_privilege_missing'], line);
  }
  const at032 = [...APPROVED_ROLE_GRANTS.filter((g) => !DISCARD_GRANTS.includes(g)), ...READS_028];
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: at032 }), ['role_privilege_missing', 'role_privilege_unexpected'],
    'the 032 database: this runtime refuses it — 033\'s grants are missing and 028\'s reads are unexpected');
  for (const extra of [
    ...READS_028,
    'tmpos_app|a|function|tmpos_invoice_discard.m7b_invoice_draft_terminal()|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_discard.m7b_invoice_draft_line_terminal()|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_discard.m7b_invoice_discard_prerequisites()|EXECUTE',
    'tmpos_audit_writer|a|function|tmpos_invoice_discard.m7b_invoice_draft_discard(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint)|EXECUTE',
    'tmpos_audit_writer|a|schema|tmpos_invoice_discard|USAGE',
    'tmpos_app|a|schema|tmpos_invoice_discard|CREATE,USAGE',
    'tmpos_app|a|table|tmpos_invoice_draft.invoice_draft|UPDATE',
  ]) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, extra] }), ['role_privilege_unexpected'], extra);
  }
  assert.deepEqual(REQUIRED_MIGRATIONS.map((m) => m.version).slice(-9, -7), ['032', '033'], '033 is required, after 032');
});

test('M7B-INVOICES-ISSUE-P1: a runtime login missing any of 034\'s grants still approved is refused; a database at 033 (none of them) is refused; the trigger functions, the tax function, the anchor, the new tables and the audit writer are granted nothing', () => {
  // 034 issued seven grants; M7B-INVOICES-VOID-P1's 035 revoked the issued page's and get's EXECUTE, granting its own v2
  // reads in schema tmpos_invoice_void instead (pinned below), so five of 034's are still approved.
  const ISSUE_GRANTS = [
    'tmpos_app|a|function|tmpos_invoice_issue.m7b_invoice_issue(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,bigint,bigint,pg_catalog.uuid)|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_issue.m7b_invoice_issue_preview(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid)|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_issue.m7b_issuing_settings_get(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid)|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_issue.m7b_issuing_settings_set(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.text,pg_catalog.text,pg_catalog.text,pg_catalog.text,pg_catalog.text,integer)|EXECUTE',
    'tmpos_app|a|schema|tmpos_invoice_issue|USAGE',
  ];
  assert.deepEqual(APPROVED_ROLE_GRANTS.filter((g) => g.includes('tmpos_invoice_issue')), ISSUE_GRANTS,
    'exactly the five 034 grants 035 leaves: four routines\' EXECUTE and the schema\'s USAGE, all to tmpos_app');
  for (const line of ISSUE_GRANTS) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: APPROVED_ROLE_GRANTS.filter((g) => g !== line) }), ['role_privilege_missing'], line);
  }
  const at033 = APPROVED_ROLE_GRANTS.filter((g) => !ISSUE_GRANTS.includes(g) && !g.includes('tmpos_invoice_void') && !g.includes('tmpos_invoice_payment'));
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: at033 }), ['role_privilege_missing'], 'the 033 database: this runtime refuses it');
  for (const extra of [
    'tmpos_app|a|function|tmpos_invoice_issue.m7b_invoice_tax_cents(bigint,integer)|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_issue.m7b_invoice_issue_prerequisites()|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_issue.m7b_invoice_draft_terminal_v2()|EXECUTE',
    'tmpos_app|a|table|tmpos_invoice_issue.issued_invoice|SELECT',
    'tmpos_app|a|table|tmpos_invoice_issue.store_issuing_settings|UPDATE',
    'tmpos_app|a|table|tmpos_invoice_issue.store_invoice_counter|UPDATE',
    'tmpos_app|a|schema|tmpos_invoice_issue|CREATE,USAGE',
    'tmpos_audit_writer|a|schema|tmpos_invoice_issue|USAGE',
    'tmpos_audit_writer|a|function|tmpos_invoice_issue.m7b_invoice_issue(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,bigint,bigint,pg_catalog.uuid)|EXECUTE',
  ]) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, extra] }), ['role_privilege_unexpected'], extra);
  }
  assert.deepEqual(REQUIRED_MIGRATIONS.map((m) => m.version).slice(-8, -6), ['033', '034'], '034 is required, after 033');
});

test('M7B-INVOICES-VOID-P1: a runtime login missing any of 035\'s grants still approved is refused; a database at 034 (034\'s issued page and get EXECUTE, none of 035\'s) is refused both ways; 034\'s reads left beside 035\'s, the guards, the anchor, the void table and the audit writer are granted nothing', () => {
  // 035 issued four grants; M7B-PAYMENTS-P1's 036 revoked tmpos_app's EXECUTE on the void routine, granting its own
  // m7b_invoice_void_v2 in schema tmpos_invoice_payment instead (pinned below), so three of 035's are still approved.
  const VOID_035 = 'tmpos_app|a|function|tmpos_invoice_void.m7b_invoice_void(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.text)|EXECUTE';
  const VOID_GRANTS = [
    'tmpos_app|a|function|tmpos_invoice_void.m7b_issued_invoice_get_v2(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid)|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_void.m7b_issued_invoice_page_v2(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,integer)|EXECUTE',
    'tmpos_app|a|schema|tmpos_invoice_void|USAGE',
  ];
  const READS_034 = [
    'tmpos_app|a|function|tmpos_invoice_issue.m7b_issued_invoice_get(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid)|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_issue.m7b_issued_invoice_page(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,integer)|EXECUTE',
  ];
  assert.deepEqual(APPROVED_ROLE_GRANTS.filter((g) => g.includes('tmpos_invoice_void')), VOID_GRANTS,
    'exactly the three 035 grants 036 leaves: the two v2 reads\' EXECUTE and the schema\'s USAGE, all to tmpos_app');
  assert.deepEqual(APPROVED_ROLE_GRANTS.filter((g) => READS_034.includes(g)), [], '034\'s issued page and get are no longer approved: 035 revokes them');
  for (const line of VOID_GRANTS) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: APPROVED_ROLE_GRANTS.filter((g) => g !== line) }), ['role_privilege_missing'], line);
  }
  const at034 = [...APPROVED_ROLE_GRANTS.filter((g) => !VOID_GRANTS.includes(g) && !g.includes('tmpos_invoice_payment')), ...READS_034];
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: at034 }), ['role_privilege_missing', 'role_privilege_unexpected'],
    'the 034 database: this runtime refuses it — 035\'s grants are missing and 034\'s reads are unexpected (a read that would conceal a void)');
  for (const extra of [
    ...READS_034,
    VOID_035,
    'tmpos_app|a|function|tmpos_invoice_void.m7b_invoice_void_guard()|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_void.m7b_invoice_void_truncate_guard()|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_void.m7b_invoice_void_prerequisites()|EXECUTE',
    'tmpos_app|a|table|tmpos_invoice_void.issued_invoice_void|SELECT',
    'tmpos_app|a|table|tmpos_invoice_void.issued_invoice_void|INSERT',
    'tmpos_app|a|schema|tmpos_invoice_void|CREATE,USAGE',
    'tmpos_audit_writer|a|schema|tmpos_invoice_void|USAGE',
    'tmpos_audit_writer|a|function|tmpos_invoice_void.m7b_invoice_void(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.text)|EXECUTE',
  ]) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, extra] }), ['role_privilege_unexpected'], extra);
  }
  assert.deepEqual(REQUIRED_MIGRATIONS.map((m) => m.version).slice(-7, -5), ['034', '035'], '035 is required, after 034');
});

test('M7B-PAYMENTS-P1: a runtime login missing any of 036\'s grants still approved is refused; a database at 035 (035\'s void EXECUTE, none of 036\'s) is refused both ways; 035\'s void left beside 036\'s, the guards, the anchor, the payment tables and the audit writer are granted nothing', () => {
  // 036 issued five grants; M7B-PAYMENTS-P2's 037 revoked tmpos_app's EXECUTE on 036's record (its own test below), and
  // M7B-CREDITNOTES-P1's 038 revoked its payments read and void v2 (CN-I4; 038's own test below).
  const PAYMENT_GRANTS = [
    'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_payment_reverse(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.text,pg_catalog.uuid)|EXECUTE',
    'tmpos_app|a|schema|tmpos_invoice_payment|USAGE',
  ];
  const VOID_035 = 'tmpos_app|a|function|tmpos_invoice_void.m7b_invoice_void(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.text)|EXECUTE';
  for (const line of PAYMENT_GRANTS) assert.ok(APPROVED_ROLE_GRANTS.includes(line), `036's ${line} is still approved`);
  assert.equal(APPROVED_ROLE_GRANTS.includes(VOID_035), false, '035\'s void is no longer approved: 036 revokes it, so the payment check cannot be bypassed');
  for (const line of PAYMENT_GRANTS) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: APPROVED_ROLE_GRANTS.filter((g) => g !== line) }), ['role_privilege_missing'], line);
  }
  const at035 = [...APPROVED_ROLE_GRANTS.filter((g) => !PAYMENT_GRANTS.includes(g)), VOID_035];
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: at035 }), ['role_privilege_missing', 'role_privilege_unexpected'],
    'the 035 database: this runtime refuses it — 036\'s grants are missing and 035\'s void is unexpected (a void that would skip the payment check)');
  for (const extra of [
    VOID_035,
    'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_payment_guard()|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_payment_truncate_guard()|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_payment_reversal_guard()|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_payment_reversal_truncate_guard()|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_payment_prerequisites()|EXECUTE',
    'tmpos_app|a|table|tmpos_invoice_payment.invoice_payment|SELECT',
    'tmpos_app|a|table|tmpos_invoice_payment.invoice_payment|INSERT',
    'tmpos_app|a|table|tmpos_invoice_payment.invoice_payment_reversal|SELECT',
    'tmpos_app|a|table|tmpos_invoice_payment.invoice_payment_reversal|INSERT',
    'tmpos_app|a|schema|tmpos_invoice_payment|CREATE,USAGE',
    'tmpos_audit_writer|a|schema|tmpos_invoice_payment|USAGE',
    'tmpos_audit_writer|a|function|tmpos_invoice_payment.m7b_invoice_payment_record(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.text,pg_catalog.uuid)|EXECUTE',
  ]) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, extra] }), ['role_privilege_unexpected'], extra);
  }
  assert.deepEqual(REQUIRED_MIGRATIONS.map((m) => m.version).slice(-6, -4), ['035', '036'], '036 is required, after 035');
});

test('M7B-PAYMENTS-P2 PRQ-1: a runtime login missing any of 037\'s six grants is refused; a database at 036 (036\'s record EXECUTE, none of 037\'s) is refused both ways; 036\'s record left beside 037\'s, the helpers, the guards, the three tables and the audit writer are granted nothing', () => {
  // M7B-CREDITNOTES-P1: 038 revoked tmpos_app's EXECUTE on 037's record v2 (CN-I4), so five of 037's six are still approved.
  const REGISTRATION_GRANTS = [
    'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_payment_attempts(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,integer)|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_payment_register(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid)|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_payment_registration_proof(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,integer)|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_payment_settle(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.uuid)|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_payment.m7b_payment_proof_key_probe()|EXECUTE',
  ];
  const RECORD_036 = 'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_payment_record(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.text,pg_catalog.uuid)|EXECUTE';
  assert.deepEqual(APPROVED_ROLE_GRANTS.filter((g) => g.includes('tmpos_invoice_payment') && g.includes('|function|')
    && !['m7b_invoice_payment_reverse(', 'm7b_invoice_payments_get_v2(', 'm7b_invoice_void_v3(', 'm7b_invoice_payment_record_v3('].some((n) => g.includes(n))), REGISTRATION_GRANTS,
  'exactly the five of 037\'s six routine grants 038 leaves, all to tmpos_app');
  assert.equal(APPROVED_ROLE_GRANTS.includes(RECORD_036), false, '036\'s record is no longer approved: 037 revokes it, so a payment cannot skip its registration');
  for (const line of REGISTRATION_GRANTS) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: APPROVED_ROLE_GRANTS.filter((g) => g !== line) }), ['role_privilege_missing'], line);
  }
  const at036 = [...APPROVED_ROLE_GRANTS.filter((g) => !REGISTRATION_GRANTS.includes(g)), RECORD_036];
  // (The record v2 a 037 database grants is now unexpected too: 038's own test below.)
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: at036 }), ['role_privilege_missing', 'role_privilege_unexpected'],
    'the 036 database: this runtime refuses it — 037\'s grants are missing and 036\'s record is unexpected (a record that would skip the registration)');
  for (const extra of [
    RECORD_036,
    'tmpos_app|a|function|tmpos_invoice_payment.m7b_payment_writer(pg_catalog.text,pg_catalog.uuid)|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_payment.m7b_payment_levels_ok(pg_catalog.uuid,pg_catalog.text)|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_payment.m7b_payment_registration_proof_message(pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.bytea,bigint)|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_payment_registration_guard()|EXECUTE',
    'tmpos_app|a|function|tmpos_invoice_payment.m7b_payment_proof_key_install_guard()|EXECUTE',
    'tmpos_app|a|table|tmpos_invoice_payment.invoice_payment_registration|SELECT',
    'tmpos_app|a|table|tmpos_invoice_payment.payment_proof_key|SELECT',
    'tmpos_app|a|table|tmpos_invoice_payment.payment_proof_key_generation|SELECT',
    'tmpos_audit_writer|a|function|tmpos_invoice_payment.m7b_invoice_payment_record_v2(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.text,pg_catalog.text,pg_catalog.uuid)|EXECUTE',
  ]) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, extra] }), ['role_privilege_unexpected'], extra);
  }
  assert.deepEqual(REQUIRED_MIGRATIONS.map((m) => m.version).slice(-5, -3), ['036', '037'], '037 is required, after 036');
});

// M7B-CREDITNOTES-P1 (doc 16 CN-I4, CN-I5, CN-26): 038's grants and its three revocations.
const CREDIT_NOTE_GRANTS = [
  'tmpos_app|a|function|tmpos_invoice_credit_note.m7b_invoice_credit_note_attempts(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,integer)|EXECUTE',
  'tmpos_app|a|function|tmpos_invoice_credit_note.m7b_invoice_credit_note_issue(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.text,pg_catalog.text,pg_catalog.uuid)|EXECUTE',
  'tmpos_app|a|function|tmpos_invoice_credit_note.m7b_invoice_credit_note_register(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.text,pg_catalog.uuid)|EXECUTE',
  'tmpos_app|a|function|tmpos_invoice_credit_note.m7b_invoice_credit_note_registration_proof(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,integer)|EXECUTE',
  'tmpos_app|a|function|tmpos_invoice_credit_note.m7b_invoice_credit_note_settle(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.uuid)|EXECUTE',
  'tmpos_app|a|function|tmpos_invoice_credit_note.m7b_invoice_credit_note_withdraw(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.text,pg_catalog.uuid)|EXECUTE',
  'tmpos_app|a|function|tmpos_invoice_credit_note.m7b_invoice_credit_notes_list(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,integer)|EXECUTE',
  'tmpos_app|a|schema|tmpos_invoice_credit_note|USAGE',
];
const REPLACEMENT_GRANTS_038 = [
  'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_payment_record_v3(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.text,pg_catalog.text,pg_catalog.uuid)|EXECUTE',
  'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_payments_get_v2(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,integer)|EXECUTE',
  'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_void_v3(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.text)|EXECUTE',
];
const REVOKED_BY_038 = [
  'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_payment_record_v2(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.text,pg_catalog.text,pg_catalog.uuid)|EXECUTE',
  'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_payments_get(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,integer)|EXECUTE',
  'tmpos_app|a|function|tmpos_invoice_payment.m7b_invoice_void_v2(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.text)|EXECUTE',
];
// M7B-CREDITACTIVITY (doc 18 §6.4): 039's one grant, in 038's schema; its anchor is granted to nobody.
const STORE_CREDIT_ACTIVITY_GRANT =
  'tmpos_app|a|function|tmpos_invoice_credit_note.m7b_store_credit_activity(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,integer)|EXECUTE';

test('M7B-CREDITNOTES-P1: a runtime login missing any of 038\'s grants is refused; a database at 037 (the three routines 038 revokes, none of its own) is refused both ways; any of the three revoked routines, a credit-note table or helper, or the audit writer granted beside them refuses', () => {
  assert.deepEqual(APPROVED_ROLE_GRANTS.filter((g) => g.includes('tmpos_invoice_credit_note') && g !== STORE_CREDIT_ACTIVITY_GRANT), CREDIT_NOTE_GRANTS, 'exactly the routines and the schema 038 grants tmpos_app');
  for (const line of [...CREDIT_NOTE_GRANTS, ...REPLACEMENT_GRANTS_038]) {
    assert.ok(APPROVED_ROLE_GRANTS.includes(line), line);
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: APPROVED_ROLE_GRANTS.filter((g) => g !== line) }), ['role_privilege_missing'], line);
  }
  for (const line of REVOKED_BY_038) {
    assert.equal(APPROVED_ROLE_GRANTS.includes(line), false, `${line}: revoked by 038`);
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, line] }), ['role_privilege_unexpected'], line);
  }
  const at037 = [...APPROVED_ROLE_GRANTS.filter((g) => !CREDIT_NOTE_GRANTS.includes(g) && !REPLACEMENT_GRANTS_038.includes(g) && g !== STORE_CREDIT_ACTIVITY_GRANT), ...REVOKED_BY_038];
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: at037 }), ['role_privilege_missing', 'role_privilege_unexpected'],
    'the 037 database: this runtime refuses it — 038\'s grants are missing and the credit-blind routines are unexpected');
  for (const extra of [
    'tmpos_app|a|table|tmpos_invoice_credit_note.invoice_credit_note|SELECT',
    'tmpos_app|a|table|tmpos_invoice_credit_note.invoice_credit_note_registration|SELECT',
    'tmpos_app|a|schema|tmpos_invoice_credit_note|CREATE,USAGE',
    'tmpos_audit_writer|a|schema|tmpos_invoice_credit_note|USAGE',
    'tmpos_audit_writer|a|function|tmpos_invoice_credit_note.m7b_invoice_credit_note_issue(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,bigint,pg_catalog.text,pg_catalog.text,pg_catalog.uuid)|EXECUTE',
  ]) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, extra] }), ['role_privilege_unexpected'], extra);
  }
  assert.deepEqual(REQUIRED_MIGRATIONS.map((m) => m.version).slice(-4, -2), ['037', '038'], '038 is required, after 037');
});

test('M7B-CREDITACTIVITY: a runtime login missing 039\'s one grant is refused, so is a database at 038; the anchor or the audit writer granted beside it refuses', () => {
  assert.deepEqual(APPROVED_ROLE_GRANTS.filter((g) => g.includes('m7b_store_credit_activity')), [STORE_CREDIT_ACTIVITY_GRANT], 'exactly the one routine 039 grants tmpos_app');
  const at038 = APPROVED_ROLE_GRANTS.filter((g) => g !== STORE_CREDIT_ACTIVITY_GRANT);
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: at038 }), ['role_privilege_missing'], 'the 038 database: this runtime refuses it');
  for (const extra of [
    'tmpos_app|a|function|tmpos_invoice_credit_note.m7b_store_credit_activity_prerequisites()|EXECUTE',
    'tmpos_audit_writer|a|function|tmpos_invoice_credit_note.m7b_store_credit_activity(pg_catalog.text,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,integer)|EXECUTE',
  ]) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, extra] }), ['role_privilege_unexpected'], extra);
  }
  assert.deepEqual(REQUIRED_MIGRATIONS.map((m) => m.version).slice(-3, -1), ['038', '039'], '039 is required, after 038');
});

test('M7B-INVOICES-P1: a runtime login missing either of 027\'s two grants is refused; a database at 026 (none of them) is refused', () => {
  const STORE_ACCESS_GRANTS = [
    'tmpos_app|a|function|tmpos_store_access.m7b_store_directory(pg_catalog.text)|EXECUTE',
    'tmpos_app|a|schema|tmpos_store_access|USAGE',
  ];
  assert.deepEqual(APPROVED_ROLE_GRANTS.filter((g) => g.includes('tmpos_store_access')), STORE_ACCESS_GRANTS, 'exactly the two grants 027 issues');
  for (const line of STORE_ACCESS_GRANTS) {
    assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: APPROVED_ROLE_GRANTS.filter((g) => g !== line) }), ['role_privilege_missing'], line);
  }
  const at026 = APPROVED_ROLE_GRANTS.filter((g) => !g.includes('tmpos_store_access'));
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: at026 }), ['role_privilege_missing'], 'the 026 database: this runtime refuses it');
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, 'tmpos_app|a|function|tmpos_store_access.m7b_store_directory_v2(pg_catalog.text)|EXECUTE'] }),
    ['role_privilege_unexpected'], 'a second store routine granted beside 027\'s');
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, roleGrants: [...APPROVED_ROLE_GRANTS, 'tmpos_audit_writer|a|function|tmpos_store_access.m7b_store_directory(pg_catalog.text)|EXECUTE'] }),
    ['role_privilege_unexpected'], 'the audit writer granted the routine');
});

test('evaluateRuntimeLogin: inheritOption null falls back to login.inherit', () => {
  const membershipsWithNull = [{ ...BASE_MEMBERSHIPS[0], inheritOption: null }, BASE_MEMBERSHIPS[1]] as const;
  assert.deepEqual(evaluateRuntimeLogin({ ...BASE_FACTS, memberships: membershipsWithNull, login: { ...BASE_LOGIN, inherit: true } }), [],
    'null with login.inherit true reads as inherited');
  assert.deepEqual(
    evaluateRuntimeLogin({ ...BASE_FACTS, memberships: membershipsWithNull, login: { ...BASE_LOGIN, inherit: false } }),
    ['membership_not_inherited'],
    'null with login.inherit false reads as not inherited',
  );
});

test('evaluateRuntimeLogin: a missing role grant counts only for a role actually reached', () => {
  // tmpos_audit_writer is a direct membership (so membership_missing does not fire) but is not among the
  // REACHED roles here, and its grants are entirely absent from roleGrants; tmpos_app IS reached, and one of
  // its approved grants is missing too. Only the reached role's missing grant is reported.
  const tmposAppGrants = APPROVED_ROLE_GRANTS.filter((g) => g.startsWith('tmpos_app|'));
  const missingOneAppGrant = tmposAppGrants.slice(1); // drop the first tmpos_app grant
  assert.ok(missingOneAppGrant.length < tmposAppGrants.length && missingOneAppGrant.length > 0);
  const facts: RuntimeLoginFacts = {
    ...BASE_FACTS,
    reached: [BASE_REACHED[0]], // tmpos_audit_writer not reached
    roleGrants: missingOneAppGrant, // no tmpos_audit_writer grants at all, and one tmpos_app grant missing
  };
  assert.deepEqual(evaluateRuntimeLogin(facts), ['role_privilege_missing']);
});

test('evaluateRuntimeLogin: several violations at once are all collected, sorted and unique', () => {
  const facts: RuntimeLoginFacts = {
    ...BASE_FACTS,
    login: { ...BASE_LOGIN, superuser: true, createRole: true },
    databaseCreate: true,
  };
  assert.deepEqual(evaluateRuntimeLogin(facts), ['database_create_privilege', 'login_createrole', 'login_superuser'].sort());
});

// --- C. evaluateMigrationLedger: the exact chain -------------------------------------------------------

const GOLDEN_ROWS: readonly LedgerRowFacts[] = Object.freeze(
  REQUIRED_MIGRATIONS.map((m) => Object.freeze({ version: m.version, checksum: m.checksum, dirty: false, finished: true })),
);
/** The approved ledger access (B1, Option B): row security enabled and not forced, and its one policy the approved read. */
const LEDGER_ACCESS = Object.freeze({ rowSecurity: true, forcedRowSecurity: false, policies: 1, approvedPolicies: 1 });
const NO_LEDGER_ACCESS = Object.freeze({ rowSecurity: false, forcedRowSecurity: false, policies: 0, approvedPolicies: 0 });
const GOLDEN_LEDGER: LedgerFacts = Object.freeze({ present: true, readable: true, ...LEDGER_ACCESS, rows: GOLDEN_ROWS });

test('evaluateMigrationLedger: the exact required chain, clean and finished, clears every check', () => {
  assert.deepEqual(evaluateMigrationLedger(GOLDEN_LEDGER), []);
});

test('evaluateMigrationLedger: each ledger code', () => {
  const withRow = (index: number, patch: Partial<LedgerRowFacts>): LedgerFacts =>
    ({ present: true, readable: true, ...LEDGER_ACCESS, rows: GOLDEN_ROWS.map((r, i) => (i === index ? { ...r, ...patch } : r)) });
  const cases: Array<[LedgerViolation, LedgerFacts]> = [
    ['migration_ledger_missing', { present: false, readable: false, ...NO_LEDGER_ACCESS, rows: [] }],
    ['migration_ledger_missing', { present: false, readable: true, ...NO_LEDGER_ACCESS, rows: [] }],
    ['migration_ledger_unreadable', { present: true, readable: false, ...NO_LEDGER_ACCESS, rows: [] }],
    // Migration 040 (the public functions' search_path) is required now, so the first version this runtime does not know is 041.
    ['migration_unknown', { present: true, readable: true, ...LEDGER_ACCESS, rows: [...GOLDEN_ROWS, { version: '041', checksum: 'f'.repeat(64), dirty: false, finished: true }] }],
    ['migration_dirty', withRow(0, { dirty: true })],
    ['migration_dirty', withRow(0, { finished: false })],
    ['migration_checksum_mismatch', withRow(0, { checksum: '0'.repeat(64) })],
    ['migration_checksum_mismatch', withRow(0, { checksum: 'not-a-checksum' })],
    ['migration_missing', { present: true, readable: true, ...LEDGER_ACCESS, rows: GOLDEN_ROWS.slice(0, -1) }], // 032 absent, above the newest recorded
    ['migration_not_contiguous', { present: true, readable: true, ...LEDGER_ACCESS, rows: GOLDEN_ROWS.filter((r) => r.version !== '007') }], // gap below 032
  ];
  for (const [code, facts] of cases) {
    assert.deepEqual(evaluateMigrationLedger(facts), [code], `${code}: ${JSON.stringify(facts)}`);
  }

  // A malformed row is skipped before it is recorded, so it necessarily also reads as a missing or
  // discontiguous chain: the code is present among the violations, never isolated from that consequence.
  for (const malformed of [
    { version: 1, checksum: GOLDEN_ROWS[0].checksum, dirty: false, finished: true },
    { version: '001', checksum: 1, dirty: false, finished: true },
    { version: '001', checksum: GOLDEN_ROWS[0].checksum, dirty: 'no', finished: true },
    { version: '001', checksum: GOLDEN_ROWS[0].checksum, dirty: false, finished: 0 },
  ]) {
    const violations = evaluateMigrationLedger({ present: true, readable: true, ...LEDGER_ACCESS, rows: [malformed] });
    assert.ok(violations.includes('migration_ledger_malformed'), JSON.stringify(malformed));
  }
  // The 40 required rows plus a second, clean, identical row for '040': the key no longer holds — malformed,
  // and nothing else (every required version is still recorded exactly once as far as the chain is concerned).
  assert.deepEqual(
    evaluateMigrationLedger({ present: true, readable: true, ...LEDGER_ACCESS, rows: [...GOLDEN_ROWS, GOLDEN_ROWS[GOLDEN_ROWS.length - 1]] }),
    ['migration_ledger_malformed'],
  );
});

test('B1 evaluateMigrationLedger: row security and the ledger policy are checked before the rows, and alone', () => {
  const at = (patch: Partial<LedgerFacts>): LedgerFacts => ({ ...GOLDEN_LEDGER, ...patch });
  const RS = 'migration_ledger_row_security_unapproved';
  const MISSING = 'migration_ledger_policy_missing';
  const UNEXPECTED = 'migration_ledger_policy_unexpected';
  // Sorted, as every evaluator answers.
  const cases: Array<[string, LedgerFacts, LedgerViolation[]]> = [
    ['row security off', at({ rowSecurity: false }), [RS]],
    ['row security forced', at({ forcedRowSecurity: true }), [RS]],
    ['row security off and forced', at({ rowSecurity: false, forcedRowSecurity: true }), [RS]],
    ['no policy', at({ policies: 0, approvedPolicies: 0 }), [MISSING]],
    ['one policy, not the approved one', at({ policies: 1, approvedPolicies: 0 }), [MISSING, UNEXPECTED]],
    ['the approved policy and another', at({ policies: 2, approvedPolicies: 1 }), [UNEXPECTED]],
    ['two approved policies (cannot exist: names are unique per table)', at({ policies: 2, approvedPolicies: 2 }), [MISSING]],
    ['row security off, no policy', at({ rowSecurity: false, policies: 0, approvedPolicies: 0 }), [MISSING, RS]],
    ['forced, an unapproved policy', at({ forcedRowSecurity: true, policies: 1, approvedPolicies: 0 }), [MISSING, UNEXPECTED, RS]],
    ['forced, an extra policy', at({ forcedRowSecurity: true, policies: 3, approvedPolicies: 1 }), [UNEXPECTED, RS]],
    // Through an unapproved policy the rows are no evidence, so a ledger that also reads empty answers only the access codes.
    ['no policy and no rows', at({ policies: 0, approvedPolicies: 0, rows: [] }), [MISSING]],
    ['row security off and a dirty row', at({ rowSecurity: false, rows: [{ ...GOLDEN_ROWS[0], dirty: true }] }), [RS]],
  ];
  for (const [name, facts, expected] of cases) {
    assert.deepEqual(evaluateMigrationLedger(facts), expected, name);
  }
  // The approved access over an empty ledger still answers the chain codes: the access codes do not mask them.
  assert.deepEqual(evaluateMigrationLedger(at({ rows: [] })), ['migration_missing']);
});

// --- D. createPostgresStartupPreflight over a FAKE SupervisedPgClient (no database) ----------------------

type Row = Readonly<Record<string, unknown>>;
type QueryKind = 'connect' | 'login' | 'memberships' | 'reached' | 'owned' | 'grants' | 'database' | 'exposure' | 'ledgerAccess' | 'ledgerSecurity' | 'ledgerRows' | 'clock';

/** Which of the preflight's fixed statements `text` is, by a substring only that statement's text carries. */
function classify(text: string): QueryKind {
  if (text.includes('as connected')) return 'connect';
  // Checked before 'login': the reached-roles query also computes an unsafe_attribute from rolsuper et al.
  if (text.includes('unsafe_attribute')) return 'reached';
  if (text.includes('own_role')) return 'login';
  if (text.includes('admin_option')) return 'memberships';
  if (text.includes('login_owned')) return 'owned';
  if (text.includes('public_exposure')) return 'exposure';
  if (text.includes('is_login')) return 'grants';
  if (text.includes('database_create')) return 'database';
  if (text.includes('has_table_privilege')) return 'ledgerAccess';
  if (text.includes('relforcerowsecurity')) return 'ledgerSecurity';
  if (text.includes('finished_at')) return 'ledgerRows';
  if (text.includes('as database_clock')) return 'clock';
  throw new Error(`fakeClient: unrecognized statement: ${text.slice(0, 120)}`);
}

const GOLDEN_LOGIN_ROW: Row = Object.freeze({
  rolcanlogin: true, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolbypassrls: false,
  rolinherit: true, own_role: true,
});
const GOLDEN_MEMBERSHIP_ROWS: readonly Row[] = Object.freeze([
  Object.freeze({ role: 'tmpos_app', admin_option: false, inherit_option: 'true' }),
  Object.freeze({ role: 'tmpos_audit_writer', admin_option: false, inherit_option: 'true' }),
]);
const GOLDEN_REACHED_ROWS: readonly Row[] = Object.freeze([
  Object.freeze({ role: 'tmpos_app', rolcanlogin: false, unsafe_attribute: false, marker: RUNTIME_PRIVILEGE_ROLES.tmpos_app }),
  Object.freeze({ role: 'tmpos_audit_writer', rolcanlogin: false, unsafe_attribute: false, marker: RUNTIME_PRIVILEGE_ROLES.tmpos_audit_writer }),
]);
const GOLDEN_OWNED_ROW: Row = Object.freeze({ login_owned: 0, roles_owned: 0, role_memberships: 0, foreign_dependencies: 0 });
const GOLDEN_EXPOSURE_ROW: Row = Object.freeze({ public_exposure: 0 });
const GOLDEN_GRANT_ROWS: readonly Row[] = Object.freeze([
  Object.freeze({ is_login: true, role: 'runtime_login', kind: 'a', type: 'table', identity: 'public.schema_migrations', privileges: 'SELECT' }),
  ...APPROVED_ROLE_GRANTS.map((line) => {
    const [role, kind, type, identity, privileges] = line.split('|');
    return Object.freeze({ is_login: false, role, kind, type, identity, privileges: privileges === '' ? null : privileges });
  }),
]);
const GOLDEN_DATABASE_ROW: Row = Object.freeze({ database_create: false, database_temporary: false, schema_create: 0 });
const GOLDEN_LEDGER_ACCESS_ROW: Row = Object.freeze({ present: true, readable: true });
const GOLDEN_LEDGER_SECURITY_ROW: Row = Object.freeze({ row_security: true, forced: false, policies: 1, approved: 1 });
const GOLDEN_LEDGER_ROW_ROWS: readonly Row[] = Object.freeze(
  REQUIRED_MIGRATIONS.map((m) => Object.freeze({ version: m.version, checksum: m.checksum, dirty: false, finished: true })),
);
const GOLDEN: Readonly<Record<QueryKind, readonly Row[]>> = Object.freeze({
  connect: Object.freeze([Object.freeze({ connected: 1 })]),
  login: Object.freeze([GOLDEN_LOGIN_ROW]),
  memberships: GOLDEN_MEMBERSHIP_ROWS,
  reached: GOLDEN_REACHED_ROWS,
  owned: Object.freeze([GOLDEN_OWNED_ROW]),
  exposure: Object.freeze([GOLDEN_EXPOSURE_ROW]),
  grants: GOLDEN_GRANT_ROWS,
  database: Object.freeze([GOLDEN_DATABASE_ROW]),
  ledgerAccess: Object.freeze([GOLDEN_LEDGER_ACCESS_ROW]),
  ledgerSecurity: Object.freeze([GOLDEN_LEDGER_SECURITY_ROW]),
  ledgerRows: GOLDEN_LEDGER_ROW_ROWS,
  clock: Object.freeze([Object.freeze({ database_clock: '2001-02-03T04:05:06.789012Z' })]),
});

/** A FAKE SupervisedPgClient: `script` overrides one or more of the preflight's fixed statements. */
function fakeClient(script: Partial<Record<QueryKind, readonly Row[] | Error>> = {}): { client: SupervisedPgClient; boundsSeen: TransactionBounds[] } {
  const boundsSeen: TransactionBounds[] = [];
  const asked: QueryKind[] = [];
  const sql = Object.assign(
    async (strings: TemplateStringsArray, ..._values: unknown[]): Promise<readonly Row[]> => {
      const kind = classify(strings.join('$'));
      asked.push(kind);
      const answer = script[kind] ?? GOLDEN[kind];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    { json: (v: unknown) => v },
  );
  const client: SupervisedPgClient = Object.freeze({
    transaction: async <T>(_signal: AbortSignal, bounds: TransactionBounds, work: (sql: PgTransactionScope) => Promise<T>): Promise<T> => {
      boundsSeen.push(bounds);
      return work(sql as unknown as PgTransactionScope);
    },
    end: async (): Promise<void> => undefined,
  });
  return { client, boundsSeen };
}

test('connect: uses PREFLIGHT_BOUNDS and throws on a wrong answer', async () => {
  const { client, boundsSeen } = fakeClient();
  const preflight = createPostgresStartupPreflight({ client });
  await preflight.connect(new AbortController().signal);
  assert.deepEqual(boundsSeen, [PREFLIGHT_BOUNDS]);

  for (const bad of [
    fakeClient({ connect: [{ connected: 0 }] }),
    fakeClient({ connect: [] }),
    fakeClient({ connect: [{ connected: '1' }] }),
    fakeClient({ connect: { not: 'an array' } as unknown as Row[] }),
  ]) {
    await assert.rejects(() => createPostgresStartupPreflight({ client: bad.client }).connect(new AbortController().signal));
  }
  // A database-level failure (a rejection from the client, never caught by connect) also throws.
  const failing = fakeClient({ connect: new Error('connection refused') });
  await assert.rejects(() => createPostgresStartupPreflight({ client: failing.client }).connect(new AbortController().signal), /connection refused/);
});

// WRITTEN — NOT RUN (doc 18 spec 2).
test('databaseClock (doc 18 §6.6, §9.3.2 "times"; CA-35 U): one read-only statement of pg_catalog.clock_timestamp() in UTC under PREFLIGHT_BOUNDS, answered exactly as the database gave it; zero rows, two rows or any other shape throws the fixed preflight_answer_invalid, and a client rejection propagates', async () => {
  const statements: string[] = [];
  const { client, boundsSeen } = fakeClient();
  const recording: SupervisedPgClient = Object.freeze({
    transaction: <T>(signal: AbortSignal, bounds: TransactionBounds, work: (sql: PgTransactionScope) => Promise<T>) => client.transaction(signal, bounds,
      (sql) => work(Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => {
        statements.push(strings.join('$'));
        return (sql as unknown as (s: TemplateStringsArray, ...v: unknown[]) => unknown)(strings, ...values);
      }, { json: (v: unknown) => v }) as unknown as PgTransactionScope)),
    end: client.end,
  });
  assert.equal(await createPostgresStartupPreflight({ client: recording }).databaseClock(new AbortController().signal), '2001-02-03T04:05:06.789012Z');
  assert.deepEqual(boundsSeen, [PREFLIGHT_BOUNDS]);
  assert.equal(statements.length, 1);
  assert.match(statements[0], /^\s*select pg_catalog\.to_char\(\s*pg_catalog\.clock_timestamp\(\) at time zone 'UTC'/, 'one read-only select of the database clock');
  assert.ok(!/\b(insert|update|delete|set|create|grant|lock)\b/i.test(statements[0].replace(/clock_timestamp|database_clock/g, '')), 'no write');
  for (const bad of [[], [{ database_clock: '2001-02-03T04:05:06.789012Z' }, { database_clock: '2001-02-03T04:05:06.789013Z' }], [{ database_clock: 1 }], [{ database_clock: '2001-02-03T04:05:06Z' }], [{ database_clock: '2001-02-03 04:05:06.789012+00' }],
    [{ database_clock: 'ERROR: something' }], [{}],
    // The right shape naming no real instant (review 2026-11-19): month 13, February 30, hour 24, minute 60.
    [{ database_clock: '2001-13-03T04:05:06.789012Z' }], [{ database_clock: '2001-02-30T04:05:06.789012Z' }],
    [{ database_clock: '2001-02-03T24:05:06.789012Z' }], [{ database_clock: '2001-02-03T04:60:06.789012Z' }]]) {
    await assert.rejects(() => createPostgresStartupPreflight({ client: fakeClient({ clock: bad }).client }).databaseClock(new AbortController().signal),
      /preflight_answer_invalid/, JSON.stringify(bad));
  }
  await assert.rejects(() => createPostgresStartupPreflight({ client: fakeClient({ clock: new Error('connection lost') }).client }).databaseClock(new AbortController().signal),
    /connection lost/);
});

test('runtimeLogin: over the golden facts, uses PREFLIGHT_BOUNDS, and answers []', async () => {
  const { client, boundsSeen } = fakeClient();
  const preflight = createPostgresStartupPreflight({ client });
  const violations = await preflight.runtimeLogin(new AbortController().signal);
  assert.deepEqual(violations, []);
  assert.deepEqual(boundsSeen, [PREFLIGHT_BOUNDS]);
});

test('runtimeLogin: a non-boolean or negative-count answer throws', async () => {
  const cases: Array<Partial<Record<QueryKind, readonly Row[]>>> = [
    { login: [{ ...GOLDEN_LOGIN_ROW, rolcanlogin: 'true' }] }, // non-boolean
    { login: [{ ...GOLDEN_LOGIN_ROW, rolsuper: 1 }] },
    { owned: [{ ...GOLDEN_OWNED_ROW, login_owned: -1 }] }, // negative count
    { owned: [{ ...GOLDEN_OWNED_ROW, roles_owned: -1 }] },
    { owned: [{ ...GOLDEN_OWNED_ROW, login_owned: 'zero' }] }, // non-numeric count
    { owned: [{ ...GOLDEN_OWNED_ROW, login_owned: 1.5 }] }, // not a safe integer
    { owned: [{ ...GOLDEN_OWNED_ROW, role_memberships: -1 }] },
    { owned: [{ ...GOLDEN_OWNED_ROW, foreign_dependencies: -1 }] },
    { exposure: [{ public_exposure: -1 }] },
    { database: [{ ...GOLDEN_DATABASE_ROW, schema_create: -1 }] },
    { grants: [{ is_login: true, role: 'x', kind: 'a', type: 'table', identity: 'public.schema_migrations', privileges: 42 }] },
  ];
  for (const script of cases) {
    const { client } = fakeClient(script);
    await assert.rejects(() => createPostgresStartupPreflight({ client }).runtimeLogin(new AbortController().signal),
      /preflight_answer_invalid/, JSON.stringify(script));
  }
});

test('migrationLedger: over the golden facts, uses PREFLIGHT_BOUNDS, and answers []', async () => {
  const { client, boundsSeen } = fakeClient();
  const preflight = createPostgresStartupPreflight({ client });
  const violations = await preflight.migrationLedger(new AbortController().signal);
  assert.deepEqual(violations, []);
  assert.deepEqual(boundsSeen, [PREFLIGHT_BOUNDS]);
});

test('migrationLedger: reads the ledger rows only when the relation is present and readable', async () => {
  const never = new Error('rows must never be queried when the relation is absent or unreadable');
  for (const access of [{ present: false, readable: false }, { present: false, readable: true }]) {
    const { client } = fakeClient({ ledgerAccess: [access], ledgerSecurity: never, ledgerRows: never });
    const violations = await createPostgresStartupPreflight({ client }).migrationLedger(new AbortController().signal);
    assert.deepEqual(violations, ['migration_ledger_missing']);
  }
  const { client } = fakeClient({ ledgerAccess: [{ present: true, readable: false }], ledgerSecurity: never, ledgerRows: never });
  const violations = await createPostgresStartupPreflight({ client }).migrationLedger(new AbortController().signal);
  assert.deepEqual(violations, ['migration_ledger_unreadable']);
});

test('B1 migrationLedger: reads row security and the policy counts, refuses with the access codes alone, and never reads the rows then', async () => {
  // An unapproved policy's expression would run inside the rows query, so that query must not be sent at all.
  const never = new Error('rows must never be queried while the ledger access is unapproved');
  const cases: Array<[Row, LedgerViolation[]]> = [
    [{ row_security: false, forced: false, policies: 1, approved: 1 }, ['migration_ledger_row_security_unapproved']],
    [{ row_security: true, forced: true, policies: 1, approved: 1 }, ['migration_ledger_row_security_unapproved']],
    [{ row_security: true, forced: false, policies: 0, approved: 0 }, ['migration_ledger_policy_missing']],
    [{ row_security: true, forced: false, policies: 1, approved: 0 }, ['migration_ledger_policy_missing', 'migration_ledger_policy_unexpected']],
    [{ row_security: true, forced: false, policies: 2, approved: 1 }, ['migration_ledger_policy_unexpected']],
  ];
  for (const [security, expected] of cases) {
    const { client } = fakeClient({ ledgerSecurity: [security], ledgerRows: never });
    assert.deepEqual(await createPostgresStartupPreflight({ client }).migrationLedger(new AbortController().signal), expected, JSON.stringify(security));
  }
  // No row, or a non-boolean / non-count answer, is an invalid answer, never a pass.
  for (const bad of [[], [{ ...GOLDEN_LEDGER_SECURITY_ROW, row_security: 'true' }], [{ ...GOLDEN_LEDGER_SECURITY_ROW, forced: null }],
    [{ ...GOLDEN_LEDGER_SECURITY_ROW, policies: -1 }], [{ ...GOLDEN_LEDGER_SECURITY_ROW, approved: 'one' }]]) {
    const { client } = fakeClient({ ledgerSecurity: bad });
    await assert.rejects(() => createPostgresStartupPreflight({ client }).migrationLedger(new AbortController().signal),
      /preflight_answer_invalid/, JSON.stringify(bad));
  }
});

// --- M7A-CUSTOMERS-P2 — the parameter-logging guard (the tenant entry's) ------------------------------------------------

/** The defaults of a PostgreSQL 16 server, as current_setting renders them, with neither module loaded. */
const SAFE_LOGGING: ParameterLoggingFacts = Object.freeze({
  onError: '0', maxLength: '-1', statement: 'none', minDuration: '-1', minSample: '-1', sampleRate: '0', printPlan: 'off',
  aeMinDuration: null, pgaParameter: null, pgaLog: null,
});

test('M7TL-01 evaluateParameterLogging: the safe defaults pass, and each setting that would log a bound parameter is named alone', () => {
  assert.deepEqual(evaluateParameterLogging(SAFE_LOGGING), []);
  const cases: Array<[string, Partial<ParameterLoggingFacts>, string[]]> = [
    ['parameters on an error, with units', { onError: '64B' }, ['log_parameter_max_length_on_error']],
    ['parameters on an error, unlimited', { onError: '-1' }, ['log_parameter_max_length_on_error']],
    ['mod statements logged with their parameters', { statement: 'mod' }, ['log_statement']],
    ['every statement logged', { statement: 'all' }, ['log_statement']],
    ['statements over a duration', { minDuration: '0' }, ['log_min_duration_statement']],
    ['statements over a duration, with units', { minDuration: '250ms' }, ['log_min_duration_statement']],
    ['sampled statements', { minSample: '250ms' }, ['log_min_duration_sample']],
    ['sampled transactions', { sampleRate: '0.01' }, ['log_transaction_sample_rate']],
    ['plans printed', { printPlan: 'on' }, ['debug_print_plan']],
    ['auto_explain logging every plan', { aeMinDuration: '0' }, ['auto_explain_parameters']],
    ['auto_explain over a duration, with units', { aeMinDuration: '250ms' }, ['auto_explain_parameters']],
    ['pgaudit logging reads with parameters', { pgaParameter: 'on', pgaLog: 'read' }, ['pgaudit_parameters']],
    ['pgaudit logging writes with parameters', { pgaParameter: 'on', pgaLog: 'ddl, write' }, ['pgaudit_parameters']],
    ['pgaudit logging everything with parameters', { pgaParameter: 'on', pgaLog: 'ALL' }, ['pgaudit_parameters']],
    ['pgaudit logging routine calls with parameters', { pgaParameter: 'on', pgaLog: 'function' }, ['pgaudit_parameters']],
    ['pgaudit with no readable class list', { pgaParameter: 'on', pgaLog: null }, ['pgaudit_parameters']],
    // Object auditing (pgaudit.role) logs statements, those inside routines included, with their parameters whatever
    // pgaudit.log names — so parameters on refuses even with no session class logged (the chair's R-A').
    ['pgaudit with parameters on and no session class', { pgaParameter: 'on', pgaLog: 'none' }, ['pgaudit_parameters']],
    ['pgaudit with parameters on and only unparameterized classes', { pgaParameter: 'on', pgaLog: 'ddl, role, misc' }, ['pgaudit_parameters']],
    ['pgaudit with parameters on, every class subtracted', { pgaParameter: 'on', pgaLog: '-read' }, ['pgaudit_parameters']],
    ['pgaudit with parameters in another spelling', { pgaParameter: 'true', pgaLog: 'none' }, ['pgaudit_parameters']],
  ];
  for (const [label, over, expected] of cases) assert.deepEqual(evaluateParameterLogging({ ...SAFE_LOGGING, ...over }), expected, label);
  // Every statement setting at once is named in full, in a fixed order.
  assert.deepEqual(evaluateParameterLogging({ ...SAFE_LOGGING, onError: '64B', statement: 'all', minDuration: '0', minSample: '0', sampleRate: '1',
    printPlan: 'on', aeMinDuration: '0', pgaParameter: 'on', pgaLog: 'all' }), ['auto_explain_parameters', 'debug_print_plan',
    'log_min_duration_sample', 'log_min_duration_statement', 'log_parameter_max_length_on_error', 'log_statement', 'log_transaction_sample_rate',
    'pgaudit_parameters']);
});

test('M7TL-02 evaluateParameterLogging: log_parameter_max_length 0 makes statement logging safe; auto_explain\'s own length and pgaudit\'s class list do not', () => {
  // A logged statement carries no parameter when their length is 0 — but an error still does, and so does a plan.
  assert.deepEqual(evaluateParameterLogging({ ...SAFE_LOGGING, maxLength: '0', statement: 'all', minDuration: '0', minSample: '0', sampleRate: '1' }), []);
  assert.deepEqual(evaluateParameterLogging({ ...SAFE_LOGGING, maxLength: '0', onError: '64B' }), ['log_parameter_max_length_on_error']);
  assert.deepEqual(evaluateParameterLogging({ ...SAFE_LOGGING, maxLength: '0', printPlan: 'on' }), ['debug_print_plan']);
  assert.deepEqual(evaluateParameterLogging({ ...SAFE_LOGGING, maxLength: '64B', statement: 'mod' }), ['log_statement'], 'a nonzero length');
  assert.deepEqual(evaluateParameterLogging({ ...SAFE_LOGGING, statement: 'ddl' }), [], 'DDL takes no bound parameter');
  // auto_explain folds parameter values into the plan text itself: its parameter length does not govern that (the chair's A1).
  assert.deepEqual(evaluateParameterLogging({ ...SAFE_LOGGING, aeMinDuration: '0', maxLength: '0' }), ['auto_explain_parameters'], 'ae_min 0 with ae_params 0');
  assert.deepEqual(evaluateParameterLogging({ ...SAFE_LOGGING, aeMinDuration: '-1' }), [], 'auto_explain loaded, logging nothing');
  // pgaudit loaded with parameters off passes whatever pgaudit.log says; absent (not installed) passes.
  for (const [pgaParameter, pgaLog] of [['off', 'all'], ['off', 'none'], ['off', null], [null, 'all'], [null, null]]) {
    assert.deepEqual(evaluateParameterLogging({ ...SAFE_LOGGING, pgaParameter, pgaLog }), [], `${String(pgaParameter)} / ${String(pgaLog)}`);
  }
});

test('M7TL-03 evaluateParameterLogging: a core setting not answered as text is unreadable, never a pass', () => {
  for (const key of ['onError', 'maxLength', 'statement', 'minDuration', 'minSample', 'sampleRate', 'printPlan'] as const) {
    for (const value of [null, undefined, 0, false]) {
      assert.deepEqual(evaluateParameterLogging({ ...SAFE_LOGGING, [key]: value }), ['log_setting_unreadable'], `${key}: ${String(value)}`);
    }
  }
});

test('M7TL-04 parameterLogging: one statement under PREFLIGHT_BOUNDS reads the ten settings as the login\'s sessions run with them, and no value leaves', async () => {
  const boundsSeen: TransactionBounds[] = [];
  const texts: string[] = [];
  let row: Record<string, unknown> = {
    on_error: '0', max_length: '-1', statement: 'none', min_duration: '-1', min_sample: '-1', sample_rate: '0', print_plan: 'off',
    ae_min_duration: null, pga_parameter: null, pga_log: null,
  };
  const sql = Object.assign(async (strings: TemplateStringsArray, ...values: unknown[]): Promise<readonly Row[]> => {
    texts.push(strings.join('$'));
    assert.equal(values.length, 0, 'the statement binds nothing');
    return [row];
  }, { json: (v: unknown) => v });
  const client: SupervisedPgClient = Object.freeze({
    transaction: async <T>(_signal: AbortSignal, bounds: TransactionBounds, work: (s: PgTransactionScope) => Promise<T>): Promise<T> => {
      boundsSeen.push(bounds);
      return work(sql as unknown as PgTransactionScope);
    },
    end: async (): Promise<void> => undefined,
  });
  const preflight = createPostgresStartupPreflight({ client });
  assert.deepEqual(await preflight.parameterLogging(new AbortController().signal), []);
  assert.deepEqual(boundsSeen, [PREFLIGHT_BOUNDS]);
  assert.equal(texts.length, 1);
  for (const name of ['log_parameter_max_length_on_error', 'log_parameter_max_length', 'log_statement', 'log_min_duration_statement',
    'log_min_duration_sample', 'log_transaction_sample_rate', 'debug_print_plan', 'auto_explain.log_min_duration', 'pgaudit.log_parameter', 'pgaudit.log']) {
    assert.ok(texts[0].includes(`pg_catalog.current_setting('${name}', true)`), `reads ${name}, missing_ok`);
  }
  row = { ...row, on_error: 'M7TL-MARKER-64B', ae_min_duration: '0' };
  const named = await preflight.parameterLogging(new AbortController().signal);
  assert.deepEqual(named, ['auto_explain_parameters', 'log_parameter_max_length_on_error']);
  assert.ok(!JSON.stringify(named).includes('M7TL-MARKER'), 'a setting\'s name, never its value');
  // No row is a question the database did not answer: a throw, never a pass.
  const none = Object.assign(async (): Promise<readonly Row[]> => [], { json: (v: unknown) => v });
  const empty = createPostgresStartupPreflight({ client: {
    ...client,
    transaction: async <T>(_signal: AbortSignal, _bounds: TransactionBounds, work: (s: PgTransactionScope) => Promise<T>): Promise<T> =>
      work(none as unknown as PgTransactionScope),
  } });
  await assert.rejects(() => empty.parameterLogging(new AbortController().signal), /preflight_answer_invalid/);
});
