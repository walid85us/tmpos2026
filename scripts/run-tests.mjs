#!/usr/bin/env node
// Phase 4.0 M2 — deterministic, non-watch runner for the existing tsx/node:test
// suites (BCP corpus, platform-identity, Firestore STATIC guard). Explicit
// discovery roots; excludes node_modules/dist/.git/agency-agents and the
// Firestore *emulator* suite (that runs separately via `firebase emulators:exec`).
// Fail-fast disabled (reports every failure); non-zero exit on any failure.
//
// DISCOVERY RATCHET. Discovery used to fail OPEN: a missing root was swallowed, and zero
// discovered files reported `suites=0 pass=0 fail=0` and exited 0 — a green run that tested
// nothing. That is the same silent-absence class as an `npm ci` that skips a package and
// still exits 0. So before executing anything the runner proves it found the suites it is
// supposed to find: every configured root exists, the discovered count never falls below
// the recorded baseline, and each named sentinel suite is still present. A count alone is
// not enough — 63 unrelated files would satisfy it — hence the sentinels.
import { readdirSync, readFileSync, existsSync, statSync, realpathSync } from 'node:fs';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = fileURLToPath(new URL('.', import.meta.url));
export const REPO_ROOT = resolve(HERE, '..');

export const ROOTS = ['server', 'src', 'tests/firestore', 'tests/quality'];
const EXCLUDE_DIR = new Set(['node_modules', 'dist', '.git', 'agency-agents', '.cache']);

/**
 * Baseline count of deterministic suites. Raise it when suites are added; it may never be
 * lowered to accommodate a deletion — that is the whole point of the ratchet.
 */
export const MIN_SUITES = 186; // M5-GAP11-P5: +4, the family-contract, money-capability, reachable-state and containment suites; M5-GAP11-P5-R1: +1, the money-action inventory; M5-GIAM-D1-P1: +3, the tenant display-name command, the access grant and the canonical platform authorizer; M5-GIAM-D1-P2: +3, the tenant status command, the one tenant-state decision and the status mutator; M5-GIAM-D1-P2-R1: +3, the durable session store, the tenant admission adapter and the tenant boundary's two decisions; M5-GIAM-D1-P3: +3, the platform tenant directory route, its PostgreSQL adapter and the console's name/reason parity with the server; M5-GIAM-D1-P4: +1, the platform admission adapter (sentinels below); M6-RATE-P2: +1, the PostgreSQL rate limiter adapter; M6-ENTRY-P1: +4, the startup preflight, the production entry, its executable and the administrative host boundary; M7A-CUSTOMERS-P1: +2, the tenant customer directory route (server/runtime/customerDirectory.test.ts) and its PostgreSQL adapter (server/persistence/postgresCustomerDirectory.test.ts); M7A-CUSTOMERS-P2: +2, the tenant entry (server/entry/tenantEntry.test.ts) and its executable (server/entry/tenantMain.test.ts); M7A-DBTEST-ISOLATION-P0: +1, the database-test ambient-fallback sentinel (tests/quality/db-test-ambient-fallback.test.mjs); M7A-CUSTOMERS-P3: +2, the tenant customer create route (server/runtime/customerCreate.test.ts) and its mutator (server/persistence/postgresCustomerCreate.test.ts); M7A-CUSTOMERS-P3-R1: +2, the owner's role-level edit route (server/runtime/roleLevelUpdate.test.ts) and the role levels' read and mutator (server/persistence/postgresRoleLevels.test.ts); M7A-CUSTOMERS-P3-R2: +3, the owner's role-level read-back route (server/runtime/roleLevelDirectory.test.ts) and the shop's tenant session and role-level clients (src/tenant/tenantSessionClient.test.ts, src/tenant/roleLevelsClient.test.ts); M7A-CUSTOMERS-P5: +1, the shop's customers client (src/tenant/customersClient.test.ts); M7A-CUSTOMERS-P7: +2, the tenant customer edit route (server/runtime/customerUpdate.test.ts) and its mutator (server/persistence/postgresCustomerUpdate.test.ts); M7B-INVOICES-P1: +2, the store directory route (server/runtime/storeDirectory.test.ts) and its PostgreSQL adapter (server/persistence/postgresStoreDirectory.test.ts); M7B-INVOICES-P1 (drafts): +2, the invoice draft routes (server/runtime/invoiceDrafts.test.ts) and their PostgreSQL mutator and reads (server/persistence/postgresInvoiceDrafts.test.ts); M7B-INVOICES-P1 (shop): +1, the shop's invoice drafts client (src/tenant/invoiceDraftsClient.test.ts); M7B-INVOICES-P2: +1, the invoice draft edit through the runtime (server/runtime/invoiceDraftEdit.test.ts); M7B-INVOICES-DISCARD-P1: +1, the invoice draft discard through the runtime (server/runtime/invoiceDraftDiscard.test.ts); M7B-INVOICES-ISSUE-P1: +3, the issuing routes (server/runtime/invoiceIssuing.test.ts), the issuing-settings routes (server/runtime/issuingSettings.test.ts) and their PostgreSQL mutators and reads (server/persistence/postgresInvoiceIssuing.test.ts); M7B-INVOICES-ISSUE-P2: +1, the shop's issuing client (src/tenant/invoiceIssuingClient.test.ts); M7B-INVOICES-VOID-P1: +2, the invoice void through the runtime (server/runtime/invoiceVoid.test.ts) and its mutator (server/persistence/postgresInvoiceVoid.test.ts); QA-INTERACTIVE-P1: +2, the interactive QA front's host, path and identity gates (tests/quality/qaInteractiveFront.test.mjs) and the QA tool's containment from production (tests/quality/qaInteractiveContainment.test.mjs); M7B-PAYMENTS-P1: +2, the invoice payment routes through the runtime (server/runtime/invoicePayments.test.ts) and their mutators and read (server/persistence/postgresInvoicePayments.test.ts); M7B-PAYMENTS-P1: +1, the safe log's card-data key redaction (server/safe-log.test.ts); M7B-PAYMENTS-P1 approved Semgrep fix: +1, the exact Semgrep fixture inventory (tests/quality/check-semgrep-exact-reconcile.test.mjs); M7B-PAYMENTS-P2 (PRQ-1): +2, the payment registration routes through the runtime (server/runtime/invoicePaymentRegistrations.test.ts) and their mutators, reads and key probe (server/persistence/postgresInvoicePaymentRegistrations.test.ts); M7B-CREDITNOTES-P1: +2, the credit-note routes through the runtime (server/runtime/invoiceCreditNotes.test.ts) and their mutators and reads (server/persistence/postgresInvoiceCreditNotes.test.ts); SECURITY-MANIFEST-REVIEW-P1A: +1, the security-gate manifest regression suite (tests/quality/check-security-gates-manifest.test.mjs)

/**
 * Literal sentinel suites. Each names a specific control whose loss must fail the run even
 * if the total still clears MIN_SUITES. Literal paths only: a directory check would pass on
 * an empty directory and prove nothing.
 */
export const REQUIRED_SENTINELS = [
  'tests/firestore/firestore.rules.static.test.mjs',           // Firestore static rules regression
  'tests/quality/check-dependency-audit.test.mjs',             // dependency-audit reconciliation
  'tests/quality/prepare-gitleaks-scan-tree.test.mjs',         // Gitleaks scan-tree / reconciliation
  'tests/quality/check-semgrep-exact-reconcile.test.mjs',      // exact Semgrep fixture inventory (owner-approved six-match scope)
  'tests/quality/check-security-gates-manifest.test.mjs',      // security-gate manifest: fail-closed expiry on every entry, commit-bound history-only tuples (SECURITY-MANIFEST-REVIEW-P1A)
  'tests/quality/check-typecheck-contract.test.mjs',           // typecheck contract
  'tests/quality/check-lockfile-portability.test.mjs',         // lockfile portability
  'server/bcp-pilot/bcpActionCanonicalAuthzResolver.test.ts',  // controlled-action authorization
  'server/bcp-pilot/bcpActionRequestSecurityGuard.test.ts',    // controlled-action request security
  'server/bcp-pilot/bcpPilot.test.ts',                         // BCP security corpus
  'server/platform-identity/identityUnauthenticatedSurfaceElimination.test.ts', // unauth identity-surface elimination + bounded 404/500
  'server/runtime/enforcement.test.ts',                        // shared enforced runtime chain: authn/authz/CSRF/rate-limit/security headers
  'server/runtime/sessions.test.ts',                           // M4 session boundaries: login/current/logout, cookies, session CSRF, login limits, revalidation, MFA, deadlines
  'server/composition/productionSessions.test.ts',             // production session composition refuses until every production adapter exists
  'server/composition/productionTransactions.test.ts',         // M6 transaction boundary: composed only for a required route, endpoint refused before contact, both ports together, readiness, bounded shutdown
  'server/runtime/clientAddress.test.ts',                      // M6 trusted-proxy client address: right-to-left walk, spoof resistance, /64 grouping
  'server/runtime/rateLimit.test.ts',                          // M6 distributed limiter port: keyed pseudonyms, strict outcomes, adapter conformance
  'server/runtime/idempotency.test.ts',                        // M6 durable idempotency: key grammar, sealed replay, strict outcomes, store conformance, chain order
  'server/runtime/commandTransaction.test.ts',                 // M6 atomic command transaction: fencing, all-or-nothing commit, conformance, the chain
  'server/runtime/outbox.test.ts',                             // M6 transactional outbox: closed contracts, bounded envelope, delivery conformance, one bounded pass
  'server/persistence/postgresTransactionalStore.test.ts',     // M6 PostgreSQL store: refusals before the database, COMMIT-phase outcomes, source containment
  'server/persistence/supervisedPgClient.test.ts',             // M6 transaction kernel: one guarded dispatcher, a close gate shut synchronously, no savepoint, no retry, reset before reuse, bounded end
  'server/persistence/postgresPrincipalResolver.test.ts',      // M5 principal resolver: bounded outcomes, no fallback, nothing trusted the routine did not say
  'server/runtime/principals.test.ts',                         // M5 server-derived scope: a selector narrows and never grants, no default invented
  'server/platform-identity/m5CanonicalPermissions.test.ts',   // M5 canonical route permissions: exact keys, fail-closed unknowns, tenant plane undecidable until GAP-11
  'server/platform-identity/gap11GrantDiff.test.ts',           // GAP-11 authorization matrix: every canonical tuple once, pinned changed rows, deny-by-default unknowns, defect controls
  'server/platform-identity/gap11ShadowComparator.test.ts',    // GAP-11 dual-read shadow: the authoritative answer returned unchanged, bounded records, never fails open
  'server/platform-identity/gap11MoneyActionGrants.test.ts',   // GAP-11 D2 in the candidate: explicit per-role money-action grants, fail-closed table, preservation, no level grants alone
  'server/platform-identity/gap11CompatibilityPins.test.ts',   // GAP-11 D3 in the candidate: thirteen closed compatibility pins, pinned candidate equals the authority, invalid never falls back
  'tests/quality/gap11-grant-diff-artifact.test.mjs',          // GAP-11 grant-diff artifact: not stale, deterministic, and the candidate evaluator stays out of every decision path
  'server/platform-identity/permissionDecision.test.ts',       // safeguard #4: the DEV decision spine denies unknown vocabulary; every canonical decision unchanged
  'server/platform-identity/protectedAction.test.ts',          // safeguard #4: a malformed route requirement is a 403, read once, never a crash
  'server/platform-identity/authorizationFailClosed.test.ts',  // safeguard #4: catalog comparators and materializers, resolver roles and statuses, BCP guard
  'src/context/authorizationVocabulary.test.ts',               // safeguard #4: the client comparators and platform override readers deny unknown vocabulary
  'src/authorization/permissionFamilies.test.ts',             // M5-GAP11-P5: family-specific orderings, 49+49 pairs, unknown/cross-family refused
  'src/authorization/moneyCapabilities.test.ts',              // M5-GAP11-P5: explicit editable money grants, defaults, owner edits, custom roles, one refund capability
  'src/context/reachableRoleStates.test.ts',                  // M5-GAP11-P5: the P4 reachable store states regenerated; non-money unchanged, money changes enumerated
  'src/authorization/authorizationContainment.test.ts',       // M5-GAP11-P5: no route live, store plane undecidable, no pin/candidate in a decision path, families named
  'src/authorization/moneyActionInventory.test.ts',           // M5-GAP11-P5-R1: every money entry point names one capability and re-decides it before acting
  'server/platform-identity/migrationEngine.test.ts',          // migration-engine contract (checksum/dirty/lock/reserved-session)
  'server/platform-identity/migrationExecutor.test.ts',        // trusted-executor safety boundary + effect interpretation
  'server/platform-identity/dbPrincipals.test.ts',             // migration/admin vs runtime principal separation + tenant context
  'server/platform-identity/databaseEndpoint.test.ts',         // runtime endpoint classifier: direct/session pooler on 5432 only, bounded refusals, zero contact, parity with the frozen executor
  'server/platform-identity/auditEventWriter.test.ts',         // INSERT-only audit writer (no RETURNING) + scope truth table
  'server/platform-identity/auditTransaction.test.ts',         // mutation + required audit in ONE transaction, fail-closed
  'tests/quality/migration-executor-containment.test.mjs',     // executor unreachable from the production import graph
  'tests/quality/migration-files-contract.test.mjs',           // historical-migration byte-fingerprint immutability
  'tests/quality/migration-005-contract.test.mjs',             // migration 005 privilege-role / RLS / grant-matrix contract
  'tests/quality/db-client-containment.test.mjs',              // database client containment + verified-TLS policy boundary
  'tests/quality/db-test-ambient-fallback.test.mjs',          // database tests never fall back to ambient PG*/DATABASE_URL settings (sentinel listener)
  'tests/quality/managed-m005-launcher.test.mjs',              // single-purpose migration-005 launcher: redaction, sink, artifact gate, output bound
  'tests/quality/managed-default-acl-preflight.test.mjs',      // fixed read-only default-ACL diagnostic: argv, READ ONLY ordering, output containment
  'tests/quality/managed-m005-comprehensive-preflight.test.mjs', // fixed read-only comprehensive migration-005 preflight: snapshot bracket, sealed five-key child env, residue and ledger classification, output containment
  'tests/quality/run-tests-discovery.test.mjs',                // the Node ratchet's own guard test
  'tests/quality/run-frontend-tests-contract.test.mjs',        // the frontend ratchet's own guard test
  'tests/quality/shipping-sidecar-containment.test.mjs',       // sidecar elimination / SSRF containment
  'tests/quality/shipping-client-type-contract.test.mjs',      // Shipping result is a required discriminated union
  'src/shipping/shippingApiClient.test.ts',                    // Shipping client is network-free
  // Frontend render tests are `.test.tsx` and run under vitest, not here; this runner still
  // asserts the harness exists so deleting it cannot pass unnoticed. vitest has no count
  // ratchet of its own, so without these entries deleting one is a SILENT green — and
  // ReturnsPortal.test.tsx is the only guard covering the clipboard/mailto/rendered-text
  // channel, which no `.mjs` suite can see.
  'src/components/AccessGuard.test.tsx',
  'src/components/ReturnsPortal.test.tsx',             // label URL: text/clipboard/mailto channel
  'src/components/ShippingCenter.test.tsx',            // label URL: DOM/attribute/request channel
  'src/components/ShippingProvidersPage.test.tsx',     // provider action result handling
  'src/context/StoreLocalState.test.tsx',              // availability vs. configured state
  'src/backend-control-plane/console/AdminConsole.test.tsx',      // admin console: sign-in states, token/CSRF lifecycle, shell, no action
  'src/backend-control-plane/console/adminSessionClient.test.ts', // admin session client: exchange, CSRF in memory, stale-response suppression, logout
  'src/backend-control-plane/console/adminSurface.test.ts',       // production admin-host enforcement
  'src/backend-control-plane/console/navigation.test.ts',         // navigation vocabulary + strict return path
  'src/backend-control-plane/console/commandCenterClient.test.ts', // Command Center client: no bearer, strict schema, abort/race, statuses
  'src/backend-control-plane/console/TenantManagement.test.tsx',  // Tenant Management workspace: server-decided actions, one key per intent, confirmed-only changes (M5-GIAM-D1-P3)
  'src/backend-control-plane/console/tenantManagementParity.test.ts', // the console's name/reason checks accept and refuse exactly what the server does (M5-GIAM-D1-P3)
  'server/runtime/adminWeb.test.ts',                          // admin web policy: canonical API path, document CSP/headers, HSTS flag
  'server/runtime/adminWebServer.test.ts',                    // admin host web entry: preloaded build, API/health paths never the SPA
  'server/runtime/commandCenter.test.ts',                     // Command Center read model: session + view_command_center, fail closed, no reader string
  'server/runtime/tenantDisplayName.test.ts',                 // first server-authorized command: validation, chain order, outcomes, replay (M5-GIAM-D1-P1)
  'server/runtime/tenantStatus.test.ts',                      // the tenant lifecycle command: transitions, step-up, the trusted-context contract, outcomes, replay (M5-GIAM-D1-P2)
  'server/runtime/tenantState.test.ts',                       // the ONE tenant-state decision: every status, the widest restriction, fail-closed, the access version (GAP-13, M5-GIAM-D1-P2)
  'server/persistence/tenantStatusMutator.test.ts',           // the one fixed call into migration 010, the derived from-status and every fault it maps (M5-GIAM-D1-P2)
  'server/runtime/accessGrant.test.ts',                       // an authorizer's granted trusted scope: exact shape, same scope, read once (M5-GIAM-D1-P1)
  'server/composition/platformAuthorization.test.ts',         // canonical platform authorizer: actor resolution, definition-driven decision, fail closed
  'server/persistence/postgresSessionStore.test.ts',          // M5 durable session store: only the database may say "no such session"; every other doubt is an outage (M5-GIAM-D1-P2-R1)
  'server/persistence/postgresTenantAdmission.test.ts',       // M5 tenant admission: the witness moves on suspension AND reactivation, and a grant with no access version is never admitted (DA-32)
  'server/composition/tenantAuthorization.test.ts',           // the tenant boundary's two decisions: denial vs outage, the actor's own selector, the lifecycle decision, the read classification
  'server/runtime/tenantDirectory.test.ts',                   // the platform tenant directory: strict query, canonical cursor, untrusted answer, trusted scope only, bounded refusals (M5-GIAM-D1-P3)
  'server/persistence/postgresTenantDirectory.test.ts',       // the one fixed call into migration 012 and every row shape it refuses to read as a page (M5-GIAM-D1-P3)
  'server/persistence/postgresPlatformAdmission.test.ts',     // the one fixed call into migration 013: platform grants only, 007's seven keys, a decimal version, every row or driver fault an outage (M5-GIAM-D1-P4)
  'server/persistence/postgresRateLimiter.test.ts',            // the one fixed call into migration 014: the fingerprint, the request's own bounds, the two trusted row shapes, the deadline and abort cleanup (M6-RATE-P2)
  'server/persistence/postgresStartupPreflight.test.ts',       // the runtime-login boundary and the exact 001-016 ledger, judged purely; checksums bound to the migration files (M6-ENTRY-P1)
  'server/entry/productionEntry.test.ts',                     // the entry's configuration contract, refusal categories and startup order (M6-ENTRY-P1)
  'server/entry/main.test.ts',                                // the executable starts only when run, and refuses without a listener (M6-ENTRY-P1)
  'server/runtime/hostBoundary.test.ts',                      // the exact administrative Host allowlist, probes exempt (M6-ENTRY-P1)
  'server/entry/tenantEntry.test.ts',                         // the tenant entry's configuration, refusals, startup order, host lock and readiness (M7A-CUSTOMERS-P2)
  'server/entry/tenantMain.test.ts',                          // the tenant executable starts only when run, and refuses without a listener (M7A-CUSTOMERS-P2)
  'server/runtime/customerCreate.test.ts',                    // the tenant customer create: exact body, the name rule against 017's CHECK, the route and its contract (M7A-CUSTOMERS-P3)
  'server/persistence/postgresCustomerCreate.test.ts',        // the one fixed call into 020 (019 before M7A-CUSTOMERS-P3-R1) on the session key alone; every answer but applied rolls back, never a sealed 409 (M7A-CUSTOMERS-P3)
  'server/runtime/roleLevelUpdate.test.ts',                   // the owner's role-level edit: exact body, the reason rule, the catalog vocabulary, step-up, the route and its contract (M7A-CUSTOMERS-P3-R1)
  'server/persistence/postgresRoleLevels.test.ts',            // the role levels' read (a fault never "no edits") and the edit's one fixed call into 020; every answer but applied rolls back (M7A-CUSTOMERS-P3-R1)
  'server/runtime/roleLevelDirectory.test.ts',                // the owner's role-level read-back: the port's answer validated whole (the owner record pinned), the owner rule, no-store (M7A-CUSTOMERS-P3-R2)
  'src/tenant/tenantSessionClient.test.ts',                   // the shop's tenant session: same-origin login, CSRF in memory only, serialized logout on a user switch (M7A-CUSTOMERS-P3-R2)
  'src/tenant/roleLevelsClient.test.ts',                      // the shop's role-level client: exact-shape answers, every status mapped, never an optimistic save (M7A-CUSTOMERS-P3-R2)
  'src/tenant/customersClient.test.ts',                       // the shop's customers client: exact-shape answers, created on a validated 201 only, the name rule swept against the server's (M7A-CUSTOMERS-P5)
  'src/tenant/invoiceDraftsClient.test.ts',                   // the shop's invoice drafts client: exact-shape answers, created on a validated 201 naming what was sent, exact cents (M7B-INVOICES-P1)
  'src/tenant/invoiceIssuingClient.test.ts',                  // the shop's issuing client: exact-shape answers, saved/issued only when they name what was sent, a Location compared and never followed, one fetch per call, exact rates and cents (M7B-INVOICES-ISSUE-P2)
  'src/tenant/invoiceCreditNoteHold.test.tsx',                // the shop's credit-note hold (vitest): held before each send, one issue key by compare-and-set, the 8/9-minute and 23-hour windows by the larger elapsed time, attribution by generation and token, forward-only state, detach keeps no bytes (M7B-CREDITNOTES-CN-P2)
  'src/tenant/ServerCustomerDirectory.test.tsx',              // the shop's Customer directory: one POST per click, same key and bytes on a check, nothing sent under a changed connection (M7A-CUSTOMERS-P5)
  'src/layouts/TenantLayout.customerDirectory.test.tsx',      // the sidebar's Customer Directory entry: gated by the customers feature, longest-path highlight (M7A-CUSTOMERS-P5)
  'src/components/Customers.localBanner.test.tsx',            // the local Customers screen says its records stay in this browser, and its create sends nothing (M7A-CUSTOMERS-P5)
  'src/tenant/ServerCustomerPicker.test.tsx',                 // the server-customer picker: reads only, a choice bound to its session, dropped when that session is over (M7A-CUSTOMERS-P9)
  'src/components/Invoices.serverCustomer.test.tsx',          // the invoice draft: a server customer never reaches the local list or an invoice; a local one creates as before (M7A-CUSTOMERS-P9)
  'src/components/RepairTickets.serverCustomer.test.tsx',     // the new repair ticket: a server customer never reaches the local list or a ticket; local and walk-in tickets create as before (M7A-CUSTOMERS-P10)
  'server/runtime/storeDirectory.test.ts',                    // the store directory: the one closed authorization-free route, the session-bound read and the store templates' target (M7B-INVOICES-P1)
  'server/persistence/postgresStoreDirectory.test.ts',        // the one fixed call into 027 on the session key alone; every row out of shape or order an outage (M7B-INVOICES-P1)
  'server/runtime/invoiceDrafts.test.ts',                     // the draft save's closed input, BigInt subtotal, sealed 201/422 and store-bound fingerprint; the reads' cursor and strict answers (M7B-INVOICES-P1)
  'server/persistence/postgresInvoiceDrafts.test.ts',         // the save's one call into 028 on the revalidated store; the reads' trusted tenant and store checked on every row (M7B-INVOICES-P1)
  'server/runtime/invoiceDraftEdit.test.ts',                  // the draft edit's closed body and version bounds, the draft id as fingerprint target, each store answer's exact status and body (M7B-INVOICES-P2)
  'server/runtime/invoiceDraftDiscard.test.ts',               // the draft discard's closed body, no event, the draft id read before the route's own suffix as fingerprint target, each store answer's exact status and body (M7B-INVOICES-DISCARD-P1)
  'server/runtime/invoiceIssuing.test.ts',                    // the issue's closed body and sealed 201, the BigInt tax and totals, the preview's and issued reads' strict answers and cursor (M7B-INVOICES-ISSUE-P1)
  'server/runtime/issuingSettings.test.ts',                   // the settings write's closed body, text, postal-address and tax rules, the audit annex, the read's strict answer (M7B-INVOICES-ISSUE-P1)
  'server/persistence/postgresInvoiceIssuing.test.ts',        // the two mutators' one call into 034 and their exact answers (the settings deadline re-judged), the four reads' rows checked (M7B-INVOICES-ISSUE-P1)
  'server/runtime/invoiceVoid.test.ts',                       // the void's closed body, codes and audit annex, its sealed 200/409 bytes, the recent sign-in, the eligibility's form, each store answer over the chain (M7B-INVOICES-VOID-P1)
  'server/persistence/postgresInvoiceVoid.test.ts',           // the void mutator's one call into 035, every row word and mismatch, the deadline re-judged on the database clock (M7B-INVOICES-VOID-P1)
  'server/runtime/invoicePayments.test.ts',                   // the record and reversal planners' closed bodies and sealed 201/200/409 bytes, the eligibility forms, the payments read's strict decoder (M7B-PAYMENTS-P1)
  'server/persistence/postgresInvoicePayments.test.ts',       // the two routine-audited mutators' one call into 036, every row word and mismatch, the read adapter and probe (M7B-PAYMENTS-P1)
  'tests/quality/qaInteractiveFront.test.mjs',                // the QA front's exact Host, path/method allowlists, identity content types, issued-token ledger and Listen gate (QA-INTERACTIVE-P1)
  'tests/quality/qaInteractiveContainment.test.mjs',          // no production entry, build, CI or Replit run path reaches the QA tool (QA-INTERACTIVE-P1)
];

export const isTestPath = (f) =>
  (f.endsWith('.test.ts') || f.endsWith('.test.mjs')) && !f.endsWith('.emulator.test.mjs');

function walk(dir, acc) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    if (e.isDirectory()) { if (!EXCLUDE_DIR.has(e.name)) walk(join(dir, e.name), acc); }
    else if (isTestPath(e.name)) acc.push(join(dir, e.name));
  }
  return acc;
}

/** True only when `p` is a repo-relative path that stays inside `root`. */
export function isInsideRepo(root, p) {
  if (typeof p !== 'string' || p === '' || isAbsolute(p)) return false;
  const base = resolve(root);
  const rel = relative(base, resolve(base, p));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Discover the deterministic suites under `repoRoot`, as sorted repo-relative paths. */
export function discover(repoRoot = REPO_ROOT, roots = ROOTS) {
  return roots.flatMap((r) => walk(join(repoRoot, r), []))
    .map((f) => relative(repoRoot, f))
    .sort();
}

/**
 * Fail-closed validation of a discovery result. Pure over its inputs so the ratchet itself
 * is testable without touching the real tree.
 * Returns { ok, problems, summary } — summary carries counts only, never test content.
 */
export function validateDiscovery({
  files,
  repoRoot = REPO_ROOT,
  roots = ROOTS,
  minSuites = MIN_SUITES,
  sentinels = REQUIRED_SENTINELS,
} = {}) {
  const problems = [];

  const missingRoots = roots.filter((r) => {
    const abs = join(repoRoot, r);
    return !existsSync(abs) || !statSync(abs).isDirectory();
  });
  for (const r of missingRoots) problems.push(`configured test root is absent: ${r}`);

  // Duplicates must not inflate the count, and nothing outside the repository or that is not
  // a test file may be counted toward the ratchet. Paths are canonicalised first, so
  // `a/../a.test.ts` cannot be banked twice as a distinct suite.
  const seen = new Set();
  const unique = [];
  for (const f of files ?? []) {
    if (typeof f !== 'string' || f === '') { problems.push('discovered a malformed path'); continue; }
    if (!isInsideRepo(repoRoot, f)) { problems.push(`discovered path escapes the repository: ${String(f)}`); continue; }
    const canonical = relative(resolve(repoRoot), resolve(repoRoot, f));
    if (!isTestPath(canonical)) { problems.push(`discovered path is not a test suite: ${canonical}`); continue; }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    unique.push(canonical);
  }

  if (unique.length === 0) problems.push('no test suites were discovered');
  else if (unique.length < minSuites) {
    problems.push(`discovered ${unique.length} suites, below the ratchet minimum of ${minSuites}`);
  }

  // A sentinel must be a real, non-empty FILE: `existsSync` alone is satisfied by a
  // directory of the same name or an empty stub, which would prove nothing. And a sentinel
  // this runner is supposed to execute must actually be in the discovered set — present but
  // uncollected (moved out of a root) has to fail just as loudly as deleted.
  // RESIDUAL (not closed here): a `.test.tsx` sentinel runs under vitest, so this runner
  // never executes it and `suiteContentProblem` never sees it — leaving `exists && size
  // > 0`, which a non-empty stub satisfies, and vitest has no count ratchet of its own.
  // Requiring a real `it(`/`test(` declaration closes that, but it changes the contract
  // this function's own guard suite asserts (tests/quality/run-tests-discovery.test.mjs),
  // which is outside this pass's authorised file set. Tracked as an open residual.
  const missingSentinels = sentinels.filter((s) => {
    const abs = join(repoRoot, s);
    if (!existsSync(abs)) return true;
    const st = statSync(abs);
    if (!st.isFile() || st.size === 0) return true;
    if (isTestPath(s) && !seen.has(s)) return true;
    return false;
  });
  for (const s of missingSentinels) problems.push(`required sentinel suite is missing, empty, or uncollected: ${s}`);

  return {
    ok: problems.length === 0,
    problems,
    summary: {
      configuredRoots: roots.length,
      discoveredSuites: unique.length,
      requiredSentinels: sentinels.length,
      missingSentinels,
      minSuites,
    },
    files: unique,
  };
}

/** Bounded rendering: counts and sentinel paths only. Never test source or environment. */
export function formatRatchet(summary, ok) {
  const lines = [
    `configured roots    ${summary.configuredRoots}`,
    `discovered suites   ${summary.discoveredSuites} (minimum ${summary.minSuites})`,
    `required sentinels  ${summary.requiredSentinels}`,
  ];
  if (summary.missingSentinels.length) {
    lines.push(`missing sentinels   ${summary.missingSentinels.length}`);
    for (const s of summary.missingSentinels) lines.push(`  - ${s}`);
  }
  lines.push(`discovery           ${ok ? 'PASS' : 'FAIL'}`);
  return lines.join('\n');
}

/**
 * A collected suite that runs zero assertions is a green run that tested nothing — the
 * content half of the failure the ratchet's collection half (deletion/rename/move) cannot
 * see. This repo has two harnesses: the gate suites (lockfile, dependency-audit, gitleaks,
 * typecheck, firestore, this ratchet) import `node:test` and emit a TAP `# tests N` line;
 * the bcp suites are plain `node:assert` scripts that never emit one. So the rule keys off
 * the source: a `node:test` suite MUST report at least one test — if it emits `# tests 0`
 * or no count at all (a gutted body emits nothing, verified), it ran nothing and fails. A
 * non-`node:test` suite is judged on its exit code alone, exactly as before, so this cannot
 * break the assertion-script suites.
 * Returns a reason string, or null when there is nothing to flag.
 */
export function suiteContentProblem(result, source = '') {
  if (!/from\s+['"]node:test['"]/.test(source)) return null;
  const m = /^# tests (\d+)$/m.exec((result && result.stdout) || '');
  if (!m) return 'node:test suite emitted no test count — it ran zero tests';
  if (Number(m[1]) === 0) return 'node:test suite reported 0 tests — asserted nothing';
  return null;
}

/**
 * The failed tests' TAP blocks (a `not ok` line through its closing `...`), so the name, the assertion (expected/actual) and the
 * stack survive however much passing output follows them; the tail below only ever kept the last 1,200 characters. Bounded:
 * each block to `perBlock` characters and all of them, separators included, to `total`; anything beyond is replaced by one short note.
 */
export function failedTapBlocks(stdout = '', { perBlock = 1500, total = 4000 } = {}) {
  const blocks = [];
  let cur = null;
  const close = () => { if (cur) blocks.push(cur.join('\n')); cur = null; };
  for (const line of String(stdout).split('\n')) {
    if (/^\s*not ok \d+\b/.test(line)) { close(); cur = [line]; continue; }
    if (cur === null) continue;
    cur.push(line);
    if (/^\s*\.\.\.\s*$/.test(line)) close(); // \s* also takes a CRLF's \r
  }
  close();
  const out = [];
  let used = 0;
  for (const [i, raw] of blocks.entries()) {
    const b = raw.length > perBlock ? `${raw.slice(0, perBlock)}\n  [block truncated at ${perBlock} characters]` : raw;
    if (used + b.length + 1 > total) { out.push(`[${blocks.length - i} more failed block(s) omitted]`); break; }
    out.push(b);
    used += b.length + 1; // + the joining newline
  }
  return out.join('\n');
}

function main() {
  const result = validateDiscovery({ files: discover() });
  console.log(`[run-tests] ${formatRatchet(result.summary, result.ok).split('\n').join('\n[run-tests] ')}`);
  if (!result.ok) {
    for (const p of result.problems) console.error(`[run-tests] ${p}`);
    console.error('[run-tests] discovery ratchet FAILED — refusing to report a green run over an incomplete suite set');
    return 1;
  }

  let pass = 0, fail = 0;
  for (const f of result.files) {
    const r = spawnSync('node_modules/.bin/tsx', [f], { encoding: 'utf8', timeout: 90000 });
    let source = '';
    try { source = readFileSync(join(REPO_ROOT, f), 'utf8'); } catch { /* judged on exit code */ }
    const problem = suiteContentProblem(r, source);
    if (r.status === 0 && !problem) { pass++; }
    else {
      fail++;
      const why = r.status === 0 ? `${problem}\n` : '';
      const failed = failedTapBlocks(r.stdout || '');
      process.stdout.write(`\nFAIL ${f}\n${why}${failed ? `${failed}\n[tail]\n` : ''}${((r.stdout || '') + (r.stderr || '')).slice(-1200)}\n`);
    }
  }
  console.log(`\n[run-tests] suites=${result.files.length} pass=${pass} fail=${fail}`);
  return fail ? 1 : 0;
}

// Node realpaths ESM modules, so `import.meta.url` is the resolved path while
// `process.argv[1]` is literal. Under a symlinked checkout they would differ, this block
// would never run, and the runner would exit 0 having executed nothing — the same
// silent-absence the ratchet exists to prevent.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
