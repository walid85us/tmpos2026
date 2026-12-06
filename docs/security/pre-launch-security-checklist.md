# Pre-launch security checklist

This is the standing security checklist for TM POS2026. It covers both the current Firebase/Firestore architecture and the move to Supabase/PostgreSQL. The [production gate and risk register](../phase-4/08-production-gate-and-risk-register.md) is the authority for production gate status.

## When to apply it

- **Every session and worktree:** read this checklist before starting project work, and apply the checks relevant to the change again before reporting completion.
- **Before production launch:** a full review of all 15 checks.
- **Before any Supabase rollout or cutover** that affects data access, authentication, payments, or rollback: a targeted review of the affected checks.

## Rules

1. Review as a senior application security engineer. Cover the current Firebase/Firestore architecture and the Supabase/PostgreSQL move.
2. Perform the audit in read-only mode. Use repository inspection and existing verification records. During the audit, do not install dependencies, change files, run migrations, connect to hosted databases, modify provider settings, perform live access-control tests, move money, or deploy.
3. Keep secret values and customer data out of all output.
4. Keep unresolved findings open until evidence supports closure. The gate register is the authority for production gate status.
5. Treat advisory counts and successful CI runs as evidence only for what they actually verified.
6. Distinguish what is active today, what is integrated in source, what has been verified on hosted DEV, and what still depends on cutover. Base these claims on the roadmap, the gate register, and the available evidence, and reconcile the last recorded checkpoint with the latest records.

## Audit method

### Baseline and architecture

- Identify the repository and exact source baseline.
- Map the framework, frontend/backend boundary, hosting, auth, storage, database access, and payment flows. Find the routes, webhooks, provider integrations, and any direct access from the client.
- Trace Firebase Auth, Firestore, and any other legacy paths still in use. Trace Supabase access separately, including the application runtime role, direct client or API access, and privileged operations where those surfaces exist.

### Supabase

- Inspect applicable RLS policies and table, schema, and function grants.
- Check anon, authenticated, application runtime, and privileged roles where present.
- Review SECURITY DEFINER ownership, EXECUTE grants, and search_path.
- Account for intentional deny-by-default tables, and record whether required application access is proven for the intended role.

## The 15 checks

### Data & access control

1. Database row-level security (RLS or equivalent rules) is enabled on every table, and no policy is effectively public (e.g. `using (true)` on sensitive data).
2. Every read/write is scoped to the authenticated user. Changing an ID in a request must not expose or modify another user's data (IDOR).
3. Admin and role checks are enforced on the server or in the database, not only by hiding UI elements.
4. CORS is restricted to known origins, not `*`, especially on authenticated endpoints.

### Secrets & keys

5. No secret keys exist in client-side code or in env vars exposed to the browser (e.g. `NEXT_PUBLIC_`, `VITE_`, `EXPO_PUBLIC_`). Flag any service-role, secret, or private API key reachable from the client.
6. `.env` files are git-ignored, and no secrets appear anywhere in git history (check `git log` for committed env files or hard-coded keys).

### Payments

7. Payment creation is idempotent: a double click, retry, or dropped connection cannot charge the user twice.
8. Payment success is confirmed server-side via a webhook with signature verification, never from the client or a redirect to a success page.

### Code & dependencies

9. Every dependency exists on the official registry, is spelled correctly, and is reputable. Flag unknown, very new, low-download, or suspiciously named packages (possible hallucinated or typosquatted packages).
10. Errors shown to users never leak internals: no SQL, table names, stack traces, or raw provider errors. Details go to server logs only.
11. Rate limiting protects login, signup, password reset, and any expensive or public endpoint.

### Operations

12. There is a clear rollback path to the last working deploy, and database changes are managed through migrations.
13. Server-side errors are logged with enough context (what, who, when) to debug without relying on user reports.
14. Usage-based costs are bounded: spending limits or alerts exist, and no code path can call a paid API in an unbounded loop or per request without limits.
15. Database backups are enabled and a restore path exists.

## Reporting

- Give a brief stack summary and the audited baseline.
- Where a check covers both Firebase and Supabase, report the evidence and status for each in the same row or in clearly labeled subrows.
- Return one table covering all 15 checks with status, severity, file and line references, and the smallest recommended fix or exact manual verification step.
- Use these statuses: Pass, Needs improvement, Fail, Needs manual check, or N/A. Explain partial coverage and each N/A.
- Rank confirmed findings by severity:
  - **Critical:** a credible path to data exposure, account takeover, or money loss now.
  - **High:** a serious incident is likely under real traffic.
  - **Medium:** a weakness to address before scaling.
  - **Low:** hardening or hygiene.
- List the exact manual checks the owner needs to perform, where to find each setting, and what counts as PASS or FAIL.
- Identify which findings need resolution before Supabase cutover, and cite the applicable gate or migration prerequisite.
- State the audit's verification limits.
- Stop after the report. If remediation is needed, ask the owner which finding to address first.
