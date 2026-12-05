-- Phase 4.0 M6 — a fixed search_path on the four public-schema routines of migrations 001 and 002
-- Migration: 040_m6_public_function_search_path (UP)
--
-- SCOPE / TRUTH (binding):
--   - FOUR ALTER FUNCTION ... SET search_path STATEMENTS and nothing else: no table, column, trigger, index, constraint,
--     grant or row. The four routines are public.set_platform_identity_updated_at() (001), and
--     public.set_updated_at_timestamp(), public.audit_metadata_is_flat(jsonb) and public.reject_audit_event_mutation() (002;
--     004 re-creates set_updated_at_timestamp() with the same body). No later migration re-creates any of them.
--   - WHY. The Supabase Security Advisor reports each as "Function Search Path Mutable": with no SET clause a routine
--     resolves unqualified names through the caller's search_path, so a schema placed ahead of pg_catalog could shadow a
--     built-in it calls. Pinning search_path = pg_catalog, pg_temp (the setting the later migrations' routines pin, and
--     the setting the runtime pins per transaction) is defense in depth; it closes the finding.
--   - UNCHANGED: each routine's body, language, volatility, SECURITY INVOKER, owner and ACL; the triggers that call three of
--     them and the CHECK audit_event_metadata_flat_chk that calls the fourth. The bodies call only pg_catalog built-ins
--     (now, jsonb_typeof, jsonb_each, bool_and) besides PL/pgSQL's RAISE, so behavior is unchanged: updated_at is
--     refreshed, nested audit metadata is refused (23514), and an UPDATE or DELETE of audit_event is refused (23001).
--   - Migrations 001-039 are untouched, byte for byte.
--
-- Reversible via 040_m6_public_function_search_path.down.sql. Assumes 001-039 are applied.

set local search_path = pg_catalog, pg_temp;

alter function public.set_platform_identity_updated_at() set search_path = pg_catalog, pg_temp;
alter function public.set_updated_at_timestamp() set search_path = pg_catalog, pg_temp;
alter function public.audit_metadata_is_flat(jsonb) set search_path = pg_catalog, pg_temp;
alter function public.reject_audit_event_mutation() set search_path = pg_catalog, pg_temp;
