# TM POS2026 — project instructions

## Security checklist

[`docs/security/pre-launch-security-checklist.md`](docs/security/pre-launch-security-checklist.md) is the standing security checklist.

- Every session and worktree reads it before starting project work, and applies the relevant checks again before reporting completion.
- A full review of all 15 checks is required before production launch.
- A targeted review is required before any Supabase rollout or cutover that affects data access, authentication, payments, or rollback.
- Unresolved findings stay open until evidence supports closure. The [production gate and risk register](docs/phase-4/08-production-gate-and-risk-register.md) is the authority for production gate status.
