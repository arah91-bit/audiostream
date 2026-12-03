# ADR-0002: Per-User ABS Auth with Single Spokarr Admin Session

- **Status:** Accepted
- **Date:** 2026-12-01

## Context
Each user needs their own Audiobookshelf login so listening history and progress remain isolated. However, Spokarr uses cookie-based auth (`spokarr_session`) with `autoApprove: false` for non-admin users, and non-tech users should be able to click **Play** on any unowned book with zero approval friction.

## Decision
1. Users authenticate against Audiobookshelf (`/login`) via `POST /api/auth/login`.
2. The BFF stores the listener's Audiobookshelf credentials in an encrypted `HttpOnly` cookie with `SameSite=Lax` and a 400-day maximum age. When Audiobookshelf rotates the access token using the refresh token, AudioStream renews the cookie. Legacy sessions without a refresh token receive a renewed cookie on authenticated activity while their access token remains valid.
3. The BFF maintains a single internal **Spokarr admin session** using the installation’s `spokarrAdminUser` and `spokarrAdminPass` secrets to execute catalog searches, submit requests, and auto-approve grabs on behalf of any authenticated ABS user.
4. Audiobookshelf library queries target the installation’s configured audiobook library (`absLibraryId`).

## Consequences
- Per-user listening history and "Continue Listening" stay cleanly separated in ABS.
- Zero Spokarr permission friction and no dual-cookie expiration for end users.
- The installation owner manages Spokarr service credentials in the owner console or `secrets.json`.
