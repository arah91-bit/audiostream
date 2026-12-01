# ADR-0001: Fastify BFF and React/Vite/Tailwind PWA Stack

- **Status:** Accepted
- **Date:** 2026-12-01

## Context
AudioStream needs a single, mobile-first web app (PWA) for iPhone Safari ("Add to Home Screen") and desktop/Android browsers, with a future Phase 2 path to an Android APK via Capacitor. It must proxy Audiobookshelf streams (with HTTP `Range` support for iOS `<audio>`), orchestrate Spokarr grabs over SSE, and serve static assets in one Docker container.

## Decision
Use **Node.js + TypeScript + Fastify** for the Backend-for-Frontend (BFF) on port `5058`, and **React + Vite + Tailwind CSS** for the PWA frontend, served at `https://books.arahub.org` behind Caddy.

## Consequences
- Shared TypeScript types between `server/` and `web/`.
- Single lightweight Docker image serving both `/api/*` and `web/dist`.
- `web/` can be wrapped directly by Capacitor in Phase 2 without rewriting UI or player logic.
