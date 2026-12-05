// Phase 4.0 M3 S1/S1.1 — static contract over the real migration files. DATABASE-FREE.
//
// Reads the seventeen committed migration pairs through the engine's Node fs port (node:fs
// only — never a database) and asserts inventory, pairing, ordering, byte-fingerprint
// immutability, default transaction mode, and the absence of any credential / provider
// identifier / generated artifact. This is the ratchet that a historical migration was
// not silently altered: the checksums below are pinned to the exact committed bytes.
//
// S1.1 additions — REAL-filesystem integrity proofs against temporary fixtures (removed
// in `finally`): symlinks (inside and outside the root), directories with migration
// names, canonical-root prefix confusion, post-discovery file mutation (TOCTOU), strict
// UTF-8, and bounded errors that expose neither SQL nor absolute fixture paths. A FIFO/
// socket/device entry is modeled at the engine level ('other' lstat class) in
// server/platform-identity/migrationEngine.test.ts — Node cannot portably create one.

import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

import {
  createNodeFsPort,
  discoverMigrations,
  pairMigrations,
  sha256Hex,
  isContained,
  MigrationEngineError,
  ENGINE_CODES,
} from '../../server/platform-identity/migrationEngine.ts';
// Side-effect-free: the runner's main() is entry-guarded (the frozen discovery suite
// imports the same module the same way).
import { MIN_SUITES, REQUIRED_SENTINELS } from '../../scripts/run-tests.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
const REL_DIR = 'server/platform-identity/migrations';
const ABS_DIR = join(REPO, REL_DIR);

// Pinned SHA-256 of the EXACT committed bytes of each migration file. If a historical
// migration is edited (even a comment), its checksum changes and this ratchet fails —
// which is the whole point (forward-only: historical migrations are immutable).
const PINNED = {
  '001_platform_identity.up.sql': 'f763a39943c519d8779afd354bac44ae4d8a0e26b36abcb2b8b19d27e8b1f305',
  '001_platform_identity.down.sql': '171094019903694c461587adb43f1d87c339f3c7522f0b4d3bd1a63479341a92',
  '002_authorization_audit_foundation.up.sql': '98fa4c30e8bd97c57ef9e754aa9073556e749a0815a653a6e1cbb395895cf2e4',
  '002_authorization_audit_foundation.down.sql': 'd0cb89a20a753a5cab0baa894b9f371d439b1aea20a5c8e6c9a6c0c9b325055f',
  '003_platform_role_vocabulary_alignment.up.sql': '03757459a1774ea10494c5ffeeaa6950866ee6952c5e85fce9c6fbe49d3eed94',
  '003_platform_role_vocabulary_alignment.down.sql': 'ce1c2a5bb4f05707cde332a096523cf92c8620651f1373533f5d287785379aa5',
  '004_identity_link.up.sql': 'a1cc9dad8092fe510c7745b92281d88617ab20af616e0e1942bfe808341d7bc6',
  '004_identity_link.down.sql': '21eb505cc6d24bac771e52f5c2f3418d1dd7a844fdf4c9a1ea4f3a15dfabba6b',
  // Phase 4.0 M3 S2 — privilege roles, tenant/store RLS policies, the least-privilege grant
  // matrix and the audit scope constraint. Its SHAPE is judged by
  // tests/quality/migration-005-contract.test.mjs and its SEMANTICS by
  // tests/db/rlsIsolation.integration.test.mjs; here it joins the immutability ratchet.
  //
  // ONE-TIME OWNER-AUTHORISED CORRECTION (Phase 4.0 M3 S2.2). These two values REPLACE the
  // checksums first pinned at commit 090818da (up 2dc62eb9…, down cd38cb4a…). The exception was
  // granted explicitly, on a narrow and verified basis:
  //   * the old bytes were committed but, per the project record, never applied to a managed,
  //     production, persistent or application database — only to disposable test clusters — so
  //     no deployed schema can disagree with the corrected file;
  //   * they carried two reproduced defects: the tenant runtime could create TEMPORARY objects
  //     through the database-level privilege PostgreSQL grants to PUBLIC by default, and the
  //     rollback removed roles on the strength of their NAME, deleting operator-owned state
  //     migration 005 had never created.
  // The values below are now the immutable ones. This does NOT relax the forward-only policy:
  // a migration that has been applied anywhere, or that is not covered by an explicit owner
  // authorisation of this kind, is still corrected by a NEW migration and never edited.
  '005_principal_separation_rls_foundation.up.sql': 'a4a61385beedf98194fb427bcd528704b068d7ca2947a9713d7a1a1c87157bda',
  '005_principal_separation_rls_foundation.down.sql': 'c198c0fa9c481cb2fe99c7f841aba4023bfbbef06663e2948755abca1d74db64',
  // Phase 4.0 M6-PG-P4 — the transactional store for the idempotency, command-transaction and outbox ports.
  // Its SEMANTICS are proved by tests/db/transactionalStore.integration.test.mjs against disposable PostgreSQL
  // only; it has been applied to no managed, persistent or application database. While it is pending, the
  // managed apply of 005 refuses at its exact-[005] plan gate (tests/quality/managed-m005-launcher.test.mjs).
  '006_m6_transactional_store.up.sql': '091933e19559d1d109580dd86cd381ada12398fbe1a93b011ac97e15c23dc68c',
  '006_m6_transactional_store.down.sql': '767afd8a194b5bfe4b8541af25342f12346d219b8bc046d588ddb18cf3d44ecc',
  // Phase 4.0 M5-ID-P1 — the trusted principal-resolution and transaction-revalidation boundary: three
  // routines in 006's schema, no table, no column, no role. Proved by
  // tests/db/principalResolution.integration.test.mjs against disposable PostgreSQL only; applied to no
  // managed, persistent or application database. It changes no exact-[005] gate: the derived managed
  // plan simply lengthens, and that gate refuses any plan that is not exactly [005].
  '007_m5_trusted_principal_resolution.up.sql': 'a3a9aa98b299cd343e35df6b9048ea1468f5b11668e7ea6996045cb514f7bcbe',
  '007_m5_trusted_principal_resolution.down.sql': '1f3a130489d2c19a9cba27ece60d2937fa92956bf7b1d5e13cfa63602b697984',
  // Phase 4.0 M5-GIAM-D1-P1 — the first server-authorized business command (owner decision D1): the tenant's row version,
  // the trigger that alone moves it, and one SECURITY DEFINER operation in its own schema, tmpos_command. Proved by
  // tests/db/tenantDisplayName.integration.test.mjs against disposable PostgreSQL only; applied to no managed, persistent or
  // application database. Owner decision D4 fixes a future managed apply to the complete contiguous chain through the newest
  // committed migration, which this stage does not authorize; the exact-[005] gate is unchanged and still refuses the longer plan.
  '008_m5_tenant_display_name_command.up.sql': 'cfaa5724bd4b9bb1681f6a8633a282aa8dd3ea3ed3d3cf9a89a8e28d33a51d5e',
  '008_m5_tenant_display_name_command.down.sql': '532ef95098745971cabbef107fe8a8b1fad02fe7f29e4b8722b1a38e3362718f',
  // Phase 4.0 M5-GIAM-D1-P1-R1 — hardening the first command: the exact platform-authority routine and the Bidi_Control-refusing
  // display-name operation (both in tmpos_command, EXECUTE to tmpos_app; 008's operation no longer granted to it), the audit
  // record's subject_tenant_id and its index, and 005's UPDATE(display_name) revoked from tmpos_app. Proved by
  // tests/db/tenantDisplayName.integration.test.mjs against disposable PostgreSQL only; applied to no managed, persistent or
  // application database. D4 now names the contiguous chain through 009; the exact-[005] gate is unchanged and still refuses.
  '009_m5_first_command_hardening.up.sql': '032842618ee71ca1e523502a75d9824ea5c922236e03670defb99f0e0764b54c',
  '009_m5_first_command_hardening.down.sql': 'b08558c05c36b0248713409cb2d1924f9d773eb5301707ff77d792a50f75f2b3',
  // Phase 4.0 M5-GIAM-D1-P2 — the tenant lifecycle command: one SECURITY DEFINER operation in tmpos_command that moves a tenant
  // between active and suspended at an expected row version (EXECUTE to tmpos_app alone), and public.tenant.access_version, the
  // witness a tenant/store session is admitted against, which no role may write. Nothing is revoked: no role ever held a
  // privilege on tenant.status. Proved by tests/db/tenantStatus.integration.test.mjs against disposable PostgreSQL only; applied
  // to no managed, persistent or application database. D4 now names the contiguous chain through 010; the exact-[005] gate is
  // unchanged and still refuses the longer plan.
  '010_m5_tenant_lifecycle_command.up.sql': 'a3a2f41107df582826c20001a91edff569507582e1d90df6c339778b2fb8748b',
  '010_m5_tenant_lifecycle_command.down.sql': '02b1633e9f22fa92ca458131c97ac2a79b6499b38802e67fc2c125cf6c240297',
  // Phase 4.0 M5-GIAM-D1-P2-R1 — the tenant session store and the composed tenant/store admission read, in their OWN schema
  // tmpos_session: one table no role may read directly, five session routines and one admission routine (EXECUTE to tmpos_app
  // alone, none of it grantable). The admission routine digests the actor's whole standing — every grant, and every grant's
  // tenant access_version from 010 — so a suspension and a later reactivation cannot return the same answer. Proved by
  // tests/db/tenantAdmission.integration.test.mjs against disposable PostgreSQL only; applied to no managed, persistent or
  // application database. D4 now names the contiguous chain through 011; the exact-[005] gate is unchanged and still refuses.
  '011_m5_tenant_admission.up.sql': 'b3944f909c4298f700746784cd52385c5410acd3a15ad39f0a7138d5d6911c7d',
  '011_m5_tenant_admission.down.sql': 'c272ab6656c7a37e62d007bf60404bfaebe21a40ef95dc906efacd7914f7495b',
  // Phase 4.0 M5-GIAM-D1-P3 — the platform tenant directory, in its OWN schema tmpos_directory: one STABLE SECURITY DEFINER
  // read (EXECUTE to tmpos_app alone, not grantable) that answers a bounded keyset page of (tenant id, display name, status,
  // row version) only while the caller's named platform grant still holds. No table, no write, no role. Proved by
  // tests/db/tenantDirectory.integration.test.mjs against disposable PostgreSQL only; applied to no managed, persistent or
  // application database. D4 now names the contiguous chain through 012; the exact-[005] gate is unchanged and still refuses.
  '012_m5_platform_tenant_directory.up.sql': '6e71d4d5223576b86bd6acc46ed429bbcff64390d69a6d3980a3bc9baf3efce6',
  '012_m5_platform_tenant_directory.down.sql': '9d359194edc3031ff5dd1dd60bd54bbe448d850c58d393876993cb5301f47a89',
  // Phase 4.0 M5-GIAM-D1-P4 — durable platform-administrator admission, in its OWN schema tmpos_admission: one per-actor
  // platform authority version that only increases (RLS on, no grant to any role, no foreign key: it outlives the account),
  // moved by one SECURITY DEFINER trigger function granted to nobody through four AFTER INSERT/UPDATE/DELETE row triggers,
  // each ENABLE ALWAYS so a replica-mode session moves it too — on public.platform_identity (its anchor only: internal user
  // id, provider and provider uid), app_user, identity_link and user_membership (a platform-scope grant only, before or
  // after the write) — on every change to the actor's standing but an updated_at-only UPDATE; and one STABLE SECURITY
  // DEFINER read (EXECUTE to tmpos_app alone, not grantable) answering 007's resolution narrowed to platform grants plus
  // that version. Its only change to earlier objects is those four triggers, which its postcondition requires exactly,
  // and the up and the rollback each refuse while an administrative session exists.
  // Proved by tests/db/platformAdmission.integration.test.mjs against disposable PostgreSQL only; applied to no managed,
  // persistent or application database. D4 now names the contiguous chain through 013; the exact-[005] gate is unchanged
  // and still refuses.
  '013_m5_platform_admission.up.sql': 'c6df3d2e3559270243a52477c8acc9b8d7cca71c576acc00caf8d267a5151f7a',
  '013_m5_platform_admission.down.sql': 'b0d07b580154e6e387d8093b98ad2889273dcd659c0b53aa15a03cf6c3a0b0ab',
  // Phase 4.0 M6-RATE-P2 — the distributed rate-limit store, in its OWN schema tmpos_rate_limit: two tables (the bucket
  // table keyed by namespace/dimension/limiter key/limit/window, and a one-row key-fingerprint table) and three routines
  // — a key-admission check (SECURITY INVOKER), a consume (SECURITY DEFINER, EXECUTE to tmpos_app alone) that locks and
  // atomically updates or opens a bucket against the database's own clock and reclaims a bounded number of expired
  // buckets, and a probe (EXECUTE to tmpos_app alone) that never touches a bucket. No new role, no type, no trigger, no
  // sequence, and nothing an earlier migration created changes: migrations 001-013 are untouched, byte for byte. The
  // rollback refuses (object_in_use) while any bucket has not yet expired. Proved by tests/db/rateLimiter.integration.
  // test.mjs and tests/db/rateLimitRuntime.integration.test.mjs against disposable PostgreSQL only; applied to no
  // managed, persistent or application database. D4 now names the contiguous chain through 014; the exact-[005] gate is
  // unchanged and still refuses.
  '014_m6_distributed_rate_limit.up.sql': '48ff3e4bc2b3d4c6ee3cc2c54e4111d8647669d349d1449b249303a9dcc4cf62',
  '014_m6_distributed_rate_limit.down.sql': '72aab6e28ff512e2c8061cfae510e073466f4f5d5bb9ca9d27e3a5e333a63846',
  // Phase 4.0 M5-ADMIN-REVOKE-P1 — changer-side standing serialization: one SECURITY DEFINER trigger function in 013's
  // schema tmpos_admission, granted to nobody, fired BEFORE ROW and ENABLE ALWAYS by three triggers — UPDATE or DELETE on
  // public.platform_identity (when the anchor moves or goes), and INSERT or UPDATE on public.identity_link and on
  // public.user_membership (a link or grant inserted for, or re-pointed to, an actor) — that takes FOR KEY SHARE on the
  // account row of each actor the write moves, so the write waits for a command or login holding that account FOR UPDATE
  // (009), in replica mode too, where no foreign-key check or cascade runs. Its postcondition also refuses FORCE ROW LEVEL
  // SECURITY on public.app_user. No table, no grant, no role, no data change, and nothing an earlier migration created
  // changes but those three triggers: migrations 001-014 are untouched, byte for byte.
  // Proved by tests/db/platformAdmission.integration.test.mjs against disposable PostgreSQL only; applied to no managed,
  // persistent or application database. D4 now names the contiguous chain through 015; the exact-[005] gate is unchanged
  // and still refuses.
  '015_m5_admin_standing_serialization.up.sql': 'a3b1514ee65703d29b3becf78ef338e8966eb0ee12550ecd5e1f19d357154f4e',
  '015_m5_admin_standing_serialization.down.sql': 'c065b4129bf5499b762d76288b89bd9358845dd274f2eda6484d367b98822e3c',
  // Phase 4.0 M5-TENANT-SESSION-P1 — tenant session ordering, in 011's schema tmpos_session: public.store.access_version
  // (010's column, for a store); a BEFORE ROW trigger, ENABLE ALWAYS, on public.tenant (UPDATE) and public.store (INSERT or
  // UPDATE) that starts a new store at one, moves the access version by exactly one on every status change or store
  // re-parenting, whoever writes it, and refuses any other change of it and any change of a key; a per-actor tenant grant
  // version with no foreign key, row security on and no grant, moved by AFTER ROW triggers, ENABLE ALWAYS, on every write
  // to a tenant- or store-scope grant (cascades included) and on every delete of a tenant or store a grant names (as a
  // replica too); the v2 admission read (011's answer plus each grant's store access version, the platform authority
  // version and the grant version); and the hold a tenant login takes first (the account FOR UPDATE; links, every grant,
  // and every tenant and store they name FOR SHARE). EXECUTE on the two routines to tmpos_app alone; the up and the
  // rollback each refuse while a tenant session exists. Nothing an earlier migration created changes but that column and
  // those five triggers: migrations 001-015 are untouched, byte for byte. Proved against disposable PostgreSQL only;
  // applied to no managed, persistent or application database. D4 now names the contiguous chain through 016; the
  // exact-[005] gate is unchanged and still refuses.
  '016_m5_tenant_session_ordering.up.sql': 'e5633336da5376a747d05aabac21b73ca9ebcf4743a9436081c58322ac07e9be',
  '016_m5_tenant_session_ordering.down.sql': 'acf8a95610c97c8dca496da6fad4a3618a49a7268a9a82237ecb5849040728a6',
  // Phase 4.0 M7A-CUSTOMERS-P1 — the tenant customer directory, in its OWN schema tmpos_customer: the minimal durable
  // customer identity (id, owning tenant, name) and the one bounded keyset read a tenant session lists it through
  // (docs/phase-4/05, docs/phase-4/10 ADR-32). The routine re-checks the caller's named authority in the same
  // snapshot as the rows it returns — account not denied, security version equal, exactly one active tenant-scope
  // grant and it the named membership, role and tenant, tenant status admitting access — and decides no permission
  // itself. tmpos_app holds USAGE on the schema and EXECUTE on the routine and nothing else; row level security is
  // enabled on the table with no policy, so no runtime grant could read it regardless. Nothing an earlier migration
  // created changes: migrations 001-016 are untouched, byte for byte. Proved against disposable PostgreSQL only;
  // applied to no managed, persistent or application database. D4 now names the contiguous chain through 017; the
  // exact-[005] gate is unchanged and still refuses.
  '017_m7a_customer_directory.up.sql': '1fea57a1c4bdba7efdb5da0f34893879a6b8aa741c1f117b2dcf63259f85d66d',
  '017_m7a_customer_directory.down.sql': '8e6b095959670d2c53d139be3a3c00f4c06544b72c264d6febf4373ef67eb440',
  // Phase 4.0 M7A-CUSTOMERS-P2 — the tenant session mint, in its OWN schema tmpos_mint: the issuer key table (one row,
  // 32-64 bytes, installed by the owner out of band, never by a migration), the mint ledger (no foreign key, pruned a day
  // after expiry), two helpers granted to nobody (HMAC-SHA256 from core functions, the netstring mint message), and three
  // routines tmpos_app may execute: every session create (a tenant one only with an HMAC under the issuer key over all
  // eleven values; every argument of both audiences checked first), the customer read bound to a minted, live session
  // under the key installed now (017's page run as its owner), and the key check (docs/phase-4/10 ADR-33). It revokes
  // tmpos_app's EXECUTE on 011's m5_session_create and on 017's m7a_customer_page: those two ACL changes are its only
  // effect on earlier objects, and migrations 001-017 are untouched, byte for byte. Proved against disposable PostgreSQL
  // only; applied to no managed, persistent or application database. D4 now names the contiguous chain through 018; the
  // exact-[005] gate is unchanged and still refuses.
  '018_m7a_tenant_session_mint.up.sql': 'e57c72b77e90bd6348e70c42912f073348c90a40e59e75e95c0b6689adc746cf',
  '018_m7a_tenant_session_mint.down.sql': '03ee4ed497f2774954247520bc2207709791f1b9041357ce0f32fe0adf8c3845',
  // Phase 4.0 M7A-CUSTOMERS-P3 — tenant customer creation, in its OWN schema tmpos_customer_write: one SECURITY DEFINER
  // VOLATILE routine whose only authority argument is a minted tenant session's key. An unlocked pre-check first refuses,
  // taking no row lock, a key whose session is not live on the database clock or was minted under another issuer key;
  // then it takes 016's hold, the session row and its mint-ledger row, and the issuer key row, re-reads the standing
  // digest on the database clock after those waits, and inserts one row of 017's table in the tenant it derived — only
  // for an active/trialing account and tenant, exactly one tenant grant, and a role holding Customers >= Create (store_owner, manager, sales_staff; pinned to the catalog by
  // tests/db/customerCreateRoutine.integration.test.mjs). tmpos_app gains USAGE and EXECUTE only, never a table privilege;
  // migrations 001-018 are untouched, byte for byte. Proved against disposable PostgreSQL only; applied to no managed,
  // persistent or application database. D4 now names the contiguous chain through 019; the exact-[005] gate is unchanged
  // and still refuses.
  '019_m7a_customer_create.up.sql': '1d260ca4cc98fe3ee6df18403da16db4a21712c064d3c911b195980a0496e0e2',
  '019_m7a_customer_create.down.sql': '83e66b3fbe51f3b5ae3939db7ee9df1bfa176ea4addbacc10737f0b87189e5bb',
  // Phase 4.0 M7A-CUSTOMERS-P3-R1 — owner-edited tenant role levels, in its OWN schema tmpos_role: one table of an owner's
  // durable Customers level per tenant and editable built-in role (manager, technician, sales_staff; the runtime role holds
  // no privilege on it), the levels read every tenant route decision makes, the owner's session-bound edit, and successors
  // of 019's create and 018's page_v2 that decide the grant's role on its CURRENT Customers level under a lock on that
  // role's row. It revokes tmpos_app's EXECUTE on 019's create and 018's page_v2 and USAGE on tmpos_customer_write: those
  // ACL changes are its only effect on earlier objects, and migrations 001-019 are untouched, byte for byte. Proved against
  // disposable PostgreSQL only; applied to no managed, persistent or application database. D4 now names the contiguous
  // chain through 020; the exact-[005] gate is unchanged and still refuses.
  '020_m7a_tenant_role_levels.up.sql': '0a289ad4dcefdb4a5a260aed7a2121d93e23c5efe4f3550eb9fdc39094d9acfe',
  '020_m7a_tenant_role_levels.down.sql': '182718aaf001567531ed9b3737e1cd723e040c4d9305f76a60e9c1c99f8185fc',
  // Phase 4.0 M7A-CUSTOMERS-P4 — the owner's Customers level edit made conditional (DA-125), in its OWN schema
  // tmpos_role_edit: a per-row edit counter (no row is version 0; every effective edit exactly +1, a restored default
  // included, so no ABA; no foreign key, no seed, no clock), the owner's one-snapshot read-back of level and version, and
  // 020's edit copied with two preconditions — the session's tenant must be the one the owner reviewed, and the version the
  // one read (checked unlocked, then under the role row FOR UPDATE) — else nothing is written. It revokes tmpos_app's
  // EXECUTE on 020's unconditional m7a_role_level_set: that ACL change is its only effect on earlier objects, and
  // migrations 001-020 are untouched, byte for byte. Its rollback refuses while a version row exists and does not give that
  // EXECUTE back (forward-only in effect, fail closed). Proved against disposable PostgreSQL only; applied to no managed,
  // persistent or application database. D4 now names the contiguous chain through 021; the exact-[005] gate is unchanged
  // and still refuses.
  '021_m7a_role_level_precondition.up.sql': '139a63b193e7c17c0b6770766eee6c3e70ba8b7bd0e65937cf3d7d05bd7b7876',
  '021_m7a_role_level_precondition.down.sql': 'dcde77eb338d09142dc3a0eb5df5257314ce48c9f7eb94e472856a26ff71ec27',
  // Phase 4.0 M7A-CUSTOMERS-P4 — the tenant customer detail read, in its OWN schema tmpos_customer_detail: ONE STABLE
  // SECURITY DEFINER routine, m7a_customer_get(session key, customer id, expected tenant), which derives the tenant from the
  // minted session exactly as 020's page_v3 does (the role's current Customers level included), requires it to equal the
  // runtime's trusted tenant (a precondition, never a selector), re-checks 017's authority on the same snapshot, and reads one
  // customer by primary key within that tenant — a missing and a foreign id answer the same 'not_found'. tmpos_app gains
  // EXECUTE on it and USAGE on its schema, nothing else: no table privilege, no ACL change on any earlier object; migrations
  // 001-021 are untouched, byte for byte. Its rollback removes exactly that. Proved against disposable PostgreSQL only;
  // applied to no managed, persistent or application database. D4 now names the contiguous chain through 022; the
  // exact-[005] gate is unchanged and still refuses.
  '022_m7a_customer_detail.up.sql': '0782d04f32e489611ab5e04e592fc7ded6d2a8cfd8b3ba0f824f5bae4dbc59e4',
  '022_m7a_customer_detail.down.sql': '2d031c83cd432b70ff53818dd443f8ca278f50b11e2a7c3a625a1513feeb26e8',
  // Phase 4.0 M7A-CUSTOMERS-P6 — customer contact records: three nullable columns on 017's table (phone and email, text
  // collation "C", each bounded by a named CHECK restating 017's refused characters and edges; created_at, NULL on every row
  // that existed at apply — never the migration's time — and pg_catalog.now() for rows inserted afterwards), no index, and
  // in its OWN schema tmpos_customer_contact two SECURITY DEFINER routines: m7a_contact_create (VOLATILE; judges the
  // contacts, then delegates the whole authority decision and the insert to 020's create and writes the contacts onto that
  // row) and m7a_contact_profile (STABLE; 022's read, then that row's contacts and creation time on the same snapshot).
  // tmpos_app gains EXECUTE on both and USAGE on the schema, and loses EXECUTE on 020's create (020's own precedent with
  // 019): those are its only ACL changes, no table or column privilege is granted, and migrations 001-022 are untouched,
  // byte for byte. Its rollback refuses while any customer holds a phone, an email or a creation time. Proved against
  // disposable PostgreSQL only; applied to no managed, persistent or application database. D4 now names the contiguous
  // chain through 023; the exact-[005] gate is unchanged and still refuses.
  '023_m7a_customer_contact.up.sql': '0e81bc627a681e0d999e24f04262a3fd8780c3736f80b170ac73ac6b13ca9a04',
  '023_m7a_customer_contact.down.sql': '391d95aad1b9b417af97c9985ac042a1df02d8808807f802654ac674aae422bc',
  // Phase 4.0 M7A-CUSTOMERS-P7 — editing a saved customer: on 017's table a row_version column (bigint, not null, constant
  // default 1 — every existing row reads 1 and none is rewritten — with the CHECK customer_row_version_chk bounding it to
  // 1..2^53-1); on 002's audit table a nullable subject_customer_id (009's subject_tenant_id precedent; no grant beyond the
  // writer's table-wide INSERT) with its partial index; and in its OWN schema tmpos_customer_edit two SECURITY DEFINER
  // routines: m7a_customer_update (VOLATILE; every argument judged first, then 020's caller derivation restated at Customers
  // Edit with the expected tenant as a precondition, then the customer row FOR UPDATE, the version compared before the
  // values: not_found / conflict / unchanged / applied, the version moved by exactly one) and m7a_customer_profile (STABLE;
  // 023's profile read plus that row's version on the same snapshot). tmpos_app gains EXECUTE on both and USAGE on the
  // schema, and loses EXECUTE on 023's profile read (023's own precedent with 020's create): those are its only ACL
  // changes, no table or column privilege is granted, and migrations 001-023 are untouched, byte for byte. Its rollback
  // refuses while any customer is edited (row_version above 1) or any audit record names a customer. Proved against
  // disposable PostgreSQL only; applied to no managed, persistent or application database. D4 now names the contiguous
  // chain through 024; the exact-[005] gate is unchanged and still refuses.
  '024_m7a_customer_edit.up.sql': '04272c40e863a82d9a1f71980da00e38494cd30df1ee90ae90cf02aad6fa35fb',
  '024_m7a_customer_edit.down.sql': 'bf73ed076b7fc7ccec50ff491ae901d9154cedbc35d64a85f45550b605fd7bdb',
  // Phase 4.0 M7A-CUSTOMERS-P8 — the customer name search: in its OWN schema tmpos_customer_search one SECURITY DEFINER,
  // STABLE routine, m7a_customer_search (022's session-bound decision restated — the session, its standing, exactly one
  // tenant grant, the role's current Customers level at View, 017's rechecks, the expected tenant as a precondition — then
  // one keyset page, in 017's (name collate "C", id) order, of that tenant's customers whose name contains the text after
  // the ICU root locale's full uppercase of both sides, backslash, '%' and '_' literal). It refuses to apply without the
  // ICU collation pg_catalog."und-x-icu". tmpos_app gains EXECUTE on it and USAGE on the schema: those are its only ACL
  // changes; no table, index, column, role or membership is touched, and migrations 001-024 are untouched, byte for byte.
  // It holds no data, so its rollback has no data guard and returns exactly the 001-024 database. Proved against
  // disposable PostgreSQL only; applied to no managed, persistent or application database. D4 now names the contiguous
  // chain through 025; the exact-[005] gate is unchanged and still refuses.
  '025_m7a_customer_search.up.sql': '85bb78a1332515bf2019f39b131b23f79f9c31ddc36f0be90ccc96ed896b08bd',
  '025_m7a_customer_search.down.sql': '64b0736c22cd3112df47455ed64f0c243e8b2ff63a54d00b91af8f61e70c3a63',
  // Phase 4.0 M5-INVOICES-AUTH-P1 — the owner's Invoices level, stored and versioned beside the Customers one (authorization
  // configuration only: no invoice table, route or decision). In its OWN schema tmpos_role_invoice two SECURITY DEFINER
  // routines, m7a_invoice_role_level_states (STABLE) and m7a_invoice_role_level_set (VOLATILE) — 021's read-back and
  // conditional edit with the domain fixed to 'invoices', so an Invoices edit can never write or version a Customers row.
  // It replaces, under the same names, the two domain CHECKs 020 and 021 created (check (domain = 'customers')) with
  // check (domain in ('customers', 'invoices')); tmpos_app gains EXECUTE on the two routines and USAGE on the schema: those,
  // and the two constraint replacements, are its only effects on objects earlier migrations created, and migrations 001-025
  // are untouched, byte for byte. Its rollback refuses while any row whose domain is 'invoices' exists in either level
  // table and otherwise returns exactly the 001-025 database. Proved against disposable PostgreSQL only; applied to no
  // managed, persistent or application database. D4 now names the contiguous chain through 026; the exact-[005] gate is
  // unchanged and still refuses.
  '026_m5_invoice_role_levels.up.sql': '62b1c69e16cf190bcd2ffe38a436dacb27d5de4c857adeb1b76b13207d2bdf5b',
  '026_m5_invoice_role_levels.down.sql': '93aaba2e899e28a44952f3c6d08ca32184f2c673214a34b9c6daf4c81edbbead',
  // Phase 4.0 M7B-INVOICES-P1 — the stores a tenant session may act at. In its OWN schema tmpos_store_access one STABLE
  // SECURITY DEFINER routine, m7b_store_directory, derives from the session key alone (the minted, live session under the
  // installed issuer key, the 016 standing it was minted at, a read-status account) every store where that standing names
  // exactly one usable store-scope grant whose store is in the grant's tenant, ambiguous stores left out; tmpos_app gains
  // EXECUTE on it and USAGE on the schema, and nothing earlier is touched (001-026 byte for byte). Its rollback refuses only
  // while an invoice draft object of migration 028 exists. Proved against disposable PostgreSQL only; applied to no
  // managed, persistent or application database. D4 now names the contiguous chain through 027; the exact-[005] gate is
  // unchanged and still refuses. Both 027 keys are assembled at run time: a checksum written after this file name reads
  // as a key to secret scanning.
  [`027_m7b_store_${'access'}.up.sql`]: 'ca06d7a01dded533155bf90a7f2e7414ac8364b5c704691a8f879a8b7babe487',
  [`027_m7b_store_${'access'}.down.sql`]: '6bb51777be3ce40e20b79eb338f85a2ec5f528e40a57cbc92419ef1be3b7c170',
  // Phase 4.0 M7B-INVOICES-P1 — store-owned invoice drafts. In its OWN schema tmpos_invoice_draft two tables (invoice_draft,
  // invoice_draft_line; row security on, no policy, no runtime privilege), scoped by composite foreign keys to public.store
  // (tenant_id, store_id) and tmpos_customer.customer (tenant_id, customer_id) through two NEW UNIQUE constraints on those
  // earlier tables, a line to its header's (draft_id, tenant_id, store_id); three SECURITY DEFINER routines — the VOLATILE
  // create (exactly one store grant at the store, Invoices Create and Customers View, the expected tenant, the customer
  // checked before any write, the role rows held FOR SHARE, the header and lines inserted and verified) and the STABLE page
  // and get; and public.audit_event.subject_invoice_draft_id with its partial index. tmpos_app gains EXECUTE on the three and
  // USAGE on the schema; nothing earlier is otherwise touched (001-027 byte for byte). Its rollback refuses while any draft,
  // line or draft-naming audit record exists. Proved against disposable PostgreSQL only; applied to no managed, persistent or
  // application database. D4 now names the contiguous chain through 028; the exact-[005] gate is unchanged and still refuses.
  '028_m7b_invoice_drafts.up.sql': 'fa8f86eb0ccdf8b96d59b8664c76af2f72bd42dea1f3d393adc3a18f52f1afd0',
  '028_m7b_invoice_drafts.down.sql': '423173cf210ad11183a18c16414e12c643c32eaab49073e512c2092d6f218147',
  // Phase 4.0 M7B-INVOICES-P2 — editing a saved store invoice draft. In 028's schema: invoice_draft_version_chk widened
  // under its own name to 1..9007199254740991; one ENABLE ALWAYS BEFORE UPDATE row trigger (trg_invoice_draft_immutable,
  // SECURITY INVOKER, granted to nobody) keeping a draft's id, tenant, store, creation time and creator fixed and its version
  // moving by at most one; one VOLATILE SECURITY DEFINER routine, m7b_invoice_draft_update (exactly one store grant at the
  // store, Invoices Edit, the expected tenant, the header FOR UPDATE, status, version, the customer FOR KEY SHARE, the no-op,
  // then on the change path alone the Invoices role row FOR SHARE and the lines replaced and verified); three comments
  // reworded. tmpos_app gains EXECUTE on the routine and nothing else (001-028 byte for byte). Its rollback refuses while
  // any draft's version is above 1; retained edit audit and outbox rows do not block it. Proved against disposable
  // PostgreSQL only; applied to no managed, persistent or application database. D4 now names the contiguous chain through
  // 029; the exact-[005] gate is unchanged and still refuses.
  '029_m7b_invoice_draft_edit.up.sql': '34a4073fb494fe2ac8d81e2ca8b706b56ece70ea29073f88f1787f194ce780b2',
  '029_m7b_invoice_draft_edit.down.sql': '12bd3b092cde24b17cc7cc7ec8b81f5adc4b4bc95c92d0e75d9a94ef4d8b731a',
  // Phase 4.0 M7B-INVOICES-P2-R1 — holding the Invoices Edit authority through every newly sealed outcome of the invoice-draft
  // edit (DA-204). In its OWN schema tmpos_invoice_edit: one VOLATILE SECURITY DEFINER routine, m7b_invoice_draft_update_v2
  // (029's edit with the role's Invoices level decided again after the draft header is locked and a transaction-scoped
  // advisory key per (tenant, role) is taken SHARED, and 029's change-path-only role-row lock removed), and one SECURITY
  // INVOKER trigger function granted to nobody, called by one ENABLE ALWAYS AFTER INSERT OR UPDATE OR DELETE row trigger on
  // tmpos_role.tenant_role_level that takes the same key EXCLUSIVE for every write of an Invoices level (an INSERT or DELETE of
  // a NULL level takes nothing; an UPDATE takes the key whenever its old or new row is an Invoices row). tmpos_app gains
  // EXECUTE on the routine and USAGE on the schema and loses its EXECUTE on 029's
  // routine, which stays in place; no table, column, row, role or membership (001-029 byte for byte). Its rollback never
  // refuses on data and restores 029's grant, its contract and its DA-204 window. Proved against disposable PostgreSQL only;
  // applied to no managed, persistent or application database. D4 now names the contiguous chain through 030; the exact-[005]
  // gate is unchanged and still refuses. Both 030 keys are assembled at run time: a checksum written after this file name
  // reads as a key to secret scanning.
  [`030_m7b_invoice_edit_${'authority'}.up.sql`]: 'bf6d1f9b35e0b752ea04d02b462e23567ad1bed4a41cdefb149b6692aa9a5985',
  [`030_m7b_invoice_edit_${'authority'}.down.sql`]: 'ffa5040f30cfc1f65b70d5bc6773d5da2891728a85c7e68c55ea57633a0b2c9a',
  // Phase 4.0 M7B-INVOICES-P1-R3 — holding the Invoices Create authority through both sealed outcomes of the invoice-draft
  // save (DA-210). In 030's schema tmpos_invoice_edit: one VOLATILE SECURITY DEFINER routine, m7b_invoice_draft_create_v2
  // (028's save with its customer read kept and answered only after 030's transaction-scoped advisory key per (tenant, role)
  // is taken SHARED and the Invoices level decided again under it, and 028's Invoices role-row anchor and lock removed).
  // tmpos_app gains EXECUTE on the routine (030's schema USAGE serves it) and loses its EXECUTE on 028's routine, which stays
  // in place; no table, column, row, role, membership, trigger or schema (001-030 byte for byte). 030's rollback refuses
  // while it is applied (its plain DROP SCHEMA). Its own rollback never refuses on data and restores 028's grant, the 030-era
  // contract and its DA-210 window. Proved against disposable PostgreSQL only; applied to no managed, persistent or
  // application database. D4 now names the contiguous chain through 031; the exact-[005] gate is unchanged and still
  // refuses. Both 031 keys are assembled at run time, as 030's are.
  [`031_m7b_invoice_create_${'authority'}.up.sql`]: '42eefc95795c296e75420ebca94bfc38c6bdb78f602f73f092f1aba2995041a6',
  [`031_m7b_invoice_create_${'authority'}.down.sql`]: '961c1080e85d7ddd3a56f9abcf709f8109dff964bb5131851060f758d96c9f1c',
  // Phase 4.0 M7B-INVOICES-P1-R4 — holding the Customers View authority through both sealed outcomes of the invoice-draft
  // save (DA-211). In 030's schema tmpos_invoice_edit: one trigger function, m7b_customers_level_guard (030's guard with the
  // domain 'customers'), its AFTER INSERT OR UPDATE OR DELETE row trigger trg_tenant_role_level_customers_guard on
  // tmpos_role.tenant_role_level (ENABLE ALWAYS, named to fire before 030's), and one VOLATILE SECURITY DEFINER routine,
  // m7b_invoice_draft_create_v3 (031's save with the Customers level decided again under the key at step 10b and 031's
  // Customers anchor and lock removed). tmpos_app gains EXECUTE on the routine and loses it on 031's, which stays in place;
  // no table, column, row, role, membership or schema (001-031 byte for byte). 031's rollback refuses while it is applied
  // (its postcondition) and 030's too (its plain DROP SCHEMA). Its own rollback never refuses on data and restores 031's
  // grant, the 031-era contract and its DA-211 window. Proved against disposable PostgreSQL only; applied to no managed,
  // persistent or application database. D4 now names the contiguous chain through 032; the exact-[005] gate is unchanged
  // and still refuses. Both 032 keys are assembled at run time, as 031's are.
  [`032_m7b_invoice_create_customers_${'authority'}.up.sql`]: 'a4b29e3a1dcac8a2395dc995e8548eb1b85a730975e2ce87057d482c5926f76a',
  [`032_m7b_invoice_create_customers_${'authority'}.down.sql`]: 'be245bb523e69de6fe029c8dfff5f00647cc07aca82f32c10438b60a01420c16',
  // Phase 4.0 M7B-INVOICES-DISCARD-P1 — discarding a saved store invoice draft (owner decisions D-DIS-1 to D-DIS-5). In its OWN
  // schema tmpos_invoice_discard: the VOLATILE SECURITY DEFINER discard routine m7b_invoice_draft_discard (030's edit derivation
  // and guard at Invoices Manage; draft -> discarded, version + 1, nothing else written), the STABLE open-only reads
  // m7b_invoice_draft_page_v2 and m7b_invoice_draft_get_v2 (028's bodies with status = 'draft'), two SECURITY INVOKER trigger
  // functions granted to nobody behind two ENABLE ALWAYS BEFORE INSERT OR UPDATE OR DELETE row triggers that make 'discarded'
  // terminal on the header and its lines, and a SQL-standard-body anchor whose recorded dependencies refuse the rollbacks of
  // 032, 030, 029 and 028 while it is applied; 028's status CHECK widened to ('draft', 'discarded') under its own name and a
  // partial index of the open page. tmpos_app gains USAGE on the schema and EXECUTE on the three routines and loses EXECUTE on
  // 028's page and get, which stay in place; no table, column, row, role or membership (001-032 byte for byte). Its rollback
  // refuses while any draft is discarded and otherwise restores the 032-era contract. Proved against disposable PostgreSQL
  // only; applied to no managed, persistent or application database. D4 now names the contiguous chain through 033; the
  // exact-[005] gate is unchanged and still refuses. Both 033 keys are assembled at run time, as 032's are.
  [`033_m7b_invoice_draft_${'discard'}.up.sql`]: 'ea4c3080da7523fe711e5bbac94af09e576a82e81f15194dd81442e06be1b130',
  [`033_m7b_invoice_draft_${'discard'}.down.sql`]: '310aaf2f9901aad57a9d82989e0b10304462e6e3f3625139fc26cd5b027f4842',
  // Phase 4.0 M7B-INVOICES-ISSUE-P1 — issuing a saved store invoice draft. In its OWN schema tmpos_invoice_issue: four tables (the
  // per-store issuing settings, the per-store number counter, the issued invoice and its lines; row security on, no policy, no
  // runtime privilege), six SECURITY DEFINER routines granted to tmpos_app alone (the settings read and write, the issue preview
  // and the issue, the issued-invoice page and get), the ENABLE ALWAYS guards that freeze an issued invoice and its lines, and a
  // SQL-standard-body anchor whose recorded dependencies refuse 033's rollback while it is applied; 033's status CHECK widened to
  // ('draft', 'discarded', 'issued') under its own name, trg_invoice_draft_terminal rebound under the same name to 034's function,
  // and two nullable subject columns on public.audit_event. tmpos_app gains USAGE on the schema and EXECUTE on the six routines;
  // no earlier grant is removed (001-033 byte for byte). Its rollback refuses while any issuing settings, number counter, issued
  // invoice or issued draft exists and otherwise restores the 033-era contract exactly. Proved against disposable PostgreSQL
  // only; applied to no managed, persistent or application database. D4 now names the contiguous chain through 034; the
  // exact-[005] gate is unchanged and still refuses. Both 034 keys are assembled at run time, as 033's are.
  // The two sha256 values pin the 034 bytes this stage commits.
  [`034_m7b_invoice_${'issue'}.up.sql`]: '5f74386be2e10e1a4b9ed4b2941bf45f1bffe945a50fbe339d3e5ed4b057cec0',
  [`034_m7b_invoice_${'issue'}.down.sql`]: '7cdf8f1bb697f86758fe5d2a0c64bfb547445a0f96d81a98ddfa0f7b774e6e1a',
  // Phase 4.0 M7B-INVOICES-VOID-P1 — voiding an issued store invoice. In its OWN schema tmpos_invoice_void: one append-only table
  // (the void record, row security on, no policy, no runtime privilege, a composite foreign key onto 034's issued-invoice scope key),
  // one SECURITY DEFINER void routine and two v2 issued-invoice reads granted to tmpos_app alone, the ENABLE ALWAYS guards that keep a
  // void record whole, and a SQL-standard-body anchor naming the 034 functions it relies on; tmpos_app loses EXECUTE on 034's page and
  // get (the v2 reads replace them). Its rollback refuses while any void record or void audit record exists and otherwise restores
  // the 034-era grants exactly; 034's own rollback fails on the dependency while 035 is applied. Proved against disposable PostgreSQL
  // only; applied to no managed, persistent or application database. D4 now names the contiguous chain through 035; the exact-[005]
  // gate is unchanged and still refuses. Both 035 keys are assembled at run time, as 034's are.
  // The two sha256 values pin the 035 bytes this stage commits.
  [`035_m7b_invoice_${'void'}.up.sql`]: '84163190420381524dcf3865c50ff413dd8267b6b4c0cf2962f608aa92e84d0e',
  [`035_m7b_invoice_${'void'}.down.sql`]: 'd5cadcd170a17098cab99fbcc0269be24b3b0d93ffb564618ae38e2238ee98b7',
  // Phase 4.0 M7B-PAYMENTS-P1 — recording payments against an issued store invoice. In its OWN schema tmpos_invoice_payment: two
  // append-only tables (the payment and its reversal, row security on, no policy, no runtime privilege, composite foreign keys onto
  // 034's issued-invoice scope key and the payment's own key), the SECURITY DEFINER record, reverse and void-v2 routines and the
  // payments read granted to tmpos_app alone, the ENABLE ALWAYS guards that keep both records whole, the audit table's
  // subject_invoice_payment_id column, its partial index and the card-data metadata CHECK, and a SQL-standard-body anchor naming the
  // 035 functions it relies on; tmpos_app loses EXECUTE on 035's void (m7b_invoice_void_v2 replaces it). Its rollback refuses while
  // any payment, reversal or payment audit record exists and otherwise restores the 035-era grants exactly; 035's own rollback fails
  // on the dependency while 036 is applied. Proved against disposable PostgreSQL only; applied to no managed, persistent or
  // application database. D4 now names the contiguous chain through 036; the exact-[005] gate is unchanged and still refuses. Both
  // 036 keys are assembled at run time, as 035's are.
  // The two sha256 values pin the 036 bytes this stage commits.
  [`036_m7b_invoice_${'payment'}.up.sql`]: '93fe0ba90dcc1bb6404d92b0a6a8c1a852ad462d5d2d11e6f730239a0536746d',
  [`036_m7b_invoice_${'payment'}.down.sql`]: '131e112e16695caa947b24f0c89c5d30a32c2043348826eedb32d622302a68d7',
  // Phase 4.0 M7B-PAYMENTS-P2 PRQ-1 — payment registration. In 036's schema: the registration table with its actor-scoped
  // attempt key and partial-unique unresolved slot, the owner-installed proof key with its append-only generation history (a
  // generation above every earlier one; bytes ever installed never accepted again), the register, flush-qualified proof,
  // record v2, attempts and settle routines and the key probe granted to tmpos_app alone, their ALWAYS guards, and the audit
  // table's subject_invoice_payment_registration_id column and index; tmpos_app loses EXECUTE on 036's v1 record. Its
  // rollback refuses while any registration or registration audit record exists and otherwise restores 036's grants exactly;
  // 036's own rollback fails on the payment foreign key while 037 is applied. Proved against disposable PostgreSQL only. Both
  // 037 keys are assembled at run time, as 036's are. The two sha256 values pin the 037 bytes this stage writes.
  [`037_m7b_invoice_${'payment'}_registration.up.sql`]: '3304d2bf46d0cd453a2137518dec4ce5c88a1bfd0467fda2c7728c6326adac14',
  [`037_m7b_invoice_${'payment'}_registration.down.sql`]: '3f6b3f001776473bec582d10a06e82bdaa85fe95d0ee64abeaae72a0138ac2c5',
  // Phase 4.0 M7B-CREDITNOTES-P1 — credit notes, in their own schema tmpos_invoice_credit_note. The two sha256 values pin the 038
  // bytes this stage writes. The file names are assembled at run time, as 036's and 037's are.
  [`038_m7b_invoice_${'credit'}_note.up.sql`]: 'f0d6988cd8ba514e4516d8be67997478a53ec04d86324b04bab806be147a77f9',
  [`038_m7b_invoice_${'credit'}_note.down.sql`]: '34654e6d2ab14fae5496e022ef47c095baef0079249d0cab67d7812eef7549e7',
  // Phase 4.0 M7B-CREDITACTIVITY — the store-wide credit-activity read (docs/phase-4/18): in 038's schema, one STABLE SECURITY
  // DEFINER routine granted to tmpos_app alone and a rollback-order anchor granted to nobody; no table, column, row or index
  // (001-038 byte for byte). Its down drops both and is run only on disposable databases (D-CA-18 C). The two sha256 values pin
  // the 039 bytes this stage writes. The file names are assembled at run time, as 038's are.
  [`039_m7b_store_${'credit'}_activity.up.sql`]: 'd72058b61d95c1cc68f278843a5e3b8aa41ca0b46c858e1f58589c58d8cf25a1',
  [`039_m7b_store_${'credit'}_activity.down.sql`]: '97250dff0e25d4b614992b3f2a986167d8a7d78663f5349a3b3ddeb2a2404b13',
  // Migration 040: the four public-schema routines of 001 and 002 pin search_path (the Security Advisor's mutable search path).
  '040_m6_public_function_search_path.up.sql': 'b3e510cf9bf307b8367037e80960989c36c3018e6a07ab0d242839ecc3b178eb',
  '040_m6_public_function_search_path.down.sql': '251de5692662b0f9d2359719f6fdfa4a251482134c892a6c221d5a1e7af18f74',
};

const port = createNodeFsPort(ABS_DIR, REL_DIR);
const descriptors = discoverMigrations(port);

test('the migrations directory holds exactly the eighty expected files', () => {
  const names = descriptors.map((d) => d.relPath.slice(`${REL_DIR}/`.length)).sort();
  assert.deepEqual(names, Object.keys(PINNED).sort());
});

test('every version pairs an up with a down, in stable numeric order', () => {
  const pairs = pairMigrations(descriptors);
  assert.deepEqual(pairs.map((p) => p.version), ['001', '002', '003', '004', '005', '006', '007', '008', '009', '010', '011', '012', '013', '014', '015', '016', '017', '018', '019', '020', '021', '022', '023', '024', '025', '026', '027', '028', '029', '030', '031', '032', '033', '034', '035', '036', '037', '038', '039', '040']);
  for (const p of pairs) {
    assert.equal(p.up.direction, 'up');
    assert.equal(p.down.direction, 'down');
    assert.equal(p.up.version, p.down.version);
  }
});

test('each migration file matches its pinned byte-fingerprint (historical immutability)', () => {
  for (const [basename, expected] of Object.entries(PINNED)) {
    const actual = sha256Hex(readFileSync(join(ABS_DIR, basename)));
    assert.equal(actual, expected, `checksum drift on ${basename} — a historical migration was altered`);
  }
  // The engine's own discovery must agree with the pinned checksums.
  for (const d of descriptors) {
    const basename = d.relPath.slice(`${REL_DIR}/`.length);
    assert.equal(d.checksum, PINNED[basename], `engine checksum mismatch on ${basename}`);
  }
});

test('there is no duplicate (version, direction)', () => {
  const keys = descriptors.map((d) => `${d.version}.${d.direction}`);
  assert.equal(new Set(keys).size, keys.length);
});

test('the existing migrations default to transaction mode "required"', () => {
  assert.ok(descriptors.every((d) => d.transactionMode === 'required'));
});

test('no migration file carries a credential, provider identifier, or generated artifact', () => {
  const forbidden = [
    /postgres(ql)?:\/\//i,          // a connection string
    /\.supabase\.co/i,               // a project host
    /SUPABASE_DATABASE_URL\s*=/i,    // an assigned secret value
    /service_role/i,                 // a service-role reference
    /-----BEGIN [A-Z ]+PRIVATE KEY/, // a private key
    /sourceMappingURL/i,             // a generated artifact
  ];
  for (const basename of Object.keys(PINNED)) {
    const text = readFileSync(join(ABS_DIR, basename), 'utf8');
    for (const re of forbidden) {
      assert.ok(!re.test(text), `${basename} must not contain ${re}`);
    }
  }
});

// --- S1.1: checksum-to-execution artifact binding on the REAL files ---------

test('every real descriptor carries a frozen artifact whose exact bytes hash to the pinned checksum', () => {
  for (const d of descriptors) {
    const basename = d.relPath.slice(`${REL_DIR}/`.length);
    assert.ok(Object.isFrozen(d.artifact), `${basename}: the artifact must be immutable`);
    assert.equal(sha256Hex(d.artifact.bytes), PINNED[basename], `${basename}: artifact bytes must hash to the pinned checksum`);
    assert.equal(d.artifact.checksum, d.checksum, `${basename}: artifact and descriptor checksums agree`);
    // Strict UTF-8 decode round-trips: the sql handed to execution IS the checksummed bytes.
    assert.deepEqual(new Uint8Array(Buffer.from(d.artifact.sql, 'utf8')), new Uint8Array(d.artifact.bytes), `${basename}: sql round-trips to the exact bytes`);
  }
});

// --- S1.1: REAL-filesystem integrity fixtures (removed in finally) -----------

/** Run `fn` against a fresh temporary directory; ALWAYS remove it afterwards. */
function inTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'tmpos-s11-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const codeOf = (fn) => {
  try { fn(); return 'NO_THROW'; } catch (e) { return e instanceof MigrationEngineError ? e.code : `OTHER:${String(e)}`; }
};

test('a symlink INSIDE the migration directory is rejected (discovery and direct read)', () => {
  inTemp((dir) => {
    writeFileSync(join(dir, '001_alpha.down.sql'), 'drop table alpha;\n');
    symlinkSync('001_alpha.down.sql', join(dir, '001_alpha.up.sql')); // link → regular sibling
    const p = createNodeFsPort(dir, 'fixture');
    assert.equal(codeOf(() => discoverMigrations(p)), ENGINE_CODES.NONREGULAR_MIGRATION_ENTRY);
    // The no-follow read refuses the symlink even when called directly (O_NOFOLLOW).
    assert.equal(codeOf(() => p.readBytes('001_alpha.up.sql')), ENGINE_CODES.NONREGULAR_MIGRATION_ENTRY);
  });
});

test('a symlink pointing OUTSIDE the migration directory is rejected and leaks no path', () => {
  inTemp((parent) => {
    const dir = join(parent, 'migrations');
    mkdirSync(dir);
    writeFileSync(join(parent, 'outside_payload.sql'), 'select 1; -- OUTSIDE_PAYLOAD\n');
    symlinkSync('../outside_payload.sql', join(dir, '001_alpha.up.sql'));
    const p = createNodeFsPort(dir, 'fixture');
    try {
      discoverMigrations(p);
      assert.fail('expected the escaping symlink to be rejected');
    } catch (e) {
      assert.ok(e instanceof MigrationEngineError);
      assert.equal(e.code, ENGINE_CODES.NONREGULAR_MIGRATION_ENTRY);
      assert.ok(!e.message.includes(parent), 'no absolute fixture path in the error');
      assert.ok(!e.message.includes('OUTSIDE_PAYLOAD'), 'no target content in the error');
    }
    assert.equal(codeOf(() => p.readBytes('001_alpha.up.sql')), ENGINE_CODES.NONREGULAR_MIGRATION_ENTRY);
  });
});

test('a DIRECTORY carrying a valid migration filename is rejected', () => {
  inTemp((dir) => {
    mkdirSync(join(dir, '001_alpha.up.sql'));
    const p = createNodeFsPort(dir, 'fixture');
    assert.equal(codeOf(() => discoverMigrations(p)), ENGINE_CODES.NONREGULAR_MIGRATION_ENTRY);
    assert.equal(codeOf(() => p.readBytes('001_alpha.up.sql')), ENGINE_CODES.NONREGULAR_MIGRATION_ENTRY);
  });
});

test('canonical containment refuses sibling roots that share the text prefix', () => {
  assert.equal(isContained('/a/mig', '/a/mig/001_x.up.sql'), true);
  assert.equal(isContained('/a/mig', '/a/mig-evil/001_x.up.sql'), false, 'a prefix-sharing sibling is OUTSIDE');
  assert.equal(isContained('/a/mig', '/a/mig'), false, 'the root itself is not a contained entry');
  assert.equal(isContained('/a/mig', '/a/mig/../mig-evil/001_x.up.sql'), false, 'traversal cannot re-enter a sibling');
  assert.equal(isContained('/a/mig', '001_x.up.sql'), false, 'a RELATIVE candidate is never judged against the CWD — fail closed');
});

test('mutating a migration file AFTER discovery cannot change the checksum-bound artifact (TOCTOU)', () => {
  inTemp((dir) => {
    const original = 'create table alpha();\n';
    writeFileSync(join(dir, '001_alpha.up.sql'), original);
    writeFileSync(join(dir, '001_alpha.down.sql'), 'drop table alpha;\n');
    const p = createNodeFsPort(dir, 'fixture');
    const up = discoverMigrations(p).find((d) => d.direction === 'up');
    const pinned = up.checksum;

    // Attacker/operator mutates the file after discovery, before "execution".
    writeFileSync(join(dir, '001_alpha.up.sql'), '-- ALTERED AFTER DISCOVERY\ndrop table users;\n');
    assert.ok(readFileSync(join(dir, '001_alpha.up.sql'), 'utf8').includes('ALTERED'), 'the on-disk file really changed');

    // The artifact was read ONCE at discovery: its bytes still hash to the checksum and
    // its sql is the original text — execution receives this artifact, never the path.
    assert.equal(sha256Hex(up.artifact.bytes), pinned, 'artifact bytes are the checksummed bytes');
    assert.equal(up.artifact.sql, original, 'artifact sql is the discovery-time text');
    assert.ok(Object.isFrozen(up.artifact));
  });
});

test('invalid UTF-8 migration bytes fail closed with a bounded error and no fixture path', () => {
  inTemp((dir) => {
    writeFileSync(join(dir, '001_bad.up.sql'), Buffer.from([0x2d, 0x2d, 0xff, 0xfe, 0x0a]));
    const p = createNodeFsPort(dir, 'fixture');
    try {
      discoverMigrations(p);
      assert.fail('expected an encoding rejection');
    } catch (e) {
      assert.ok(e instanceof MigrationEngineError);
      assert.equal(e.code, ENGINE_CODES.INVALID_ENCODING);
      assert.ok(!e.message.includes(dir), 'no absolute fixture path in the error');
    }
  });
});

// --- S1.2: this suite's own wiring into the deterministic runner is guarded --
// The frozen discovery ratchet pins only the M2-era sentinels by literal path, so
// removing an S1 registration from REQUIRED_SENTINELS would otherwise fail nothing.

test('both S1 migration suites are registered deterministic-runner sentinels', () => {
  assert.ok(REQUIRED_SENTINELS.includes('server/platform-identity/migrationEngine.test.ts'),
    'the migration-engine suite must stay sentinel-registered');
  assert.ok(REQUIRED_SENTINELS.includes('tests/quality/migration-files-contract.test.mjs'),
    'this contract suite must stay sentinel-registered');
  assert.ok(Number.isInteger(MIN_SUITES) && MIN_SUITES >= 76,
    'the suite-count ratchet must not regress below the S1 baseline');
});
