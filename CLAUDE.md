# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm install                # one-time deps (Node ≥20, ES modules)
npm start                  # node server.js — single process, port 3000
npm run dev                # node --watch server.js — restarts on file change
npm run tunnel             # cloudflared quick tunnel for HTTPS-on-device testing
```

No build step, no bundler, no test framework. The two HTML clients are hand-edited single files — do not introduce a build pipeline.

Smoke-checking the API:
```bash
curl localhost:3000/api/pois | jq length    # should be 10 on a fresh boot (seed)
```

Desktop testing without GPS / compass: append `?at=35.6595,139.7004` (fake fix) and/or `?hd=90` (fake heading) to `/`.

## Architecture

Three pieces, one process:

1. **`server.js`** — Express app. All `/api/*` routes plus two static page routes (`/` → glasses HUD, `/admin` → admin UI). The `mountCrud(collection, prefix, defaults)` factory generates GET/POST/PUT/DELETE for any top-level array in `data.json` (used for `pois`, `objectives`, `notes`). Settings has its own GET/PUT pair because it's an object, not a list. Server-generated IDs are always authoritative — a client-supplied `id` on POST is overwritten, not honoured.

2. **`lib/storage.js`** — Two `Store` instances over JSON files in `data/`:
   - `dataStore` (`data.json`) — Profiles (each with its own POIs, objectives, notes, settings) plus `activeProfileId`.
   - `briefStore` (`briefs.json`) — AI brief cache + cumulative token/cost totals. Shared across profiles.
   They're split so HUD brief-cache writes never contend with admin edits to trip data. Writes are atomic (`writeFile(tmp)` then `rename`) and serialised by an in-process promise-chain mutex per store. Use `store.update(d => { ...mutate d... })` for read-modify-write; `store.read()` for reads. `initStorage()` seeds defaults from `lib/seed-data.js` on first run and runs two one-shot migrations: v1→v2 wraps legacy `{pois,objectives,notes,settings}` into a single profile ("My Trip" for existing installs, "Trip 1" for brand-new installs); v2→v3 backfills `homeCurrency`/`tripCurrency` on every profile's settings (added when CONVERT became multi-currency). Both idempotent on `schemaVersion >= target`.

### Profiles (active-profile contract)

`data.json` is `{ schemaVersion: 3, activeProfileId, profiles: { [id]: { id, name, createdAt, pois, objectives, notes, settings } } }`. Every CRUD route (`/api/pois`, `/api/objectives`, `/api/notes`, `/api/settings`) reads/writes through the `getActive(d)` helper in `server.js`, so the route surface is unchanged — they all silently target whichever profile is active. `/api/profiles` (list/create/rename/delete) and `/api/active-profile` (get/put) manage the set. Deletes are blocked (409) if you target the active profile or the only remaining one — switch first. `/api/export` returns the active slice in legacy shape by default; `?full=1` returns the whole document (all profiles). `/api/import` auto-detects shape (legacy → into active; full v2 → replaces everything).

The HUD picks up phone-side profile switches via `ensureFreshProfile()` (called from every `openView()`): if `/api/active-profile` returns a different id than last seen, it calls `loadAll()`, clears `briefByKey`, and resets per-view paging/focus state. No polling — the worst-case staleness is "between view opens." Briefs stay global because they're cached by physical place name; trips don't need their own copies of the same Tokyo corner.

3. **`public/index.html` + `public/admin.html`** — Two self-contained HTML files (CSS + JS inline). No framework, no build, fetched directly. They share no JS; common behaviour is reimplemented in each.

### HUD navigation model (public/index.html)

The HUD is DPAD-only (arrow keys + Enter + Escape) targeting a 600×600 webview. Per Meta's docs, the Ray-Ban Display Neural Band / temple gestures translate to standard arrow keys + `Enter` (Select) + `Escape` (Back). Three coordinated systems:

- **Spatial focus** (`moveFocus(dir)`): finds the nearest visible `.focusable` in a direction using bounding-rect centres, scored `primary + cross*2` so aligned targets win. There is no tab order — focus geometry is the source of truth, so any rendered element with `.focusable` becomes navigable for free.
- **Back stack** (`backStack`, `openLayer`, `pushBack`, `goBack`): Escape pops. `openLayer(viewEl, {render, onClose})` hides the current layer, pushes a closer that restores prior visibility/focus/intercepts, then runs `render`. `openView(name)` is the menu-tile shortcut that calls `renderers[name]`. The keydown listener is **capture-phase** with `preventDefault` + `stopPropagation` — important on the glasses webview, which otherwise also performs a system-level back navigation that can exit the app. A single history sentinel is pushed at boot and re-pushed on every `popstate` as a buffer against any OS-side back nav we can't intercept; `popstate` itself never touches `backStack`. Note: BRIEF's scale-picker→brief transition manually `pushBack`s a closer that returns to the picker (it's a sub-state inside one `.view`, not a separate layer).
- **DPAD intercept** (`dpadIntercept.{up,down,left,right}`): a view can install per-direction handlers that claim arrow keys *before* spatial nav runs (used by NEARBY/OBJECTIVES/NOTES + CONVERT's currency picker for paging, BRIEF for content scroll). Intercepts return `true` to consume the key. `openLayer` saves/restores them so nested views don't leak intercepts back to the parent.

Renderers live on the `renderers` object keyed by view name. Most views are list-driven and re-render on data/GPS change. Live-updating views (`nearby`, `home`, `compass`) re-call their renderer from `onHeadingChange` / the geolocation `watchPosition` callback when visible. Bearing arrows in any view use the shared `updateArrows()` helper, which rotates every `.arrow[data-brg]` to `(bearing - heading)`.

**NEARBY has two sub-modes** controlled by the module-level `nearbyMode` variable (`'list' | 'ar'`, resets to `'list'` on each open). The 🥽 AR / 📋 List toolbar button flips between them via the `'nearby-toggle'` action. AR mode (`renderers.nearbyAR`) absolutely-positions POI cards inside `#ar-cone` based on relative bearing within a ±45° FOV, scales size by `sqrt(200/dist)` (clamped 10–28 px), stages cards in three vertical lanes by distance bucket, and auto-tracks focus onto whichever POI is nearest the centerline. L/R are consumed in AR mode so spatial nav doesn't fight the auto-track; Up moves to the toolbar.

**BRIEF is a two-step picker** before any API call: scale picker (block / neighborhood / city) → brief view with 5 category pills (Overview / History / Cool Places / Dining / Shopping / News). Picks reset on each open. The client keeps a `briefByKey` cache so re-tapping an already-seen category swaps instantly without hitting the server.

### Brief generation chain

`POST /api/brief` is the only non-CRUD route with interesting logic:

1. `settings.enableBriefs` gate (403 if off) and `briefingsAvailable()` check (503 if no `ANTHROPIC_API_KEY`).
2. `lib/geocode.js → reverseGeocode(lat, lng)` returns `{ placeName, city, region, country, countryCode, scale }` where `scale` is `spot|block|neighborhood|district`. It fires two Google calls in parallel — Geocoding API (for the admin components) and Places Nearby `rankby=distance&type=establishment` (for a POI name). If the nearest establishment is within 30 m, that name wins and scale is `spot`; otherwise scale comes from walking the Geocoding result types narrowest→broadest. Requires `GOOGLE_MAPS_API_KEY`. Cost is ~$0.04 per fresh brief beyond the free tier.
3. Cache key shape varies by scale to avoid regenerating the same city brief per corner:
   - `block`        → `${placeName}|block|${category}`
   - `neighborhood` → `${city}|neighborhood|${category}`
   - `city`         → `${city}|city|${category}`
   Hits served if `expiresAt > now` and `force !== true`. TTL is 24h, except `category === 'news'` which uses 1h so news stays fresh.
4. `lib/anthropic.js → generateBrief(...)` calls `claude-haiku-4-5` Messages API with the `web_search_20250305` tool (max 3 uses). System prompt is intentionally short (well under Haiku's cache minimum — no prompt caching) and explicitly forbids "I'll search…/Let me look up…" narration. Calls are serialised by a promise-chain limit so there's never more than one Anthropic request in flight. **Text extraction keeps only the blocks after the *last* `server_tool_use`/`web_search_tool_result`** — text between searches is the model narrating, which we drop. Citations are still walked across all text blocks. Tail blocks are joined with empty string (not `\n\n`) because citation-enabled responses split each cited span into its own block with native spacing/punctuation; any separator we add breaks sentences. A defensive regex stripper handles leftover narration that slips past the system prompt.
5. The new brief is appended to `briefStore.briefs`, expired entries are pruned in the same write, and `briefStore.totals` accumulates `briefCount / inputTokens / outputTokens / searches` for the STATS view and admin Briefs tab.

If you change the model, the system prompt, or the tool config, also bump the cache-key shape — old cached briefs won't reflect the new behaviour otherwise.

## Configuration

| Env var | Effect |
|---|---|
| `ANTHROPIC_API_KEY` | Enables `/api/brief`. Without it, the HUD's BRIEF tile shows a friendly error and every other view works. |
| `GOOGLE_MAPS_API_KEY` | Required for `/api/brief` (Geocoding API + Places API New). Without it the BRIEF tile errors but the rest of the HUD works. |
| `AUTH_PASSWORD_HASH` / `SESSION_SECRET` | Both together enable the web-form auth gate (`/login` → scrypt verify → 30-day HMAC-signed `jhud_sess` cookie). Unauthenticated HTML GETs are bounced to `/pair`, which shows a 6-char code and polls `/api/pair/poll`; the user enters password + code at `/login` on a phone to authenticate the glasses (which have no soft keyboard). Pair records live in-memory in `server.js` (10-min TTL, 1000-record cap) — safe only if the deployment runs with `max-instances=1` (single Node process). If either env var is unset, the middleware is a no-op and local dev stays passwordless. Generate the hash with `node scripts/hash-password.js 'mypass' >> .env`; format is `scrypt$N=…,r=…,p=…$saltB64$hashB64`. (Basic Auth was tried earlier and removed because the native browser dialog fought the Meta Ray-Ban Display Back gesture, exiting the web app.) |
| `PORT` | Server port (default 3000). |

`data/` is gitignored, declared as a Docker volume, and auto-created on first run.

## Deployment

The app is a single Node process with JSON files in `/app/data`. It runs anywhere that gives you Node ≥20 and a persistent volume. The repo ships a `Dockerfile` declaring `/app/data` as a volume; mount it on a persistent disk and you're done.

Hosts known to work: Google Cloud Run (with a GCS FUSE volume mounted at `/app/data`), Fly.io, Railway, Render, plain `docker run`. Whatever host you pick:

- **`max-instances=1` is required if you turn on the auth gate.** Pair records live in-memory; multiple instances can't share them. The atomic-write file mutex in `lib/storage.js` is also per-process, so multi-instance deployments would race on writes to `data.json`. If you need horizontal scale, swap the file store for a real DB first.
- **Sizing**: 1 vCPU / 512 MiB is plenty. `concurrency=20` is fine.
- **Persistence**: mount a disk/bucket at `/app/data`. Network-backed storage (GCS FUSE, EFS) is slower than local FS but the per-store mutex keeps the atomic-write pattern correct.

Example Cloud Run redeploy (substitute your own values):
```bash
gcloud run deploy <your-service> \
  --source=. \
  --region=<your-region> \
  --project=<your-gcp-project>
```

Pass `--project` explicitly rather than relying on the active gcloud config — `--source` deploy will pick up the wrong project otherwise. Env vars + volume mount stick across revisions; only re-pass them when changing.

Two gotchas worth not stepping on twice:

1. **`package-lock.json` must resolve against `registry.npmjs.org`.** If your local npm config defaults to a private/internal registry, Cloud Build (and most other build hosts) can't reach it. If a build fails with `npm error E401`, regenerate the lockfile: `rm -rf node_modules package-lock.json && npm install --registry=https://registry.npmjs.org`, then commit the new lockfile.
2. **Google Places API (New) is a separate API from "Places API" (legacy).** The legacy one is no longer accepting new traffic. If `/api/brief` returns 403 with `SERVICE_DISABLED`, enable "Places API (New)" on the project (the legacy "Places API" being enabled isn't enough). `lib/geocode.js` only talks to the new endpoint.

Store deployment credentials (any password hashes, session secrets) outside the repo, e.g. in your host's secret manager or a local file that's in `.gitignore`.

## Conventions worth keeping

- IDs are `<prefix>_<base36-timestamp><4-char-random>` from `genId()` in server.js. Don't switch to UUIDs — IDs appear in the admin UI and need to be human-skimmable.
- Glasses URL params `?at=` and `?hd=` are the only supported way to fake sensors. Don't add other dev backdoors to `/` — the page also runs on the device.
- HTML escaping in the HUD: anything interpolated into `innerHTML` must go through `esc()`. Renderers build markup with template strings, so this is easy to miss.
- The HUD must stay scroll-free at 600×600. Don't introduce content that overflows the viewport without an in-view pager.
- Launcher tile (plane+city icon) is `public/favicon.png` + `public/manifest.webmanifest`, both referenced from each HTML's `<head>`. Regenerate via `python3 scripts/favicon_generator.py --spec scripts/favicon-spec.json --out public/favicon.png` (script is vendored from Meta's starter, stdlib-only). Stay on PNG ≥ 128×128 — Meta's webview explicitly rejects SVG favicons, and the additive display treats `#000000` as transparent, so any visible art must be white-on-dark.
