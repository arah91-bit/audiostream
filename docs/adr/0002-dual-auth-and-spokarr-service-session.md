# ADR-0002: Per-User ABS Auth with Single Spokarr Admin Session

- **Status:** Accepted
- **Date:** 2026-12-01

## Context
Each user needs their own Audiobookshelf login so listening history and progress remain isolated. However, Spokarr uses cookie-based auth (`spokarr_session`) with `autoApprove: false` for non-admin users, and non-tech users should be able to click **Play** on any unowned book with zero approval friction.

## Decision
1. Users authenticate against Audiobookshelf (`/login`) via `POST /api/auth/login`.
2. The BFF stores the user's ABS token in a long-lived, sliding, encrypted `HttpOnly` cookie (`SameSite=Lax`, 400-day max-age refreshed on activity) so mobile users do not have to re-login every 30 days.
3. The BFF maintains a single internal **Spokarr admin session** (`SPOKARR_ADMIN_USER` / `SPOKARR_ADMIN_PASS`) to execute catalog searches, submit requests, and auto-approve grabs on behalf of any authenticated ABS user.
4. All Audiobookshelf library queries target the single `AudioBooks` library (`e5f1c743-dd7e-4ac9-878e-0f7438c7ca2b`).

## Consequences
- Per-user listening history and "Continue Listening" stay cleanly separated in ABS.
- Zero Spokarr permission friction and no dual-cookie expiration for end users.
- Requires `SPOKARR_ADMIN_USER` and `SPOKARR_ADMIN_PASS` in the BFF environment.
