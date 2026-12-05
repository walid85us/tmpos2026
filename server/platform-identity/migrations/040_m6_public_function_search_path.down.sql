-- Phase 4.0 M6 — a fixed search_path on the four public-schema routines of migrations 001 and 002
-- Migration: 040_m6_public_function_search_path (DOWN)
--
-- Restores exactly the 039 state: the four routines lose the search_path setting 040 gave them and nothing else changes —
-- not a body, owner, ACL, trigger or constraint. RESET of a setting a routine does not carry is a no-op, so this file is
-- safe to run on any database where the four routines exist.
--
-- RUN IT ONLY ON A DISPOSABLE DATABASE: production recovery is forward-only, by a new migration at the next free number.

set local search_path = pg_catalog, pg_temp;

alter function public.set_platform_identity_updated_at() reset search_path;
alter function public.set_updated_at_timestamp() reset search_path;
alter function public.audit_metadata_is_flat(jsonb) reset search_path;
alter function public.reject_audit_event_mutation() reset search_path;
