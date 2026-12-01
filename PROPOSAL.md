# AudioStream — Unified On-Demand Audiobook Web App (Proposal)

## Goal
A single, mobile-first PWA ("Nuvio for Audiobooks") that unifies **discovery/requests** (Spokarr) and **listening/progress sync** (Audiobookshelf) into one low-friction interface for non-tech users.

Users log in with their existing **Audiobookshelf** credentials, search any book, click **Play**, watch a brief live progress indicator (`Searching` → `Downloading X%` → `Importing` → `Playing`), and listen immediately—with all progress, chapters, and "Continue Listening" synced to Audiobookshelf.

---

## Phase 1 Scope: Web App (PWA)
* **Targets:** iPhone Safari ("Add to Home Screen"), Android/Desktop browsers.
* **Out of scope for Phase 1:** Android APK & offline file downloads (Phase 2, via Capacitor wrapping this same web app).

---

## Architecture

### Existing Services Used (on `media-network`)
| Role | Service | Notes |
| --- | --- | --- |
| User auth, library, playback, progress sync | **Audiobookshelf** (`http://audiobookshelf:80`) | Source of truth for users, `libraryItemId`, chapters, and timestamps |
| Catalog search, requests, grab & import | **Spokarr** (`http://spokarr:5057`) | Audible catalog search, edition/narrator selection, Prowlarr + qBit/SAB orchestration |
| Reverse proxy & TLS | **Caddy** (`/srv/docker/Caddyfile`) | Public HTTPS endpoint (e.g. `listen.arahub.org` or `books.arahub.org`) |

### New Service: `audiostream` (`/srv/docker/audiostream`)
1. **Backend-for-Frontend (BFF)** — Node.js / TypeScript (Fastify or Express) or Python (FastAPI):
   * **Auth proxy:** Authenticates against Audiobookshelf (`/login`), issues an HTTP-only session cookie / JWT holding the user's ABS token.
   * **Unified Search:** Queries ABS (`/api/libraries/:id/search`) and Spokarr/Audible in parallel; deduplicates results and flags each book as **In Library** (instant play) or **Available to Grab** (on-demand).
   * **On-Demand Play Orchestrator:**
     1. User clicks **Play** on an unowned book.
     2. Backend triggers Spokarr request/grab (or auto-approves if user has permission).
     3. Polls Spokarr/download client status and streams live state to the browser via **SSE** (`GET /api/jobs/:id/events`):
        * `searching` → `downloading` (with `%` progress) → `importing` → `ready` (with `libraryItemId`).
     4. Frontend automatically transitions into the audio player once `ready`.
   * **Playback & Progress Sync:** Proxies ABS audio stream + listening session updates (`/api/items/:id/play`, `/api/session/:id/sync`) so ABS stays the single source of truth.

2. **Frontend (PWA)** — React / Vite + Tailwind (or SvelteKit):
   * **Home:** "Continue Listening" + Recently Added (from ABS) + Discover rows (from Spokarr/Audible).
   * **Search:** Unified instant search with cover art, narrator, duration, and "In Library" badge.
   * **Book Detail / Player:**
     * If in library → plays immediately.
     * If not in library → shows live progress pill/modal (`Searching...` → `Downloading 45%...` → `Importing...`) and auto-starts playback when ready.
   * **Persistent Mini-Player + Full Player:** Chapter list, 15s/30s skip, playback speed (`1.0x`–`2.5x`), sleep timer, and iOS/Android lock-screen controls (`navigator.mediaSession`).

---

## Deployment Plan (`/srv/docker`)
* Project root: `/srv/docker/audiostream/`
* Add `audiostream` service to `/srv/docker/docker-compose.yml` on `media-network` (e.g., port `5058:5058`).
* Add reverse proxy block in `/srv/docker/Caddyfile`.

---

## Open Decisions Before Coding
1. **Stack preference:** Node/TypeScript (matches Spokarr & ABS) or Python/FastAPI?
2. **Permissions for non-tech users:** Should clicking Play on an unowned book auto-download for all users, or respect Spokarr's `autoApprove` permission?
3. **Subdomain:** e.g., `listen.arahub.org` or `stream.arahub.org`?

---

## Phase 2 (Later): Android APK & Offline Downloads
* Wrap the Phase 1 web app with **Capacitor** to build an Android `.apk`.
* Add native background audio + local `.m4b` download storage (from ABS `/api/items/:id/file/:ino`) with offline timestamp queueing back to ABS when reconnected.
