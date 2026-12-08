# VRT Automation

A stateless Visual Regression Testing (VRT) service for WordPress sites, driven by the WordPress
plugin through a REST API. The screenshot and diff logic comes from the `Techops-Automation`
pipeline (`scripts/vrt.js`): Playwright with Chromium at 1440×900, animations frozen, full-page
PNG, pixelmatch diff, and thresholds of pass < 1% ≤ warn < 5% ≤ fail. The service is built around
four use cases:

| Use case | What it does |
|---|---|
| **Staging before → after** | Capture a baseline, do the work, capture again hours later, and diff the two. One cycle is stored |
| **Live before → after** | The same flow on production |
| **Staging vs Live** | Capture both environments now and diff staging against live |
| **Daily VRT** | Capture live daily and compare with a pinned reference. If that fails, compare with the last 3 trusted days, and raise an **alert** when every check differs. Keeps 7 days |

**Nothing is stored on this server.** Images and their metadata live in Cloudinary at
deterministic paths. Site data (URLs, page lists, basic-auth credentials) comes from WordPress
on every request.

📘 **API reference for the WordPress plugin: [`docs/API.md`](docs/API.md)**

---

## Quick start

```bash
cp .env.example .env            # set API_TOKEN and CLOUDINARY_URL
npm install
npx playwright install chromium # skip in Docker (image ships Chromium)
npm run dev                     # http://localhost:3000
npm test                        # unit + API tests (in-memory storage, fake browser)
npm run lint
```

To try it without Cloudinary, set `STORAGE_DRIVER=memory`. Images then live in RAM and are lost on restart.

```bash
curl -X POST 'http://localhost:3000/api/v1/vrt/before-after/staging/before?wait=true' \
  -H 'X-Automation-Token: <API_TOKEN>' -H 'Content-Type: application/json' \
  -d '{"site":{"site_id":"demo","staging_url":"https://example.com","urls":["/"]}}'
```

## Architecture

```
WordPress plugin ──HTTP──► Express (routes → validate (zod) → controllers)
                                        │ enqueue
                                        ▼
                                  JobQueue (in-process, concurrency cap, per-site locks, TTL)
                                        │
             ┌──────────────────────────┼─────────────────────────┐
             ▼                          ▼                         ▼
     BeforeAfterService          CompareService             DailyService
             └─────────────┬────────────┴───────────┬─────────────┘
                           ▼                        ▼
                 ScreenshotService           compareImages()
                 (Playwright, shared          (pixelmatch +
                  browser, ctx per page)       classify)
                           │
                           ▼
                  Storage provider ──► Cloudinary  (MemoryStorage for tests)
                                        │
   WebhookService ◄── job finished ─────┘   POST callback_url (HMAC-signed, retried)
```

```
src/
  server.js                      process bootstrap, graceful shutdown
  app.js                         composition root (DI container) + express app
  config/index.js                env parsing & validation (zod), the only reader of process.env
  lib/                           logger (pino), typed errors, response envelope
  middleware/                    auth (timing-safe token), validate, error handler
  validators/vrt.schemas.js      request schemas
  routes/index.js                /api/v1 routes
  controllers/vrt.controller.js  HTTP ↔ service mapping, async/sync job dispatch
  jobs/jobQueue.js               queue, locks, progress, TTL, webhook trigger
  services/
    browser/screenshot.service.js
    diff/compare.service.js
    storage/{keys,cloudinary.storage,memory.storage,index}.js
    vrt/{common,beforeAfter.service,compare.service,daily.service}.js
    webhook/webhook.service.js
  utils/                         url/slug helpers, bounded concurrency, dates
tests/                           node:test suites (no network, no browser)
docs/API.md                      plugin-facing API reference
```

### Design decisions

- **Stateless by construction.** Each image's Cloudinary `public_id` is derived from
  `site_id / use-case / env / phase / slug(path)`. *After* finds *before* there, and daily finds
  its reference and history there. Per-image metadata (status, diff %, page URL, capture time)
  is stored as Cloudinary context, so every `GET` endpoint rebuilds results from storage.
- **Async jobs, three delivery modes.** The API returns `202` + `job_id`. The result arrives
  through a signed callback, by polling `GET /jobs/:id`, or by holding the request with
  `?wait=true`.
- **Safe concurrency.** One shared Chromium process, a fresh browser context per page, a global
  job cap, and a page cap per job. Lock keys keep two jobs from writing the same site and use
  case at the same time.
- **Failure isolation.** A failing page doesn't fail its job. In a daily batch, a failing site
  doesn't fail the batch. Capture failures and HTTP ≥ 400 responses are reported as alerts.
- **Safe ordering.** A new *before* deletes the old cycle only after its own uploads succeed.
  An error page never becomes a daily baseline.
- **Swappable adapters.** Storage, browser, webhook and clock are all injected. Tests use in-memory
  storage and a fake browser.

### Scaling out

The service is stateless except for the in-memory job registry, which only holds transient run
status. Scale in this order:

1. **Vertically:** raise `MAX_CONCURRENT_JOBS` / `PAGE_CONCURRENCY`. Each Chromium page needs
   about 150–300 MB of RAM.
2. **Horizontally:** replace `JobQueue` with a Redis/BullMQ implementation that has the same
   `enqueue / get / list / waitFor / drain` surface. Then run API pods and worker pods separately.
   No other code changes.

## Deployment

Docker image based on `mcr.microsoft.com/playwright:v1.59.1-jammy`. Keep this tag in step with the
`playwright` version in `package.json`. The container runs as the unprivileged user, has a built-in
`HEALTHCHECK`, and drains running jobs on `SIGTERM`. A `render.yaml` is included. Set `API_TOKEN`
and `CLOUDINARY_URL` as secrets.

| Endpoint | Purpose |
|---|---|
| `GET /health` | liveness |
| `GET /ready` | readiness (Cloudinary ping + queue stats) |

All configuration options are listed and documented in [`.env.example`](.env.example).
