# Travel HUD for Meta Ray-Ban Display

A self-hosted heads-up display for the **Meta Ray-Ban Display** glasses. Walk around a new city, glance up, and see your saved spots floating at their true bearing, distance, and direction. Tick off objectives, read pinned notes, convert currencies, and (optionally) get an AI-written briefing about wherever you're standing.

It runs as a single Node process backed by JSON files. No build step, no framework, no database. Clone, `npm install`, `npm start` — you're up.

> **Heads-up:** this project consumes Meta's public **Ray-Ban Display Web App** surface and assumes you've read their developer docs (link below). It is not affiliated with or endorsed by Meta. You don't need the hardware to develop — the HUD runs in any browser at 600×600 with keyboard input.

---

## Table of contents

- [What it does](#what-it-does)
- [Hardware & platform — read this first](#hardware--platform--read-this-first)
- [60-second quick start](#60-second-quick-start)
- [What you need, what's optional](#what-you-need-whats-optional)
- [What works without any API keys](#what-works-without-any-api-keys)
- [Concepts: profiles, POIs, objectives, notes](#concepts-profiles-pois-objectives-notes)
- [Using the HUD](#using-the-hud)
- [Using the admin UI](#using-the-admin-ui)
- [How it works under the hood](#how-it-works-under-the-hood)
  - [Sensors and browser APIs](#sensors-and-browser-apis)
  - [Storage model](#storage-model)
  - [Brief generation](#brief-generation)
  - [Optional authentication](#optional-authentication)
- [Deployment](#deployment)
- [Letting Claude Code deploy or modify it for you](#letting-claude-code-deploy-or-modify-it-for-you)
- [Troubleshooting](#troubleshooting)
- [Repo layout](#repo-layout)
- [License & acknowledgements](#license--acknowledgements)

---

## What it does

Five tiles, all keyboard-driven (DPAD on the glasses, arrow keys + Enter + Escape everywhere else):

- **NEARBY** — your saved points of interest, sorted by distance, with bearing arrows that rotate as you turn your head. Toggle into a lightweight AR mode that places POI cards at their true bearing inside the display's forward cone.
- **OBJECTIVES** — a paged checklist for the trip. Tick items off as you go.
- **NOTES** — paged reference notes (hotel address, emergency phrases, transit info). Pinned notes float to the top.
- **CONVERT** — currency converter with live rates and a disk cache. Defaults to *trip currency → home currency*.
- **BRIEF** *(optional, key-gated)* — "Where am I?" AI briefings at three scales (this block / this neighborhood / this city), with category lenses (Overview, History, Cool Places, Dining, Shopping, News).

Plus an admin UI at `/admin` for entering data on your phone or laptop.

---

## Hardware & platform — read this first

This app is built for **Meta Ray-Ban Display**: smart glasses with a small color display in the right lens and a **Neural Band** wristband for DPAD-style input. Web apps for these glasses render in a **600×600 webview** with input mapped to arrow keys + Enter + Escape.

**Before forking or deploying, read Meta's official docs:**

- Meta Horizon developer hub for Ray-Ban Display: <https://developers.meta.com/horizon/develop/ray-ban-display>
- Under that hub, find the **Web Apps** section. It documents:
  - The 600×600 viewport requirement
  - Gesture → key mappings (Neural Band swipe → arrow keys, pinch → Enter, Back → Escape)
  - Supported browser APIs (geolocation, deviceorientation, etc.)
  - How to register your URL as a launchable web app via the companion phone app
  - The **additive display constraint**: `#000000` renders as transparent on the display, so visible art must be light-on-dark. This is why every color in this app is `>= #1a1a1a` or brighter.
  - The Back gesture's quirks (`Escape` keydown plus a system-level back navigation that can exit the app — this repo's HUD installs a capture-phase handler + history sentinel to fight that, see `CLAUDE.md` for details)

**You don't need the hardware to develop.** The HUD is a normal web app — open `http://localhost:3000/?at=35.66,139.70&hd=90` in any browser and use the arrow keys. Most of the time you'll only need the glasses to validate the look on the actual display.

---

## 60-second quick start

```bash
git clone https://github.com/leestar/meta-rayban-display-travel-hud.git
cd meta-rayban-display-travel-hud
npm install
cp .env.example .env       # leave keys blank for free mode
npm start
```

Then:

- **Admin UI**: <http://localhost:3000/admin> — add POIs, objectives, notes, switch profiles.
- **HUD**: <http://localhost:3000/> — use arrow keys + Enter + Escape. Add `?at=LAT,LNG&hd=HEADING` to fake sensors (e.g. `?at=35.6595,139.7004&hd=90` for Shibuya facing east).

First run seeds 10 sample Tokyo POIs, 5 objectives, 3 notes so the HUD has something to show. Wipe them in `/admin` once you're ready to enter your own data.

---

## What you need, what's optional

| Thing | Required? | Cost | Why |
|---|---|---|---|
| Node.js ≥ 20 | yes | free | Runs the server |
| A Meta Ray-Ban Display + Neural Band | optional | retail | Without them, develop in any browser |
| Anthropic API key | optional | usage-based | BRIEF tile only |
| Google Maps API key (Geocoding API + Places API New) | optional | small free tier | BRIEF tile only — resolves your GPS into a place name |
| `cloudflared` | optional | free | HTTPS tunnel so the glasses can reach your laptop |
| Docker / a cloud host | optional | varies | For self-hosting |

Get them at: [console.anthropic.com](https://console.anthropic.com/) · [console.cloud.google.com](https://console.cloud.google.com/apis/credentials) · `brew install cloudflared`

---

## What works without any API keys

Everything except the BRIEF tile is fully functional in **free mode** (no signups, no keys):

| Feature | How |
|---|---|
| NEARBY (list + AR) | Local POI data + browser geolocation + device orientation. Pure math, no network. |
| OBJECTIVES, NOTES | Local JSON storage. |
| CONVERT | Pulls free FX rates from `open.er-api.com` (no key, no auth) once on startup, then caches to disk for 12 hours. If the rate fetch ever fails, the converter still runs on the cached rates; on cold start with no network, it shows "rates unavailable" but the calculator itself still works. |
| COMPASS, HOME, TODAY | Browser APIs only. |
| Admin UI (`/admin`) | Full CRUD, JSON import/export, profile switching. |
| Optional auth gate | Self-contained — scrypt + HMAC, no external service. |

The **BRIEF** tile needs both `ANTHROPIC_API_KEY` and `GOOGLE_MAPS_API_KEY` set. Without either, it shows a friendly "API key not set" message and the rest of the HUD keeps working.

---

## Concepts: profiles, POIs, objectives, notes

### Profiles

A **profile** is a complete trip dataset: its own POIs, objectives, notes, and settings. The HUD reads from the **active profile** at all times. Switch profiles in the admin UI to swap between, say, "Japan 2026" and "Iceland 2027" without rewriting any data.

Brief cache is intentionally shared across profiles — if you visit Tokyo twice on two different trips, you reuse the same cached neighborhood briefs.

### POIs (Points of Interest)

A pinned location. Fields:

| Field | Notes |
|---|---|
| `name` | Required. Shown on the HUD. |
| `nameJa` | Optional secondary name (Japanese in the original use case, but any locale works). |
| `category` | One of: `dining`, `activity`, `shopping`, `temple`, `nightlife`, `transport`, `lodging`, `other`. |
| `lat`, `lng` | Required. WGS84 decimal degrees. |
| `notes` | Optional. Shown in POI detail. |
| `visited` | Boolean; toggleable from the glasses. |
| `order` | Optional. Used for custom sort when GPS is unavailable. |

### Objectives

A trip checklist. Fields: `text`, `completed`, `order`. Tap on the HUD to toggle.

### Notes

Free-form reference notes. Fields: `title`, `content`, `pinned`, `order`. Pinned notes float to the top of the HUD list.

### Settings (per profile)

| Field | Default | Effect |
|---|---|---|
| `homeCurrency` | `USD` | CONVERT's target currency by default |
| `tripCurrency` | `JPY` | CONVERT's source currency by default |
| `tripStartDate`, `tripEndDate` | empty | Used for the "Day X / N" chip in the header |
| `homeLabel` | empty | Display name for your home base / hotel |
| `homeLat`, `homeLng` | empty | Anchor for HOME tile distance/bearing |
| `enableBriefs` | `false` | Master switch for the BRIEF tile (server keys also required) |

---

## Using the HUD

### Controls

The Neural Band's gestures map 1:1 to standard keys, so you can develop with a keyboard:

| Glasses gesture | Key | What it does |
|---|---|---|
| Swipe up / down / left / right | Arrow keys | Move focus, or page lists, or scroll text |
| Pinch (Select) | Enter | Activate the focused element |
| Back | Escape | Pop back to the previous screen |

Spatial focus is geometry-based — there's no tab order, so any rendered `.focusable` element is automatically navigable.

### Tiles

- **NEARBY** — Up to 4 POIs per page, sorted by distance. Each card shows the name, distance, category, and an arrow rotated to the POI's bearing relative to your heading. **🥽 button toggles AR mode**: POI cards are placed at their true bearing inside a forward cone matching the display's FOV; closer POIs render larger. When the centerline aims within ±3° of a POI, that card brightens — walk forward and you reach it. The **Max** chip caps the visible count (3 / 5 / 7 / 10 / 15 / 20 / ∞) so the AR view doesn't get cluttered in a busy area.
- **OBJECTIVES** — Paged checklist. Enter toggles the focused item. Left/Right pages.
- **NOTES** — Paged list of note titles. Enter opens a full reader; Up/Down scrolls the body.
- **CONVERT** — Numeric pad. The chips above let you swap source/target currency (any pair you've enabled in settings). The swap (⇄) button reverses direction.
- **BRIEF** — Two-step picker:
  1. Choose a **scale**: *Immediate surroundings* (block), *Neighborhood*, or *City*.
  2. Read the generated brief. Switch lenses by tapping the category pills (**Overview / History / Cool Places / Dining / Shopping / News**). Results are cached both client-side (instant retap) and server-side (24h for most, 1h for News).

### Developing without the hardware

Append URL params to fake sensor input:

| Param | Effect |
|---|---|
| `?at=LAT,LNG` | Fake a GPS fix. E.g. `?at=35.6595,139.7004` (Shibuya). |
| `?hd=DEG` | Fake a compass heading, 0–359 (0 = North). E.g. `?hd=90` (East). |

Combine: `http://localhost:3000/?at=35.6595,139.7004&hd=45`.

### Testing on the glasses

The glasses webview needs HTTPS for `geolocation` and `deviceorientation`. The simplest path is a Cloudflare quick tunnel:

```bash
# one-time install
brew install cloudflared          # macOS
# or: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/

# terminal 1
npm start

# terminal 2
npm run tunnel
# → copy the https://something.trycloudflare.com URL it prints
```

Register that URL as your web app in the Meta companion phone app per Meta's docs, then launch from the glasses. The tunnel URL changes every restart.

---

## Using the admin UI

Open `/admin` on your phone or laptop. Six tabs:

| Tab | What you do |
|---|---|
| **POIs** | Create / edit / delete POIs. Each form has a "📍 Use my location" shortcut. Bulk-import a JSON array (format below). |
| **Objectives** | Create / edit / delete / reorder. Bulk-import a JSON array. |
| **Notes** | Create / edit / delete / reorder / pin. Bulk-import a JSON array. |
| **Briefs** | View cached AI briefs, token totals, estimated cost. Invalidate individual briefs or clear the cache. |
| **Profiles** | Create (optionally duplicating an existing profile), rename, switch active, delete (blocked if active or last remaining). |
| **Settings** | Home/trip currency, trip dates, home base coords, enable AI briefings, export/import. |

### Bulk JSON import formats

POIs:
```json
[
  {"name":"Ichiran Shibuya","nameJa":"一蘭 渋谷店","category":"dining","lat":35.6595,"lng":139.7004,"notes":"Cash only. Order extra noodles.","visited":false},
  {"name":"Senso-ji","nameJa":"浅草寺","category":"temple","lat":35.7148,"lng":139.7967}
]
```

Objectives:
```json
[
  {"text":"Get a Suica card","completed":false},
  {"text":"Try conveyor-belt sushi","completed":false}
]
```

Notes:
```json
[
  {"title":"Hotel","content":"Tokyo Inn, room 1407, tel 03-xxxx-xxxx","pinned":true},
  {"title":"Emergency phrases","content":"助けて (tasukete) — help"}
]
```

### Export / backup

Settings tab → **Export profile** (just the active profile, legacy shape) or **Export all profiles** (full document with every profile and the activeProfileId). **Import from file** auto-detects the shape:
- A legacy export (just `{pois, objectives, notes, settings}`) imports into the *current* profile.
- A full export with `profiles{}` replaces the whole document.

The `data/` directory is also safe to copy directly.

### Switching profiles

Profiles tab → click **Switch** on a non-active profile. The HUD picks up the change the next time you open a view (no polling — staleness is bounded by your view-open frequency).

---

## How it works under the hood

### Architecture

Three pieces, one process:

- **`server.js`** — Express app. Static page routes for `/` (HUD) and `/admin`, plus `/api/*` CRUD for POIs, objectives, notes, settings, profiles, plus `/api/brief`, `/api/fx-rates`, and (optionally) `/login` + `/pair` + `/api/pair/poll`.
- **`lib/storage.js`** — Two atomic-write JSON stores (`data.json`, `briefs.json`) with a per-store in-process mutex. Writes go to a temp file and then rename — never a partial write.
- **`public/index.html` + `public/admin.html`** — Two self-contained HTML files. CSS + JS are inline. No bundler, no framework, no shared JS — each is independent.

### Sensors and browser APIs

The HUD is sensor-driven. There are only two:

- **`navigator.geolocation.watchPosition`** — continuous GPS. Updates are smoothed with an exponential moving average (α = 0.35) to fight indoor drift. The header dot shows fresh / stale / error.
- **`DeviceOrientationEvent`** (`deviceorientationabsolute` on Android, `webkitCompassHeading` on iOS) — compass heading. The HUD computes a gimbal-lock-free heading by projecting the device's rotation matrix onto the horizontal plane, then smooths it (α = 0.18) at ~1 Hz update rate. Arrows rotate to `(bearing − heading)`; AR card positions update in real time.

That's it. **No camera, no microphone, no SLAM.** The "AR" view is not computer vision — it's POI cards positioned by their true bearing inside a 2D view-cone strip. This is what makes it fast and platform-neutral: it works anywhere browser geolocation + deviceorientation work, including the Meta Ray-Ban Display.

URL overrides (`?at=`, `?hd=`) bypass the sensors for desktop development. They're the only intended dev backdoor — please don't add others, since the same page also runs on the device.

### Storage model

`data/` holds three JSON files (all gitignored, auto-created on first run):

- `data.json` — `{ schemaVersion, activeProfileId, profiles: { [id]: { id, name, createdAt, pois, objectives, notes, settings } } }`. Every CRUD route reads/writes only the active profile's slice. Two one-shot migrations run on boot (v1→v2 wraps legacy single-trip data into a profile; v2→v3 backfills currency fields) — both idempotent.
- `briefs.json` — AI brief cache + cumulative token/cost totals. Shared across profiles because briefs are keyed by physical place name, not by trip.
- `fx-rates.json` — Cached FX rates with a 12-hour TTL.

Writes are atomic (`writeFile(tmp)` → `rename`) and serialised by an in-process promise-chain mutex per file. If you scale to multiple instances, swap the file store for a real DB — the mutex is per-process only.

### Brief generation

`POST /api/brief` is the only non-CRUD route with interesting logic:

1. Gate on `settings.enableBriefs` (returns 403 if off) and `ANTHROPIC_API_KEY` presence (returns 503 if missing).
2. `lib/geocode.js → reverseGeocode(lat, lng)` calls Google Geocoding API + Places API (New) in parallel and returns `{ placeName, city, region, country, scale }` where `scale` is `spot | block | neighborhood | district`. If the nearest establishment is within 30 m, that name wins and scale becomes `spot`; otherwise scale comes from the Geocoding result types narrowest → broadest.
3. Cache key shape depends on scale, so the same city brief isn't regenerated per street corner:
   - `block` → `${placeName}|block|${category}`
   - `neighborhood` → `${city}|neighborhood|${category}`
   - `city` → `${city}|city|${category}`

   Hits served if `expiresAt > now`. TTL is 24h, except `news` which uses 1h.
4. `lib/anthropic.js → generateBrief(...)` calls **Claude Haiku 4.5** with the `web_search_20250305` tool (max 3 uses). Calls are serialised so there's never more than one in-flight Anthropic request.
5. The brief and updated cost totals are written to `briefs.json` in one atomic write. The STATS view and admin Briefs tab read those totals.

Cost per fresh brief is ~$0.04 beyond the free tier. Cached hits cost nothing.

### Optional authentication

If you don't want a password gate, leave `AUTH_PASSWORD_HASH` and `SESSION_SECRET` unset — the middleware is a no-op, all routes open. That's the right setup for local development.

For deployed instances, set both:

```bash
# generate a hash
node scripts/hash-password.js 'yourpassword'
# → scrypt$N=...,r=...,p=...$saltB64$hashB64
# put that whole string in AUTH_PASSWORD_HASH

# generate a session secret
openssl rand -hex 32
# put that in SESSION_SECRET
```

With both set, the flow becomes: the glasses hit `/`, get bounced to `/pair`, see a 6-character code. On your phone, open `/login`, enter password + code. The glasses' poller picks up the session and you're signed in for 30 days. Why this dance? The glasses have no soft keyboard, and Basic Auth dialogs were tried first but conflicted with the Meta Back gesture (the dialog ate the gesture and exited the app).

Pair records live in-memory in `server.js` (10-min TTL, 1000-record cap). This is only safe if the deployment runs with a **single instance** — see deployment notes.

---

## Deployment

The app is a single Node process with JSON files in `/app/data`. It runs anywhere with Node ≥20 and a persistent volume.

### Local with Docker

```bash
docker build -t travel-hud .
docker run -d \
  -p 3000:3000 \
  -v travel-hud-data:/app/data \
  --env-file .env \
  travel-hud
```

`/app/data` is declared as a Docker volume so your trip data survives image rebuilds.

### Google Cloud Run

```bash
gcloud run deploy <your-service> \
  --source=. \
  --region=<your-region> \
  --project=<your-gcp-project>
```

Then mount a GCS bucket at `/app/data` via the Cloud Run FUSE volume feature, and set `max-instances=1`, `concurrency=20`, sizing 1 vCPU / 512 MiB. Pass `--project` explicitly — `--source` deploy won't fall back to your default config.

**Two gotchas:**

1. `package-lock.json` must resolve against `registry.npmjs.org`. If your local npm config defaults to a private registry, Cloud Build can't reach it. Regenerate the lockfile with `rm -rf node_modules package-lock.json && npm install --registry=https://registry.npmjs.org`.
2. Google Places API (New) is a **separate API** from the legacy "Places API". If `/api/brief` returns 403 `SERVICE_DISABLED`, enable "Places API (New)" specifically — the legacy one isn't sufficient.

### Fly.io, Railway, Render, Cloudflare Containers, your VPS

Any Node-20 host with a persistent disk works. Mount the disk at `/app/data`. Same `.env` vars apply. **If you turn on the auth gate, configure `max-instances=1`** — pair records and the file-store mutex are both per-process.

---

## Letting Claude Code deploy or modify it for you

If you have [Claude Code](https://claude.com/code) installed, the repo ships with a `CLAUDE.md` that gives Claude full architectural context automatically. You can `cd` into the cloned repo and just say:

> "Deploy this to Fly.io. I'm logged in to flyctl."

or:

> "Add a Maps tile that opens a static map centered on the active POI."

Claude will read `CLAUDE.md`, follow the existing conventions, and run any commands it needs. This is the fastest way to get the HUD onto a real host or to fork it for a different use case.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| BRIEF says "API key not set" | Set `ANTHROPIC_API_KEY` in `.env` and restart. |
| BRIEF returns HTTP 500 | `GOOGLE_MAPS_API_KEY` is unset, or you have legacy "Places API" enabled instead of "Places API (New)". Enable the new one specifically on your GCP project. |
| CONVERT shows "rates unavailable" | First boot couldn't reach `open.er-api.com`. Restart with internet — rates cache for 12 hours after first success. |
| Compass arrows don't rotate | Browser likely denied `deviceorientation` permission. On iOS, this requires HTTPS + a user gesture. Use `?hd=90` to fake it for desktop testing. |
| Glasses can't reach localhost | Use `npm run tunnel` for an HTTPS tunnel (`cloudflared`). |
| Back gesture exits the app instead of going back | Known limitation of the Meta webview at the menu root — the HUD installs a capture-phase handler and history sentinel that catch most cases, but the OS-side back nav can still escape. See `CLAUDE.md` for the full story. |
| `/admin` looks broken on a small phone | The admin is built for a tablet-ish width. Most things work on a phone but a few forms wrap awkwardly. Rotate landscape if needed. |

---

## Repo layout

```
server.js              Express app, all /api routes, optional auth gate
lib/storage.js         Atomic JSON store (tmp + rename, write mutex)
lib/seed-data.js       First-run sample data (Tokyo POIs, generic objectives/notes)
lib/geocode.js         Google Geocoding + Places API (New) wrapper
lib/anthropic.js       Brief generation (Claude Haiku 4.5 + web_search tool)
lib/fx-rates.js        Free FX rate fetch + disk cache
public/index.html      The HUD — single-file, no framework
public/admin.html      Admin UI — single-file
public/login.html      Optional login page (only used if auth enabled)
public/pair.html       Optional pairing screen for glasses
public/favicon.png     Launcher tile (light-on-dark; #000 renders transparent)
public/manifest.webmanifest
scripts/hash-password.js     Generate AUTH_PASSWORD_HASH values
scripts/favicon_generator.py Regenerate favicon.png (stdlib-only Python)
data/                  Runtime JSON state (gitignored, auto-created)
Dockerfile             Production container — single Node process
CLAUDE.md              Architecture reference. Read this before modifying.
```

---

## License & acknowledgements

MIT — see [`LICENSE`](./LICENSE).

This project depends on:

- The **Meta Ray-Ban Display Web App** runtime (read their docs at <https://developers.meta.com/horizon/develop/ray-ban-display>).
- **Anthropic Claude Haiku** for the optional location briefings (<https://console.anthropic.com/>).
- **Google Maps Platform** (Geocoding + Places API New) for the optional reverse-geocode step.
- **open.er-api.com** for free FX rates (no signup, no key).

Not affiliated with Meta or Anthropic. PRs and forks welcome.
