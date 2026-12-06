// Phase 4.0 M3 S1b — trusted executor against a REAL disposable PostgreSQL.
//
// Everything here runs against a throwaway `tmpos_s1b_*` database: locally a cluster this
// harness creates on a task-owned Unix socket, in CI the workflow's disposable loopback
// service. No managed provider, no persistent application database, and no ambient application
// DSN is ever consulted — the executor itself refuses anything that is not a disposable local
// target.
//
// These are the properties a fake port cannot prove: that the advisory lock is genuinely
// SESSION-scoped and survives a per-file commit, that the backend PID is genuinely stable
// across those commits, that a dirty marker is genuinely DURABLE after a rolled-back schema
// transaction, and that a rerun is genuinely idempotent.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveDisposableTarget, testClient } from './localPostgres.harness.mjs';
import {
  assertDisposableTestDsn,
  createPostgresExecutor,
  runTrustedApply,
  runTrustedLedgerRead,
  verifyLedgerShape,
  EXECUTOR_CODES,
} from '../../server/platform-identity/migrationExecutor.ts';
import { ENGINE_CODES, createNodeFsPort } from '../../server/platform-identity/migrationEngine.ts';

const LOCK_KEY = 720100301;
const CREDENTIAL = { purpose: 'migration', migratorRef: 's1b-migrator', runtimeRef: 's1b-runtime' };
const NOW = () => new Date().toISOString();

// ---------------------------------------------------------------------------
// cluster lifecycle — one disposable target for the whole file
// ---------------------------------------------------------------------------

const TARGET = resolveDisposableTarget('S1b');
const TARGET_DSN = TARGET.dsn;
const cluster = TARGET.cluster ?? null;
assertDisposableTestDsn(TARGET_DSN);

/** A SECOND, independent connection used only for out-of-band assertions. max:1 keeps every
 *  probe on ONE backend, which an advisory-lock observation depends on. */
const observer = testClient(TARGET, { max: 1, prepare: false, idle_timeout: 0, onnotice: () => {} });

const fixtureDirs = [];

test.after(async () => {
  await observer.end({ timeout: 5 }).catch(() => {});
  for (const d of fixtureDirs) rmSync(d, { recursive: true, force: true });
  if (cluster !== null) {
    const life = cluster.stop();
    assert.equal(life.stopped, true, 'the task-created PostgreSQL process must be stopped');
    assert.equal(life.removed, true, 'the task-created temporary directory must be removed');
  }
});

// ---------------------------------------------------------------------------
// migration fixtures — written into a throwaway directory, never the repository
// ---------------------------------------------------------------------------

function fixtures(files) {
  const dir = mkdtempSync(join(tmpdir(), 's1b-mig-'));
  fixtureDirs.push(dir);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return createNodeFsPort(dir, 'tests/db/fixtures');
}

const TWO_GOOD = {
  '001_alpha_table.up.sql': 'create table if not exists s1b_alpha (id int primary key);\n',
  '001_alpha_table.down.sql': 'drop table if exists s1b_alpha;\n',
  '002_beta_table.up.sql': 'create table if not exists s1b_beta (id int primary key);\n',
  '002_beta_table.down.sql': 'drop table if exists s1b_beta;\n',
};
const ONE_BROKEN = {
  '001_gamma_table.up.sql': 'create table if not exists s1b_gamma (id int primary key);\nselect 1/0;\n',
  '001_gamma_table.down.sql': 'drop table if exists s1b_gamma;\n',
};

/** Reset the disposable database between cases: the ledger and every fixture table. */
async function resetTarget() {
  await observer.unsafe('drop table if exists public.schema_migrations, s1b_alpha, s1b_beta, s1b_gamma cascade');
}

/**
 * Run one apply against the disposable target. `wrapSession` and `wrapLedger` let a case observe
 * the real ports without changing what the executor does.
 */
async function applyWith(fsPort, opts = {}) {
  const dsn = assertDisposableTestDsn(TARGET_DSN);
  const handle = await createPostgresExecutor(dsn);
  const adapter = opts.wrapSession
    ? {
        reserve: async (mode) => opts.wrapSession(await handle.adapter.reserve(mode)),
        cancelReserve: handle.adapter.cancelReserve,
      }
    : handle.adapter;
  try {
    return await runTrustedApply({
      fsPort,
      adapter,
      ledger: opts.wrapLedger ? opts.wrapLedger(handle.ledger) : handle.ledger,
      connectionMode: 'session',
      credential: CREDENTIAL,
      lockKey: opts.lockKey ?? LOCK_KEY,
      now: NOW,
      deadlineMs: opts.deadlineMs ?? 20000,
      transactionModeByVersion: opts.transactionModeByVersion,
    });
  } finally {
    await handle.dispose();
  }
}

// ---------------------------------------------------------------------------
// 28: only the disposable database is ever reached
// ---------------------------------------------------------------------------

test('S1b-28: only a disposable tmpos_s1b_ database is reachable, and it is the one in use', async () => {
  const dsn = assertDisposableTestDsn(TARGET_DSN);
  assert.match(dsn.database, /^tmpos_s1b_/, 'the target database must be disposable by name');
  const [{ current_database: live }] = await observer`select current_database()`;
  assert.equal(live, dsn.database, 'the connection really is bound to the disposable database');
  // The same validator refuses a managed endpoint outright, with no connection attempt.
  assert.throws(
    () => assertDisposableTestDsn('postgres://u:p@db.prod-managed.example.com:5432/tmpos_s1b_x'),
    (e) => e.code === EXECUTOR_CODES.TEST_DSN_HOST_NOT_LOCAL,
  );
});

// ---------------------------------------------------------------------------
// 11, 15: dirty-before-schema, and one stable backend across per-file commits
// ---------------------------------------------------------------------------

test('S1b-11+15: the dirty marker commits BEFORE schema execution; the backend PID never changes', async () => {
  await resetTarget();
  const identityTokens = [];
  const markerVisibleAt = [];

  const report = await applyWith(fixtures(TWO_GOOD), {
    wrapSession: (s) => ({
      ...s,
      backendIdentity: async () => {
        const id = await s.backendIdentity();
        identityTokens.push(id.token);
        return id;
      },
    }),
    wrapLedger: (real) => ({
      readLedger: (s) => real.readLedger(s),
      insertDirtyAttempt: async (s, row) => {
        await real.insertDirtyAttempt(s, row);
        // OUT OF BAND, on a DIFFERENT connection: the marker must already be visible, which is
        // only true if it committed in its own transaction before any schema work began.
        const rows = await observer`select dirty from public.schema_migrations where version = ${row.version}`;
        markerVisibleAt.push({ version: row.version, visible: rows.length === 1, dirty: rows[0]?.dirty });
      },
      finalizeApplied: (s, row, txScoped) => real.finalizeApplied(s, row, txScoped),
    }),
  });

  assert.equal(report.outcome, 'complete', `apply failed: ${report.code}`);
  assert.deepEqual(report.applied, ['001', '002']);
  assert.equal(report.disposal, 'closed', 'a fully verified run closes cleanly');

  for (const seen of markerVisibleAt) {
    assert.equal(seen.visible, true, `the dirty marker for ${seen.version} must be committed and visible`);
    assert.equal(seen.dirty, true, `the marker for ${seen.version} must be dirty before schema work`);
  }
  // capture + verify points: at least one per migration block plus the framing checks.
  assert.ok(identityTokens.length >= 8, `expected many identity checks, got ${identityTokens.length}`);
  assert.equal(new Set(identityTokens).size, 1, 'ONE backend served the entire run, including every per-file commit');
  assert.match(identityTokens[0], /^pid:\d+$/, 'the identity token is the real backend pid');

  const applied = await observer`select version, dirty from public.schema_migrations order by version`;
  assert.deepEqual(applied.map((r) => [r.version, r.dirty]), [['001', false], ['002', false]]);
  const [t] = await observer`select to_regclass('public.s1b_alpha') is not null as a,
                                    to_regclass('public.s1b_beta') is not null as b`;
  assert.equal(t.a, true, 'migration 001 really created its table');
  assert.equal(t.b, true, 'migration 002 really created its table');
});

test('S1b-19: a successful rerun is idempotent — nothing pending, no second write', async () => {
  // Self-contained: establish the applied state here rather than inheriting it from whichever
  // test happened to run before, so an upstream failure cannot cascade into a misleading one here.
  await resetTarget();
  const first = await applyWith(fixtures(TWO_GOOD));
  assert.equal(first.outcome, 'complete', first.code ?? '');
  const before = await observer`select version, checksum, finished_at from public.schema_migrations order by version`;
  const report = await applyWith(fixtures(TWO_GOOD));
  assert.equal(report.outcome, 'complete', report.code ?? '');
  assert.deepEqual(report.applied, [], 'a rerun applies nothing');
  assert.deepEqual(report.executedChecksums, [], 'a rerun executes no SQL');
  const after = await observer`select version, checksum, finished_at from public.schema_migrations order by version`;
  assert.deepEqual(
    after.map((r) => [r.version, r.checksum, String(r.finished_at)]),
    before.map((r) => [r.version, r.checksum, String(r.finished_at)]),
    'the ledger is byte-for-byte unchanged by an idempotent rerun',
  );
});

// ---------------------------------------------------------------------------
// 14b: the run lock is genuinely SESSION-scoped across a per-file commit
// ---------------------------------------------------------------------------

test('S1b-14b: the run lock is SESSION-scoped — still held after each per-file commit', async () => {
  await resetTarget();
  const stolenAtFinalize = [];
  const report = await applyWith(fixtures(TWO_GOOD), {
    wrapLedger: (real) => ({
      readLedger: (s) => real.readLedger(s),
      insertDirtyAttempt: (s, row) => real.insertDirtyAttempt(s, row),
      finalizeApplied: async (s, row, txScoped) => {
        const out = await real.finalizeApplied(s, row, txScoped);
        // An XACT-scoped lock would already have been released by 001's commit. A SESSION-scoped
        // lock is still held, so this foreign attempt must FAIL.
        const [{ stolen }] = await observer`select pg_try_advisory_lock(${LOCK_KEY}::bigint) as stolen`;
        if (stolen === true) await observer`select pg_advisory_unlock(${LOCK_KEY}::bigint)`;
        stolenAtFinalize.push(stolen === true);
        return out;
      },
    }),
  });
  assert.equal(report.outcome, 'complete', report.code ?? '');
  assert.equal(stolenAtFinalize.length, 2, 'both per-file finalize points were observed');
  assert.deepEqual(stolenAtFinalize, [false, false], 'the run lock was never stealable mid-run');
});

// ---------------------------------------------------------------------------
// 12, 13: a mid-file failure leaves a DURABLE dirty marker that blocks the rerun
// ---------------------------------------------------------------------------

test('S1b-12: a mid-file failure leaves a DURABLE dirty marker after the schema transaction rolls back', async () => {
  await resetTarget();
  const report = await applyWith(fixtures(ONE_BROKEN));
  assert.equal(report.outcome, 'failed', 'a failing migration must fail the run');
  assert.equal(report.disposal, 'terminated', 'the session is destroyed, never pooled');

  const rows = await observer`select version, dirty, finished_at from public.schema_migrations`;
  assert.equal(rows.length, 1, 'the dirty marker survived the rolled-back schema transaction');
  assert.equal(rows[0].version, '001');
  assert.equal(rows[0].dirty, true, 'the marker is still dirty');
  assert.equal(rows[0].finished_at, null, 'the run never finalized');
  const [{ present }] = await observer`select to_regclass('public.s1b_gamma') is not null as present`;
  assert.equal(present, false, 'the partial schema change rolled back with its transaction');
});

test('S1b-13: an unresolved dirty marker blocks an ordinary rerun before any effect', async () => {
  // Self-contained: create the dirty marker in this test rather than inheriting it.
  await resetTarget();
  const failed = await applyWith(fixtures(ONE_BROKEN));
  assert.equal(failed.outcome, 'failed', 'precondition: the first attempt must fail dirty');
  const report = await applyWith(fixtures(ONE_BROKEN));
  assert.equal(report.outcome, 'refused');
  assert.equal(report.code, ENGINE_CODES.UNRESOLVED_DIRTY_ATTEMPT);
  assert.deepEqual(report.executedChecksums, [], 'a dirty ledger admits no SQL at all');
});

// ---------------------------------------------------------------------------
// 14: a concurrent holder excludes the executor
// ---------------------------------------------------------------------------

test('S1b-14: a concurrent holder of the run lock excludes the executor', async () => {
  await resetTarget();
  const holder = testClient(TARGET, { max: 1, prepare: false, idle_timeout: 0, onnotice: () => {} });
  const held = await holder.reserve();
  try {
    const [{ locked }] = await held`select pg_try_advisory_lock(${LOCK_KEY}::bigint) as locked`;
    assert.equal(locked, true, 'the fixture must hold the run lock');
    const report = await applyWith(fixtures(TWO_GOOD));
    assert.equal(report.outcome, 'failed');
    assert.equal(report.code, ENGINE_CODES.RUN_LOCK_UNAVAILABLE, 'a second runner must be excluded');
    assert.deepEqual(report.executedChecksums, [], 'an excluded runner executes no SQL');
  } finally {
    await holder.end({ timeout: 0 }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// 16: backend identity drift fails closed and disposes the session
// ---------------------------------------------------------------------------

test('S1b-16: a backend identity change fails closed and destroys the session', async () => {
  await resetTarget();
  let reads = 0;
  const report = await applyWith(fixtures(TWO_GOOD), {
    wrapSession: (s) => ({
      ...s,
      backendIdentity: async () => {
        const real = await s.backendIdentity();
        reads += 1;
        // Simulate the run being moved to a different physical backend mid-flight — exactly what
        // a pooler or a silent reconnect would do.
        return reads > 1 ? { token: `${real.token}-moved` } : real;
      },
    }),
  });
  assert.equal(report.outcome, 'failed');
  assert.equal(report.code, ENGINE_CODES.BACKEND_IDENTITY_CHANGED);
  assert.equal(report.disposal, 'terminated', 'a drifted backend must be destroyed, never pooled');
  assert.deepEqual(report.executedChecksums, [], 'no schema statement runs after identity drift');
});

// ---------------------------------------------------------------------------
// 18 against real PostgreSQL: a forbidden-mode migration uses no bracket
// ---------------------------------------------------------------------------

test('S1b-18b: a transaction-forbidden migration applies with no bracket and still finalizes', async () => {
  await resetTarget();
  const report = await applyWith(fixtures(TWO_GOOD), {
    transactionModeByVersion: { '001': 'forbidden', '002': 'forbidden' },
  });
  assert.equal(report.outcome, 'complete', report.code ?? '');
  assert.deepEqual(report.applied, ['001', '002']);
  const rows = await observer`select version, dirty from public.schema_migrations order by version`;
  assert.deepEqual(rows.map((r) => [r.version, r.dirty]), [['001', false], ['002', false]]);
});

// ---------------------------------------------------------------------------
// no leakage from a real driver
// ---------------------------------------------------------------------------

test('S1b-8b: a real driver failure never leaks SQL, a DSN, or a stack into the report', async () => {
  await resetTarget();
  const report = await applyWith(fixtures(ONE_BROKEN));
  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes('select 1/0'), 'no migration SQL may appear in the report');
  assert.ok(!/postgres:\/\//.test(serialized), 'no DSN may appear in the report');
  assert.ok(!serialized.includes('division by zero'), 'no driver message may appear in the report');
  assert.ok(!serialized.includes(TARGET_DSN), 'the target DSN may never appear');
});

// ---------------------------------------------------------------------------
// the forbidden-mode guarantee and the server-side bounds, proved for real
// ---------------------------------------------------------------------------

const FORBIDDEN_MULTI = {
  '001_multi_forbidden.up.sql':
    "set lock_timeout = '5s';\ncreate index concurrently if not exists s1b_idx on s1b_alpha (id);\n",
  '001_multi_forbidden.down.sql': 'drop index if exists s1b_idx;\n',
};

test('S1b-30b: PostgreSQL really rejects a multi-statement forbidden-mode batch; the executor refuses first', async () => {
  await resetTarget();
  await observer.unsafe('create table if not exists s1b_alpha (id int primary key)');

  // GROUND TRUTH: sent as ONE simple-query batch, PostgreSQL wraps it in an implicit transaction
  // and rejects the concurrent index - even though no BEGIN was ever issued by anyone.
  let raw = 'NO ERROR';
  try {
    await observer.unsafe(FORBIDDEN_MULTI['001_multi_forbidden.up.sql']).simple();
  } catch (e) {
    raw = `${e.code} ${e.message}`;
  }
  assert.match(raw, /^25001 /, `expected SQLSTATE 25001, got: ${raw}`);
  assert.match(raw, /cannot run inside a transaction block/);

  // The executor therefore refuses BEFORE running anything, rather than promising a guarantee
  // that the wire protocol withdraws.
  const report = await applyWith(fixtures(FORBIDDEN_MULTI), {
    transactionModeByVersion: { '001': 'forbidden' },
  });
  assert.equal(report.outcome, 'refused', 'refused at plan time, before any effect');
  assert.equal(report.code, EXECUTOR_CODES.FORBIDDEN_MODE_MULTI_STATEMENT);
  assert.deepEqual(report.executedChecksums, [], 'nothing may execute');
  // The ledger table may not even exist: it is created lazily by the first dirty-marker write,
  // and a plan-time refusal never reaches one. Existence is therefore checked FIRST — a query
  // merely referencing an absent relation still fails at parse time.
  const [{ present }] = await observer`select to_regclass('public.schema_migrations') is not null as present`;
  const written = present ? (await observer`select count(*)::int as n from public.schema_migrations`)[0].n : 0;
  assert.equal(written, 0, 'not even a dirty marker is written');
  await observer.unsafe('drop table if exists s1b_alpha cascade');
});

test('S1b-36: a SINGLE-statement forbidden-mode migration really runs outside any transaction block', async () => {
  await resetTarget();
  await observer.unsafe('create table if not exists s1b_alpha (id int primary key)');
  const CONCURRENT = {
    '001_concurrent_idx.up.sql': 'create index concurrently if not exists s1b_idx on s1b_alpha (id);\n',
    '001_concurrent_idx.down.sql': 'drop index if exists s1b_idx;\n',
  };
  const report = await applyWith(fixtures(CONCURRENT), { transactionModeByVersion: { '001': 'forbidden' } });
  assert.equal(report.outcome, 'complete', `CREATE INDEX CONCURRENTLY must succeed outside a bracket: ${report.code}`);
  const [{ present }] = await observer`select to_regclass('public.s1b_idx') is not null as present`;
  assert.equal(present, true, 'the concurrent index really was created');
  await observer.unsafe('drop table if exists s1b_alpha cascade');
});

test('S1b-37: the SERVER cancels a runaway statement on the executor\'s own session', async () => {
  await resetTarget();
  // A tiny server-side bound against a huge client-side deadline. If the statement dies fast, it
  // can ONLY be PostgreSQL cancelling it — the client is still willing to wait 30 seconds. That
  // is the difference between a bound the server enforces and one this process merely observes.
  const handle = await createPostgresExecutor(assertDisposableTestDsn(TARGET_DSN), { statementTimeoutMs: 250 });
  try {
    const session = await handle.adapter.reserve('session');
    await session.confirmLive();
    const started = Date.now();
    let code = 'NO ERROR';
    try {
      await session.executeSql('select pg_sleep(20)', false);
    } catch (e) {
      code = e.code ?? 'unknown';
    }
    const elapsed = Date.now() - started;
    assert.equal(code, '57014', `expected SQLSTATE 57014 (query_canceled), got ${code}`);
    assert.ok(elapsed < 10000, `the server bound must fire long before the client would (${elapsed}ms)`);
  } finally {
    await handle.dispose();
  }
});

// ---------------------------------------------------------------------------
// 38: the ledger the executor creates or writes grants nothing to PUBLIC or the Data API roles
// ---------------------------------------------------------------------------

/** Every table- and column-level grant on the ledger held by PUBLIC or a Data API role, as sorted text. */
async function ledgerApiGrants() {
  const rows = await observer`
    select coalesce(r.rolname, 'PUBLIC') || ':' || x.privilege_type as g
      from pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) x
      left join pg_catalog.pg_roles r on r.oid = x.grantee
     where c.oid = 'public.schema_migrations'::regclass and (x.grantee = 0 or r.rolname in ('anon', 'authenticated', 'service_role'))
    union all
    select coalesce(r.rolname, 'PUBLIC') || ':' || x.privilege_type || '(' || a.attname || ')'
      from pg_catalog.pg_attribute a, pg_catalog.aclexplode(a.attacl) x
      left join pg_catalog.pg_roles r on r.oid = x.grantee
     where a.attrelid = 'public.schema_migrations'::regclass and (x.grantee = 0 or r.rolname in ('anon', 'authenticated', 'service_role'))
    order by 1`;
  return rows.map((r) => r.g);
}

test('S1b-38: under default privileges that grant the API roles every new table, the ledger is created and kept grant-free', async () => {
  await resetTarget();
  const [{ me }] = await observer`select current_user as me`;
  const createdRoles = [];
  try {
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const [{ n }] = await observer`select count(*)::int as n from pg_catalog.pg_roles where rolname = ${role}`;
      if (n === 0) { await observer.unsafe(`create role ${role} nologin`); createdRoles.push(role); }
    }
    await observer.unsafe(`alter default privileges for role "${me}" in schema public grant all on tables to anon, authenticated, service_role`);

    // (a) a ledger created by an apply carries none of those grants.
    const only001 = { '001_alpha_table.up.sql': TWO_GOOD['001_alpha_table.up.sql'], '001_alpha_table.down.sql': TWO_GOOD['001_alpha_table.down.sql'] };
    const first = await applyWith(fixtures(only001));
    assert.equal(first.outcome, 'complete', first.code ?? '');
    // Control: the default privileges are live — the migration's own new table did receive them.
    const [{ alphaAnon }] = await observer`select pg_catalog.has_table_privilege('anon', 'public.s1b_alpha', 'SELECT') as "alphaAnon"`;
    assert.equal(alphaAnon, true, 'the default privileges really grant a new public table to anon');
    assert.deepEqual(await ledgerApiGrants(), [], 'a new ledger grants nothing to PUBLIC, anon, authenticated or service_role');

    // (b) grants put back on the existing ledger are removed by the next apply that writes it.
    await observer.unsafe('grant all on table public.schema_migrations to public, anon, authenticated, service_role');
    await observer.unsafe('grant select (version), update (dirty) on table public.schema_migrations to anon, authenticated, service_role');
    assert.notDeepEqual(await ledgerApiGrants(), [], 'the re-grant really landed');
    // A non-API grantee, standing in for the runtime login's provisioned read, must keep its grant.
    await observer.unsafe('drop role if exists s1b_ledger_runtime');
    await observer.unsafe('create role s1b_ledger_runtime nologin');
    await observer.unsafe('grant select on table public.schema_migrations to s1b_ledger_runtime');
    const second = await applyWith(fixtures(TWO_GOOD));
    assert.equal(second.outcome, 'complete', second.code ?? '');
    assert.deepEqual(second.applied, ['002']);
    assert.deepEqual(await ledgerApiGrants(), [], 'the next apply removes every table and column grant again');
    for (const role of ['public', 'anon', 'authenticated', 'service_role']) {
      const [p] = await observer`select
          pg_catalog.has_table_privilege(${role}, 'public.schema_migrations', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') as t,
          pg_catalog.has_any_column_privilege(${role}, 'public.schema_migrations', 'SELECT, INSERT, UPDATE, REFERENCES') as c`;
      assert.deepEqual({ ...p }, { t: false, c: false }, `${role} holds no privilege on the ledger`);
    }
    const [{ runtimeRead }] = await observer`select pg_catalog.has_table_privilege('s1b_ledger_runtime', 'public.schema_migrations', 'SELECT') as "runtimeRead"`;
    assert.equal(runtimeRead, true, 'the revoke leaves grants to other roles in place');
    // service_role keeps what it holds on every other object: the migrations' own tables still carry it.
    const [{ serviceAlpha, serviceBeta }] = await observer`select
        pg_catalog.has_table_privilege('service_role', 'public.s1b_alpha', 'SELECT, INSERT, UPDATE, DELETE') as "serviceAlpha",
        pg_catalog.has_table_privilege('service_role', 'public.s1b_beta', 'SELECT, INSERT, UPDATE, DELETE') as "serviceBeta"`;
    assert.deepEqual({ serviceAlpha, serviceBeta }, { serviceAlpha: true, serviceBeta: true }, 'service_role keeps its grants outside the ledger');
  } finally {
    await observer.unsafe(`alter default privileges for role "${me}" in schema public revoke all on tables from anon, authenticated, service_role`).catch(() => {});
    await resetTarget().catch(() => {}); // the role drops below must run even if the reset fails
    await observer.unsafe('drop owned by s1b_ledger_runtime; drop role if exists s1b_ledger_runtime').catch(() => {});
    for (const role of createdRoles) await observer.unsafe(`drop owned by ${role}; drop role ${role}`);
  }
});

// ---------------------------------------------------------------------------
// 39: access the revoke cannot remove (here: inherited through a role membership) refuses the write
// ---------------------------------------------------------------------------

test('S1b-39: an API role that still reaches the ledger through another role makes the next ledger write refuse, with nothing written', async () => {
  await resetTarget();
  const createdRoles = [];
  try {
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const [{ n }] = await observer`select count(*)::int as n from pg_catalog.pg_roles where rolname = ${role}`;
      if (n === 0) { await observer.unsafe(`create role ${role} nologin`); createdRoles.push(role); }
    }
    const only001 = { '001_alpha_table.up.sql': TWO_GOOD['001_alpha_table.up.sql'], '001_alpha_table.down.sql': TWO_GOOD['001_alpha_table.down.sql'] };
    assert.equal((await applyWith(fixtures(only001))).outcome, 'complete');

    await observer.unsafe('drop role if exists s1b_ledger_reader');
    await observer.unsafe('create role s1b_ledger_reader nologin');
    // MAINTAIN exists only from PostgreSQL 17, the hosted version.
    const [{ v }] = await observer`select pg_catalog.current_setting('server_version_num')::int as v`;
    const cases = [...(v >= 170000 ? ['SELECT', 'MAINTAIN'] : ['SELECT']).map((privilege) => ({ role: 'anon', privilege })),
      { role: 'service_role', privilege: 'SELECT' }];
    for (const { role, privilege } of cases) {
      await observer.unsafe(`grant s1b_ledger_reader to ${role} with inherit true`); // explicit INHERIT, so the reach does not depend on the role's own INHERIT setting
      await observer.unsafe(`grant ${privilege} on table public.schema_migrations to s1b_ledger_reader`);
      const [{ reach }] = await observer`select pg_catalog.has_table_privilege(${role}, 'public.schema_migrations', ${privilege}) as reach`;
      assert.equal(reach, true, `precondition: ${role} reaches the ledger (${privilege}) only through the membership`);

      const report = await applyWith(fixtures(TWO_GOOD));
      assert.equal(report.outcome, 'failed', `${role} ${privilege}: the ledger write must refuse while an API role can still reach the ledger`);
      assert.equal(report.code, ENGINE_CODES.PORT_OPERATION_FAILED);
      assert.equal(report.dirtyMarkerWrite, 'unknown');
      const rows = await observer`select version, dirty from public.schema_migrations order by version`;
      assert.deepEqual(rows.map((r) => ({ ...r })), [{ version: '001', dirty: false }], 'no dirty or new ledger row');
      const [{ beta }] = await observer`select to_regclass('public.s1b_beta') is not null as beta`;
      assert.equal(beta, false, 'migration 002 never ran');
      await observer.unsafe(`revoke ${privilege} on table public.schema_migrations from s1b_ledger_reader`);
      await observer.unsafe(`revoke s1b_ledger_reader from ${role}`);
    }

    // With the residual access gone, the same apply goes through: the refusal was the access check.
    const after = await applyWith(fixtures(TWO_GOOD));
    assert.equal(after.outcome, 'complete', after.code ?? '');
    assert.deepEqual(after.applied, ['002']);
  } finally {
    for (const role of ['anon', 'service_role']) await observer.unsafe(`revoke s1b_ledger_reader from ${role}`).catch(() => {});
    await resetTarget().catch(() => {}); // the role drops below must run even if the reset fails
    await observer.unsafe('drop owned by s1b_ledger_reader; drop role if exists s1b_ledger_reader').catch(() => {});
    for (const role of createdRoles) await observer.unsafe(`drop owned by ${role}; drop role ${role}`);
  }
});

// ---------------------------------------------------------------------------
// 40: a NEW ledger whose check refuses is never created — the create and the check are one transaction
// ---------------------------------------------------------------------------

test('S1b-40: when an API role would still reach a newly created ledger, the ledger is not created at all', async () => {
  await resetTarget();
  const [{ me }] = await observer`select current_user as me`;
  const createdRoles = [];
  try {
    for (const role of ['anon', 'authenticated']) {
      const [{ n }] = await observer`select count(*)::int as n from pg_catalog.pg_roles where rolname = ${role}`;
      if (n === 0) { await observer.unsafe(`create role ${role} nologin`); createdRoles.push(role); }
    }
    await observer.unsafe('drop role if exists s1b_ledger_reader');
    await observer.unsafe('create role s1b_ledger_reader nologin');
    await observer.unsafe('grant s1b_ledger_reader to anon with inherit true'); // explicit INHERIT, so the reach does not depend on the role's own INHERIT setting
    await observer.unsafe(`alter default privileges for role "${me}" in schema public grant select on tables to s1b_ledger_reader`);
    const only001 = { '001_alpha_table.up.sql': TWO_GOOD['001_alpha_table.up.sql'], '001_alpha_table.down.sql': TWO_GOOD['001_alpha_table.down.sql'] };

    const report = await applyWith(fixtures(only001));
    assert.equal(report.outcome, 'failed', report.code ?? '');
    assert.equal(report.code, ENGINE_CODES.PORT_OPERATION_FAILED);
    const [{ ledger, alpha }] = await observer`select to_regclass('public.schema_migrations') is not null as ledger,
        to_regclass('public.s1b_alpha') is not null as alpha`;
    assert.deepEqual({ ledger, alpha }, { ledger: false, alpha: false }, 'the refused check rolled back the create; 001 never ran');

    await observer.unsafe('revoke s1b_ledger_reader from anon');
    const after = await applyWith(fixtures(only001));
    assert.equal(after.outcome, 'complete', after.code ?? '');
  } finally {
    await observer.unsafe(`alter default privileges for role "${me}" in schema public revoke select on tables from s1b_ledger_reader`).catch(() => {});
    await observer.unsafe('revoke s1b_ledger_reader from anon').catch(() => {});
    await resetTarget().catch(() => {}); // the role drops below must run even if the reset fails
    await observer.unsafe('drop owned by s1b_ledger_reader; drop role if exists s1b_ledger_reader').catch(() => {});
    for (const role of createdRoles) await observer.unsafe(`drop owned by ${role}; drop role ${role}`);
  }
});

// ---------------------------------------------------------------------------
// 47: plain PostgreSQL has none of the Data API roles, and the ledger setup does not need them
// ---------------------------------------------------------------------------

test('S1b-47: without anon, authenticated or service_role the ledger is created owner-only and a later write still completes', async (t) => {
  // Roles are cluster-wide and other suites leave anon and authenticated behind; CI runs this suite first.
  const [{ present }] = await observer`select count(*)::int as present from pg_catalog.pg_roles
      where rolname in ('anon', 'authenticated', 'service_role')`;
  if (present !== 0) return t.skip('this cluster already has a Data API role, so it is not plain PostgreSQL');
  await resetTarget();
  try {
    const only001 = { '001_alpha_table.up.sql': TWO_GOOD['001_alpha_table.up.sql'], '001_alpha_table.down.sql': TWO_GOOD['001_alpha_table.down.sql'] };
    const first = await applyWith(fixtures(only001));
    assert.equal(first.outcome, 'complete', first.code ?? '');
    const second = await applyWith(fixtures(TWO_GOOD));
    assert.equal(second.outcome, 'complete', second.code ?? '');
    assert.deepEqual(second.applied, ['002']);
    const grantees = await observer`select distinct coalesce(r.rolname, 'PUBLIC') as g
        from pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) x left join pg_catalog.pg_roles r on r.oid = x.grantee
       where c.oid = 'public.schema_migrations'::regclass`;
    const [{ owner }] = await observer`select pg_catalog.pg_get_userbyid(relowner) as owner from pg_catalog.pg_class
        where oid = 'public.schema_migrations'::regclass`;
    assert.deepEqual(grantees.map((r) => r.g), [owner], 'only the owner holds privileges on the ledger');
  } finally {
    await resetTarget();
  }
});

// ---------------------------------------------------------------------------
// 41–43: row security on the ledger (B1, Option B) — enabled, never forced, never applying to the runner
// ---------------------------------------------------------------------------

const ONLY_001 = () => ({ '001_alpha_table.up.sql': TWO_GOOD['001_alpha_table.up.sql'], '001_alpha_table.down.sql': TWO_GOOD['001_alpha_table.down.sql'] });
const ledgerRowSecurity = async () => {
  const [r] = await observer`select relrowsecurity as rls, relforcerowsecurity as forced from pg_catalog.pg_class
      where oid = 'public.schema_migrations'::pg_catalog.regclass`;
  return { ...r };
};

test('S1b-41: a new ledger has row security enabled and not forced, and an apply re-enables it where it was disabled', async () => {
  await resetTarget();
  try {
    const first = await applyWith(fixtures(ONLY_001()));
    assert.equal(first.outcome, 'complete', first.code ?? '');
    assert.deepEqual(await ledgerRowSecurity(), { rls: true, forced: false }, 'the create enables row security, without FORCE');

    await observer.unsafe('alter table public.schema_migrations disable row level security');
    assert.deepEqual(await ledgerRowSecurity(), { rls: false, forced: false }, 'precondition: row security really is off');
    const second = await applyWith(fixtures(TWO_GOOD));
    assert.equal(second.outcome, 'complete', second.code ?? '');
    assert.deepEqual(second.applied, ['002']);
    assert.deepEqual(await ledgerRowSecurity(), { rls: true, forced: false }, 'the next ledger write enabled it again');
    const rows = await observer`select version, dirty from public.schema_migrations order by version`;
    assert.deepEqual(rows.map((r) => ({ ...r })), [{ version: '001', dirty: false }, { version: '002', dirty: false }]);
  } finally {
    await resetTarget();
  }
});

test('S1b-42: with row security FORCED on the ledger the next ledger write refuses, with nothing written; after NO FORCE it completes', async () => {
  await resetTarget();
  try {
    assert.equal((await applyWith(fixtures(ONLY_001()))).outcome, 'complete');
    // The harness runner is the bootstrap superuser, which bypasses row security even with FORCE: the refusal
    // comes from relforcerowsecurity, not from rows hidden from the runner.
    await observer.unsafe('alter table public.schema_migrations force row level security');
    const before = await observer`select version, checksum, dirty, started_at::text, finished_at::text from public.schema_migrations order by version`;

    const report = await applyWith(fixtures(TWO_GOOD));
    assert.equal(report.outcome, 'failed', 'the ledger write must refuse while row security is forced');
    assert.equal(report.code, ENGINE_CODES.PORT_OPERATION_FAILED);
    assert.equal(report.dirtyMarkerWrite, 'unknown');
    const after = await observer`select version, checksum, dirty, started_at::text, finished_at::text from public.schema_migrations order by version`;
    assert.deepEqual(after.map((r) => ({ ...r })), before.map((r) => ({ ...r })), 'no dirty or new ledger row');
    const [{ beta }] = await observer`select to_regclass('public.s1b_beta') is not null as beta`;
    assert.equal(beta, false, 'migration 002 never ran');
    assert.deepEqual(await ledgerRowSecurity(), { rls: true, forced: true }, 'the refused message rolled back whole');

    await observer.unsafe('alter table public.schema_migrations no force row level security');
    const done = await applyWith(fixtures(TWO_GOOD));
    assert.equal(done.outcome, 'complete', done.code ?? '');
    assert.deepEqual(done.applied, ['002']);
  } finally {
    await observer.unsafe('alter table if exists public.schema_migrations no force row level security').catch(() => {});
    await resetTarget();
  }
});

test('S1b-43: verifyLedgerShape reports ROW_LEVEL_SECURITY for a session row security applies to, and nothing for the owner', async () => {
  await resetTarget();
  try {
    assert.equal((await applyWith(fixtures(ONLY_001()))).outcome, 'complete');
    const portOver = (sql) => ({ query: (text, params = []) => sql.unsafe(text, [...params]) });

    const owner = await verifyLedgerShape(portOver(observer));
    assert.equal(owner.present, true);
    assert.deepEqual(owner.failed, [], 'row security enabled and not forced is the approved ledger');
    assert.ok(!owner.categories.includes('ROW_LEVEL_SECURITY'), owner.categories.join(' | '));

    await observer.unsafe('drop role if exists s1b_ledger_catalog');
    await observer.unsafe('create role s1b_ledger_catalog nologin');
    await observer.unsafe('grant select on table public.schema_migrations to s1b_ledger_catalog');
    const reader = await observer.begin(async (sql) => {
      await sql.unsafe('set local role s1b_ledger_catalog');
      const [{ active }] = await sql`select pg_catalog.row_security_active('public.schema_migrations'::pg_catalog.regclass) as active`;
      assert.equal(active, true, 'precondition: row security applies to this non-owner session');
      return verifyLedgerShape(portOver(sql));
    });
    assert.ok(reader.categories.includes('ROW_LEVEL_SECURITY'), reader.categories.join(' | '));
    assert.ok(reader.failed.some((f) => /row-level security is forced or applies to the migration runner/.test(f)), reader.failed.join(' | '));
  } finally {
    await resetTarget();
    await observer.unsafe('drop owned by s1b_ledger_catalog; drop role if exists s1b_ledger_catalog').catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// 44–45: a runner that row security applies to refuses to read the ledger (status and empty-plan apply alike)
// ---------------------------------------------------------------------------

/** The disposable target's DSN with another (trust-authenticated, local) role as its user. */
function dsnAs(role) {
  const url = new URL(TARGET_DSN);
  if (url.username !== '') url.username = role;
  else url.searchParams.set('user', role);
  return url.toString();
}

/** One executor over `role`'s own session: the status read (runTrustedLedgerRead) or an apply. */
async function asRunner(role, run) {
  const handle = await createPostgresExecutor(assertDisposableTestDsn(dsnAs(role)));
  try {
    return await run(handle);
  } finally {
    await handle.dispose();
  }
}
const statusAs = (role) => asRunner(role, (h) => runTrustedLedgerRead({ adapter: h.adapter, ledger: h.ledger, connectionMode: 'session', deadlineMs: 20000 }));
const applyAs = (role, fsPort) => asRunner(role, (h) => runTrustedApply({
  fsPort, adapter: h.adapter, ledger: h.ledger, connectionMode: 'session', credential: CREDENTIAL, lockKey: LOCK_KEY, now: NOW, deadlineMs: 20000,
}));
const ledgerRowsNow = async () => (await observer`select version, checksum, dirty, started_at::text, finished_at::text
    from public.schema_migrations order by version`).map((r) => ({ ...r }));

test('S1b-44: with FORCE on the ledger, a non-superuser owner\'s status read and empty-plan apply both fail instead of reading hidden rows as unapplied', async () => {
  await resetTarget();
  await observer.unsafe('drop role if exists s1b_ledger_owner');
  try {
    assert.equal((await applyWith(fixtures(TWO_GOOD))).outcome, 'complete');
    await observer.unsafe('create role s1b_ledger_owner login nosuperuser nobypassrls');
    await observer.unsafe('alter table public.schema_migrations owner to s1b_ledger_owner');

    // Control: unforced, the owner is not subject to row security and reads every row; nothing is left to apply.
    const open = await statusAs('s1b_ledger_owner');
    assert.equal(open.outcome, 'complete', open.code ?? '');
    assert.deepEqual(open.rows.map((r) => r.version), ['001', '002']);
    const noop = await applyAs('s1b_ledger_owner', fixtures(TWO_GOOD));
    assert.equal(noop.outcome, 'complete', noop.code ?? '');
    assert.deepEqual(noop.applied, []);

    await observer.unsafe('alter table public.schema_migrations force row level security');
    const before = await ledgerRowsNow();
    const [{ active }] = await observer`select pg_catalog.row_security_active('public.schema_migrations'::regclass) as active`;
    assert.equal(active, false, 'precondition: the superuser observer still bypasses it');

    const status = await statusAs('s1b_ledger_owner');
    assert.equal(status.outcome, 'failed', 'a forced ledger hides every row from its owner: the status read must refuse');
    assert.equal(status.code, ENGINE_CODES.PORT_OPERATION_FAILED);
    assert.deepEqual(status.rows, [], 'no hidden row is reported, as applied or as missing');

    const apply = await applyAs('s1b_ledger_owner', fixtures(TWO_GOOD));
    assert.equal(apply.outcome, 'failed', 'an apply whose plan would read as empty (or as everything) must refuse');
    assert.equal(apply.code, ENGINE_CODES.PORT_OPERATION_FAILED);
    assert.deepEqual(apply.applied ?? [], []);
    assert.deepEqual(await ledgerRowsNow(), before, 'the ledger is unchanged');
  } finally {
    await observer.unsafe('alter table if exists public.schema_migrations no force row level security').catch(() => {});
    await resetTarget();
    await observer.unsafe('drop owned by s1b_ledger_owner; drop role if exists s1b_ledger_owner').catch(() => {});
  }
});

test('S1b-45: a non-owner runner that row security applies to refuses to read the ledger rather than return filtered rows', async () => {
  await resetTarget();
  await observer.unsafe('drop role if exists s1b_ledger_runner');
  try {
    assert.equal((await applyWith(fixtures(TWO_GOOD))).outcome, 'complete');
    await observer.unsafe('create role s1b_ledger_runner login nosuperuser nobypassrls');
    await observer.unsafe('grant select, insert, update on table public.schema_migrations to s1b_ledger_runner');
    // A policy that would show this runner every row but 001: read through it, 001 would look never applied.
    await observer.unsafe(`create policy s1b_runner_partial on public.schema_migrations for select to s1b_ledger_runner using (version <> '001')`);
    const before = await ledgerRowsNow();

    const status = await statusAs('s1b_ledger_runner');
    assert.equal(status.outcome, 'failed', 'the status read must refuse, not answer 002 alone');
    assert.equal(status.code, ENGINE_CODES.PORT_OPERATION_FAILED);
    assert.deepEqual(status.rows, []);
    const apply = await applyAs('s1b_ledger_runner', fixtures(TWO_GOOD));
    assert.equal(apply.outcome, 'failed', 'the apply must refuse, not re-run 001');
    assert.equal(apply.code, ENGINE_CODES.PORT_OPERATION_FAILED);
    assert.deepEqual(await ledgerRowsNow(), before, 'the ledger is unchanged');

    // Control: the same runner with BYPASSRLS reads both rows, so the refusal was row security.
    await observer.unsafe('alter role s1b_ledger_runner bypassrls');
    const bypass = await statusAs('s1b_ledger_runner');
    assert.equal(bypass.outcome, 'complete', bypass.code ?? '');
    assert.deepEqual(bypass.rows.map((r) => r.version), ['001', '002']);
  } finally {
    await resetTarget();
    await observer.unsafe('drop owned by s1b_ledger_runner; drop role if exists s1b_ledger_runner').catch(() => {});
  }
});

test('S1b-46: a view in the ledger\'s place that hides a row is refused, though row security never reports it', async () => {
  await resetTarget();
  const realRows = async () => (await observer`select version, checksum, dirty from public.s1b_real_ledger order by version`).map((r) => ({ ...r }));
  try {
    assert.equal((await applyWith(fixtures(TWO_GOOD))).outcome, 'complete');
    await observer.unsafe('alter table public.schema_migrations rename to s1b_real_ledger');
    await observer.unsafe(`create view public.schema_migrations as select * from public.s1b_real_ledger where version <> '001'`);
    const [{ active }] = await observer`select coalesce(pg_catalog.row_security_active('public.schema_migrations'::regclass), false) as active`;
    assert.equal(active, false, 'precondition: row security says nothing about a view');
    const before = await realRows();

    const handle = await createPostgresExecutor(assertDisposableTestDsn(TARGET_DSN));
    let status;
    try {
      status = await runTrustedLedgerRead({ adapter: handle.adapter, ledger: handle.ledger, connectionMode: 'session', deadlineMs: 20000 });
    } finally {
      await handle.dispose();
    }
    assert.equal(status.outcome, 'failed', 'the status read must refuse, not answer 002 alone');
    assert.equal(status.code, ENGINE_CODES.PORT_OPERATION_FAILED);
    assert.deepEqual(status.rows, []);
    const apply = await applyWith(fixtures(TWO_GOOD));
    assert.equal(apply.outcome, 'failed', 'the apply must refuse on the ledger shape, not plan from 002 alone');
    assert.equal(apply.code, ENGINE_CODES.PORT_OPERATION_FAILED);
    assert.deepEqual(await realRows(), before, 'the real ledger is unchanged');
  } finally {
    // If the test failed before the view existed, the name is still a table and DROP VIEW refuses it.
    await observer.unsafe('drop view if exists public.schema_migrations').catch(() => {});
    await observer.unsafe('drop table if exists public.s1b_real_ledger cascade');
    await resetTarget();
  }
});
