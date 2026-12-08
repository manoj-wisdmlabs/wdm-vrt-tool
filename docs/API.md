# VRT Automation — API Reference (for the WordPress plugin)

Version: **v1** · Base path: `/api/v1` · Content type: `application/json`

This service only takes screenshots, diffs them and stores the images on **Cloudinary**.
It keeps **no database and no files**: the WordPress plugin owns site data (URLs, page lists,
credentials) and sends it with every request; every image and its metadata lives in Cloudinary
at a predictable path. All results can be read back at any time through the `GET` endpoints.

---

## Contents

1. [Use cases at a glance](#1-use-cases-at-a-glance)
2. [Authentication](#2-authentication)
3. [Conventions](#3-conventions)
4. [Shared objects](#4-shared-objects)
5. [Before / After](#5-before--after-staging-or-live)
6. [Staging vs Live](#6-staging-vs-live)
7. [Daily VRT](#7-daily-vrt-monitoring)
8. [Jobs](#8-jobs)
9. [Site purge & health](#9-site-purge--health)
10. [Callbacks (webhooks)](#10-callbacks-webhooks)
11. [Status values](#11-status-values)
12. [Error codes](#12-error-codes)
13. [Cloudinary storage layout](#13-cloudinary-storage-layout)
14. [WordPress integration recipes](#14-wordpress-integration-recipes)
15. [Limits](#15-limits)

---

## 1. Use cases at a glance

| Use case | Start a run | Read stored result | Stored copies |
|---|---|---|---|
| Staging before/after | `POST /vrt/before-after/staging/before`, later `POST /vrt/before-after/staging/after` | `GET /vrt/before-after/staging/{site_id}` | 1 cycle (a new *before* replaces it) |
| Live before/after | `POST /vrt/before-after/live/before`, later `POST /vrt/before-after/live/after` | `GET /vrt/before-after/live/{site_id}` | 1 cycle |
| Staging vs Live | `POST /vrt/compare` | `GET /vrt/compare/{site_id}` | 1 run |
| Daily VRT (live) | `POST /vrt/daily` (once a day, e.g. WP-Cron) | `GET /vrt/daily/{site_id}` | Last **7 days** + pinned reference |

The **before** and **after** phases are separate calls that can be hours apart. Take *before*,
do your work, then call *after*. *After* finds *before* in Cloudinary by itself.

---

## 2. Authentication

Every `/api/v1/*` request must send the shared token in **one** of these headers:

```
X-Automation-Token: <API_TOKEN>
Authorization: Bearer <API_TOKEN>
```

A missing or wrong token returns `401 UNAUTHORIZED`. `/health` and `/ready` do not need a token.
The same token is used to sign callbacks (see [§10](#10-callbacks-webhooks)).

---

## 3. Conventions

### 3.1 Response envelope

Success:

```json
{ "success": true, "data": { ... }, "request_id": "8e0c…" }
```

Error:

```json
{
  "success": false,
  "error": { "code": "VALIDATION_ERROR", "message": "Invalid request body", "details": [ { "path": "body.site.urls", "message": "..." } ] },
  "request_id": "8e0c…"
}
```

Branch on `error.code`, not on `message`. Every response has an `X-Request-Id` header. You can
send your own `X-Request-Id` and it will be echoed back, which helps when tracing logs.

### 3.2 Asynchronous runs

Screenshot runs (`before`, `after`, `compare`, `daily`) take from seconds to minutes. They run as **jobs**.
You get the outcome in one of three ways:

| Mode | How | Response |
|---|---|---|
| **Callback** (recommended) | include `callback_url` in the body | `202` now; the full result is POSTed to your URL when the job finishes |
| **Polling** | omit `wait` | `202` + `job_id` (plus a `Location: /api/v1/jobs/{id}` header). Poll `GET /jobs/{job_id}` |
| **Synchronous** | add `?wait=true` | Request is held until the job finishes. You get `200` with the full job. If it takes longer than `SYNC_WAIT_TIMEOUT_SEC` (default 300s), you get `202` and fall back to polling |

With `?wait=true`, use a `timeout` above 300s in `wp_remote_post`. Use it for small URL sets or
manual "run now" buttons. Use callbacks for cron and bulk runs.

**HTTP 200/202 only means the request was accepted.** A job that failed comes back as `status: "failed"`
with an `error` object. Always check `data.status`.

### 3.3 Concurrency & locking

Jobs that touch the same storage area run **one after another**, never at the same time:
- `before` and `after` for the same `site_id` + env
- `compare` for the same `site_id`
- `daily` for the same `site_id`

If a second request arrives while one is running, it is queued. It is not rejected.

### 3.4 Identifiers

`site_id` is your stable key for a site. It is lower-cased, and any character outside `[a-z0-9_-]`
becomes `-`. It must be unique per site and must never change: it is the Cloudinary folder name.
**Recommended:** `wp-{post_id}` or the site's slug.

Pages are keyed by a **slug** derived from the path: `/` → `home`, `/about-us/` → `about-us`,
`/shop/?page=2` → `shop__page__2`. The same path always maps to the same slug. That is how *after*
finds the right *before*.

---

## 4. Shared objects

### 4.1 `site`

| Field | Type | Required | Notes |
|---|---|---|---|
| `site_id` | string\|number | ✅ | Storage namespace (see §3.4) |
| `post_id` | number\|string | – | Echoed back in jobs, results and alerts |
| `name` | string | – | Echoed back in daily alerts |
| `staging_url` | URL | per use case | e.g. `https://staging.example.com` |
| `live_url` | URL | per use case | e.g. `https://example.com` |
| `staging_auth` | `{username, password}` | – | HTTP Basic auth for protected staging |
| `live_auth` | `{username, password}` | – | HTTP Basic auth for live |
| `urls` | string[] | per endpoint | Paths (`/about/`) or absolute URLs. An absolute URL is reduced to its path, so the same list works on staging and live. Duplicates are removed. Max 200 |

### 4.2 `options` (all optional)

| Field | Type | Default | Notes |
|---|---|---|---|
| `viewport` | `{width, height}` | `1440×900` | 320–3840 × 320–2160 |
| `full_page` | boolean | `true` | Full-page capture (clipped at `MAX_SCREENSHOT_HEIGHT`, default 10 000 px) |
| `wait_ms` | integer | `2000` | Extra wait after load, before the capture |
| `hide_selectors` | string[] | `[]` | CSS selectors to hide (`visibility:hidden`) before the capture, e.g. cookie bars, sliders, live chat, dates |
| `thresholds` | `{pass, fail}` | `{1, 5}` | Diff % below `pass` = **pass**, from `pass` up to `fail` = **warn**, `fail` and above = **fail** |

Daily-only extras:

| Field | Type | Default | Notes |
|---|---|---|---|
| `alert_threshold` | number | `thresholds.fail` (5) | Diff % at or above which a page "does not match" |
| `history_depth` | integer 1–6 | `3` | Number of earlier trusted days to check before raising an alert |
| `auto_promote_reference` | boolean | `false` | When a page matches recent history but not the reference, make today's capture the new reference |

### 4.3 `image` (in every result)

```json
{
  "url": "https://res.cloudinary.com/<cloud>/image/upload/v1730012345/vrt/acme/before-after/staging/before/home.png",
  "thumbnail_url": "https://res.cloudinary.com/<cloud>/image/upload/c_limit,w_480/f_auto,q_auto/v1730012345/vrt/acme/…",
  "width": 1440,
  "height": 4210,
  "captured_at": "2026-10-27T09:14:03.120Z"
}
```

`url` is the full-resolution PNG and is versioned, so it is safe to cache. Use `thumbnail_url` in lists and grids.

### 4.4 How screenshots are taken

These rules match the TechOps pipeline:
- Headless Chromium, 1440×900 viewport, device scale 1.
- A `?nocache=<timestamp>` query is added to every URL.
- CSS animations and transitions are frozen, the caret is hidden, and reduced-motion is on.
- Waits for `domcontentloaded` and the `load` event, switches native `loading="lazy"` images and
  iframes to eager, then waits for network idle (max 10s, best effort).
- Scrolls the whole page in steps (`SCROLL_STEP_DELAY_MS`, default 250 ms per step) so JS
  lazy-loaders fire, returns to the top, and waits for network idle again (max 5s).
- Waits for web fonts, then until every visible `<img>` is loaded and decoded and CSS background
  images are fetched (max `IMAGE_WAIT_TIMEOUT_MS`, default 15s). If images are still missing, it
  scrolls and waits once more. Then it waits `wait_ms`.
- The number of visible images still not loaded (slow or broken) is stored in the image's
  Cloudinary context as `images_not_loaded` (`0` = complete capture).
- Each capture uses its own browser context, so cookies are never shared between pages or sites.
- A failed capture is retried `SCREENSHOT_RETRIES` times (default 1).

The diff uses pixelmatch with `threshold 0.1`, ignoring anti-aliasing. If the two images differ in
size, both are cropped to their common area and the result has `size_mismatch: true`.

---

## 5. Before / After (staging or live)

`{env}` is `staging` or `live`. Exactly **one cycle** is kept per site and env.

### 5.1 `POST /api/v1/vrt/before-after/{env}/before`

Captures the baseline. It **starts a new cycle**: the previous *after* and *diff* images are
deleted, and so is any *before* image from an older cycle.

Request:

```json
{
  "site": {
    "site_id": "wp-412",
    "post_id": 412,
    "name": "Acme Corp",
    "staging_url": "https://staging.acme.com",
    "staging_auth": { "username": "acme", "password": "s3cret" },
    "urls": ["/", "/about-us/", "/contact/", "/shop/?page=2"]
  },
  "options": { "hide_selectors": ["#cookie-banner", ".live-chat"] },
  "callback_url": "https://agency.example/wp-json/wdm-vrt/v1/callback"
}
```

`staging_url` is required for `staging` and `live_url` for `live`. `urls` is required.

Response `202`:

```json
{
  "success": true,
  "data": {
    "job_id": "2b7d0c1e-5d1f-4b8e-9a51-0b6a3f1d2c11",
    "type": "before_after.before",
    "status": "queued",
    "site_id": "wp-412",
    "post_id": 412,
    "env": "staging",
    "progress": { "completed": 0, "total": 0, "message": null },
    "created_at": "2026-10-27T09:14:00.000Z",
    "started_at": null,
    "finished_at": null,
    "duration_ms": null,
    "error": null
  },
  "request_id": "…"
}
```

The finished job's `result` looks like this:

```json
{
  "phase": "before",
  "env": "staging",
  "cycle_id": "2b7d0c1e-5d1f-4b8e-9a51-0b6a3f1d2c11",
  "base_url": "https://staging.acme.com",
  "summary": { "total": 4, "captured": 4, "error": 0 },
  "results": [
    {
      "path": "/about-us/",
      "slug": "about-us",
      "url": "https://staging.acme.com/about-us/",
      "status": "captured",
      "http_status": 200,
      "truncated": false,
      "before": { "url": "…", "thumbnail_url": "…", "width": 1440, "height": 3120, "captured_at": "…" }
    },
    { "path": "/contact/", "slug": "contact", "url": "…", "status": "error", "error": "page.goto: Timeout 30000ms exceeded" }
  ]
}
```

### 5.2 `POST /api/v1/vrt/before-after/{env}/after`

Captures the same pages again and compares each one with its stored *before*.

Request (`urls` is **optional**; if you leave it out, the pages captured in *before* are used):

```json
{
  "site": { "site_id": "wp-412", "post_id": 412, "staging_url": "https://staging.acme.com" },
  "callback_url": "https://agency.example/wp-json/wdm-vrt/v1/callback"
}
```

- `409 BEFORE_NOT_FOUND` comes back **immediately** (before any job is queued) when there is no *before* for this site and env.
- You can run *after* as often as you like. Each run replaces the previous *after* and *diff* and keeps *before*.

The finished job's `result` looks like this:

```json
{
  "phase": "after",
  "env": "staging",
  "cycle_id": "2b7d0c1e-…",
  "base_url": "https://staging.acme.com",
  "thresholds": { "pass": 1, "fail": 5 },
  "summary": { "total": 4, "pass": 2, "warn": 1, "fail": 1, "missing_before": 0, "error": 0 },
  "results": [
    {
      "path": "/about-us/",
      "slug": "about-us",
      "url": "https://staging.acme.com/about-us/",
      "status": "fail",
      "diff_percent": 7.42,
      "mismatch_pixels": 337912,
      "size_mismatch": true,
      "http_status": 200,
      "before": { "url": "…", "thumbnail_url": "…", "width": 1440, "height": 3120, "captured_at": "…" },
      "after":  { "url": "…", "thumbnail_url": "…", "width": 1440, "height": 3400, "captured_at": "…" },
      "diff":   { "url": "…", "thumbnail_url": "…", "width": 1440, "height": 3120, "captured_at": "…" }
    }
  ]
}
```

In the diff image, changed pixels are red and unchanged pixels are a faded copy of the page.

### 5.3 `GET /api/v1/vrt/before-after/{env}/{site_id}`

Returns the stored cycle, rebuilt from Cloudinary. Use it to render the report in WordPress at any time.

```json
{
  "site_id": "wp-412",
  "env": "staging",
  "cycle_id": "2b7d0c1e-…",
  "phase": "after_completed",
  "summary": { "total": 4, "pass": 2, "warn": 1, "fail": 1, "missing_before": 0, "error": 0 },
  "results": [ { "path": "/about-us/", "slug": "about-us", "url": "…", "status": "fail", "diff_percent": 7.42, "before": {…}, "after": {…}, "diff": {…} } ]
}
```

`phase` is `before_completed` (waiting for *after*; every result has `status: "pending_after"`) or
`after_completed`. Returns `404 NO_DATA` if nothing is stored.

### 5.4 `DELETE /api/v1/vrt/before-after/{env}/{site_id}`

Deletes the cycle's images. Response: `{ "site_id": "wp-412", "env": "staging", "deleted": true }`.

---

## 6. Staging vs Live

### 6.1 `POST /api/v1/vrt/compare`

Captures every path on **both** environments at the same time and diffs them. **Live is the baseline**
and staging is the candidate. Each run replaces the previous one.

```json
{
  "site": {
    "site_id": "wp-412",
    "post_id": 412,
    "staging_url": "https://staging.acme.com",
    "live_url": "https://acme.com",
    "staging_auth": { "username": "acme", "password": "s3cret" },
    "urls": ["/", "/about-us/"]
  },
  "options": { "thresholds": { "pass": 0.5, "fail": 3 } },
  "callback_url": "https://agency.example/wp-json/wdm-vrt/v1/callback"
}
```

The finished job's `result` looks like this:

```json
{
  "run_id": "9c1e…",
  "staging_base_url": "https://staging.acme.com",
  "live_base_url": "https://acme.com",
  "thresholds": { "pass": 0.5, "fail": 3 },
  "summary": { "total": 2, "pass": 1, "warn": 0, "fail": 1, "missing_before": 0, "error": 0 },
  "results": [
    {
      "path": "/about-us/",
      "slug": "about-us",
      "staging_url": "https://staging.acme.com/about-us/",
      "live_url": "https://acme.com/about-us/",
      "status": "fail",
      "diff_percent": 4.1,
      "mismatch_pixels": 201004,
      "size_mismatch": false,
      "http_status": { "staging": 200, "live": 200 },
      "staging": { "url": "…", "thumbnail_url": "…" },
      "live":    { "url": "…", "thumbnail_url": "…" },
      "diff":    { "url": "…", "thumbnail_url": "…" }
    }
  ]
}
```

### 6.2 `GET /api/v1/vrt/compare/{site_id}`

Returns the last stored run, in the same shape as above plus `site_id`. Returns `404 NO_DATA` if nothing is stored.

### 6.3 `DELETE /api/v1/vrt/compare/{site_id}`

Deletes the stored run.

---

## 7. Daily VRT (monitoring)

Daily VRT runs on **live** sites. Call it once a day per site, or batch up to 50 sites in one call.

### 7.1 Decision logic (per page)

```
today's capture
   │
   ├─ no reference yet ──────────────────────────────► BASELINE  (today becomes the reference)
   │
   ├─ HTTP status ≥ 400 ─────────────────────────────► ALERT  reason=http_error
   │
   ├─ diff(today, reference) < alert_threshold ──────► PASS   matched=reference
   │
   ├─ diff(today, any of last 3 TRUSTED days)
   │        < alert_threshold ───────────────────────► PASS   matched=history, reference_outdated=true
   │                                                   (today becomes the reference if auto_promote_reference)
   └─ otherwise ─────────────────────────────────────► ALERT  reason=visual_change
   (capture failed) ─────────────────────────────────► ERROR → listed in alerts with reason=capture_failed
```

- **Reference**: one pinned capture per page. It is created by the first run. You can re-pin it at any time with §7.4.
- **Trusted day**: an earlier daily capture whose status was `pass` or `baseline`. Days with an alert are never used as
  a fallback, so a broken page stays an alert until you accept it by re-pinning the reference.
- Days are calendar dates in `DAILY_TIMEZONE` (default `Asia/Kolkata`). A second run on the same day overwrites that day.
- **Retention**: the newest 7 dates are kept and older dates are deleted automatically at the end of each run.
  The reference is never deleted by retention.
- A diff image is stored for a day only when its diff against the reference is at or above `thresholds.pass`.

### 7.2 `POST /api/v1/vrt/daily`

```json
{
  "sites": [
    {
      "site_id": "wp-412",
      "post_id": 412,
      "name": "Acme Corp",
      "live_url": "https://acme.com",
      "urls": ["/", "/about-us/", "/contact/"]
    },
    {
      "site_id": "wp-518",
      "post_id": 518,
      "name": "Globex",
      "live_url": "https://globex.io",
      "urls": ["/", "/pricing/"]
    }
  ],
  "options": { "hide_selectors": ["#cookie-banner"], "alert_threshold": 5, "auto_promote_reference": false },
  "callback_url": "https://agency.example/wp-json/wdm-vrt/v1/callback"
}
```

The finished job's `result` puts **`alerts` at the top level**, gathered across all sites:

```json
{
  "date": "2026-10-27",
  "summary": { "sites": 2, "failed_sites": 0, "pages": 5, "pass": 3, "baseline": 0, "alert": 2, "error": 0 },
  "alerts": [
    {
      "site_id": "wp-412",
      "post_id": 412,
      "site_name": "Acme Corp",
      "date": "2026-10-27",
      "path": "/about-us/",
      "page_url": "https://acme.com/about-us/",
      "reason": "visual_change",
      "http_status": 200,
      "diff_vs_reference": 18.4,
      "compared_with": [
        { "date": "2026-10-26", "diff_percent": 18.1 },
        { "date": "2026-10-25", "diff_percent": 18.2 },
        { "date": "2026-10-24", "diff_percent": 18.4 }
      ],
      "today_url": "https://res.cloudinary.com/…/daily/captures/2026-10-27/about-us.png",
      "reference_url": "https://res.cloudinary.com/…/daily/reference/about-us.png",
      "diff_url": "https://res.cloudinary.com/…/daily/diffs/2026-10-27/about-us.png"
    },
    {
      "site_id": "wp-518",
      "post_id": 518,
      "site_name": "Globex",
      "date": "2026-10-27",
      "path": "/pricing/",
      "page_url": "https://globex.io/pricing/",
      "reason": "capture_failed",
      "error": "page.goto: net::ERR_NAME_NOT_RESOLVED",
      "http_status": null,
      "diff_vs_reference": null,
      "compared_with": [],
      "today_url": null,
      "reference_url": null,
      "diff_url": null
    }
  ],
  "sites": [
    {
      "site_id": "wp-412",
      "post_id": 412,
      "name": "Acme Corp",
      "date": "2026-10-27",
      "status": "completed",
      "thresholds": { "pass": 1, "fail": 5, "alert": 5 },
      "summary": { "total": 3, "pass": 2, "baseline": 0, "alert": 1, "error": 0, "reference_outdated": 0 },
      "retention": { "days": 7, "deleted_dates": ["2026-10-20"] },
      "alerts": [ /* this site's alerts */ ],
      "results": [
        {
          "path": "/",
          "slug": "home",
          "url": "https://acme.com/",
          "status": "pass",
          "reason": null,
          "level": "pass",
          "http_status": 200,
          "diff_vs_reference": 0.03,
          "size_mismatch": false,
          "matched": "reference",
          "matched_date": null,
          "compared_with": [],
          "reference_outdated": false,
          "reference_promoted": false,
          "today": { "url": "…", "thumbnail_url": "…" },
          "reference": { "url": "…", "thumbnail_url": "…", "source_date": "2026-10-21" },
          "diff": null
        }
      ]
    }
  ]
}
```

`alerts[].reason` is one of `visual_change`, `http_error` or `capture_failed`.

Every page result, alert and stored page (`GET /vrt/daily/{site_id}`) also carries `images_not_loaded`:
the number of visible images still not loaded when the screenshot was taken (`0` = complete,
`null` = not measured). A value above `0` means the capture may be incomplete or the page has broken
images; treat a `visual_change` alert with `images_not_loaded > 0` as "check" rather than a confirmed change.
`results[].level` grades the diff against the reference (`pass`/`warn`/`fail`) for display only.
`status` is the verdict.

If a whole site fails (for example, storage is unreachable), the other sites still run. That site gets
`status: "failed"` and an `error` message, and `summary.failed_sites` counts it.

### 7.3 `GET /api/v1/vrt/daily/{site_id}[?date=YYYY-MM-DD]`

Returns the stored history (up to 7 days, newest first) and the current reference.

```json
{
  "site_id": "wp-412",
  "retention_days": 7,
  "reference": [
    { "path": "/about-us/", "slug": "about-us", "source_date": "2026-10-21", "url": "…", "thumbnail_url": "…", "width": 1440, "height": 3120, "captured_at": "…" }
  ],
  "dates": [
    {
      "date": "2026-10-27",
      "summary": { "total": 3, "pass": 2, "baseline": 0, "alert": 1 },
      "pages": [
        {
          "path": "/about-us/", "slug": "about-us", "url": "https://acme.com/about-us/",
          "status": "alert", "reason": "visual_change", "http_status": 200,
          "diff_vs_reference": 18.4, "matched": null, "matched_date": null,
          "today": { "url": "…" }, "diff": { "url": "…" }
        }
      ]
    }
  ]
}
```

### 7.4 `POST /api/v1/vrt/daily/{site_id}/reference` — pin / accept a reference

Use this after a change is confirmed as intended (the "Accept change" button). It copies a day's
captures into the reference. The copy happens inside Cloudinary.

```json
{ "date": "2026-10-27", "urls": ["/about-us/"] }
```

- `date` is optional. The default is the latest stored day.
- `urls` is optional. The default is every page captured that day.

Response:

```json
{
  "site_id": "wp-412",
  "source_date": "2026-10-27",
  "promoted": 1,
  "pages": [ { "path": "/about-us/", "slug": "about-us", "reference": { "url": "…", "source_date": "2026-10-27" } } ]
}
```

Errors: `404 NO_DATA`, `404 DATE_NOT_FOUND` (the message lists the available dates), and
`422 VALIDATION_ERROR` when none of the given URLs were captured that day.

### 7.5 `DELETE /api/v1/vrt/daily/{site_id}`

Deletes all daily captures, diffs **and** the reference for the site. The next run starts again with a baseline.

---

## 8. Jobs

### 8.1 `GET /api/v1/jobs/{job_id}`

```json
{
  "job_id": "2b7d0c1e-…",
  "type": "before_after.after",
  "status": "running",
  "site_id": "wp-412",
  "post_id": 412,
  "env": "staging",
  "progress": { "completed": 2, "total": 4, "message": "/about-us/" },
  "created_at": "…",
  "started_at": "…",
  "finished_at": null,
  "duration_ms": 8123,
  "result": null,
  "error": null
}
```

- `type` is one of `before_after.before`, `before_after.after`, `compare.staging_live` or `daily`.
  Daily jobs have `site_ids: [...]` instead of `site_id`.
- `status` is one of `queued`, `running`, `completed` or `failed`. On `failed`, `error` is `{ code, message }`.
- Finished jobs can be read for `JOB_TTL_MINUTES` (default 24h). After that the call returns `404 JOB_NOT_FOUND`.
  The images and results are still in Cloudinary and can be read through the `GET /vrt/...` endpoints.
- Job status is held in memory, so jobs that were running are lost if the service restarts.
  Treat a `404` on a job you expected as "re-run". The service waits up to 60s for running jobs on `SIGTERM`.

Polling guidance: poll every 5–10s, and stop when `status` is `completed` or `failed`.

### 8.2 `GET /api/v1/jobs?status=&site_id=&type=&limit=`

Lists recent jobs without their `result`, plus queue stats:

```json
{ "jobs": [ { "job_id": "…", "type": "daily", "status": "completed", "…": "…" } ],
  "stats": { "queued": 0, "running": 1, "tracked": 14, "max_concurrent": 2 } }
```

---

## 9. Site purge & health

| Endpoint | Auth | Purpose |
|---|---|---|
| `DELETE /api/v1/sites/{site_id}` | ✅ | Deletes **every** image for the site (before/after, compare, daily, reference). Call it when a site is removed from the plugin |
| `GET /api/v1/usage` | ✅ | Storage plan usage, so the plugin can warn before a limit (the Cloudinary secret never leaves the service). One Admin API call (rate-limited, ~500/hour on the free plan): call it at most a few times a day |
| `GET /health` | – | Liveness: `{ "status": "ok", "version": "1.0.0" }` |
| `GET /ready` | – | Readiness: checks Cloudinary is reachable. Returns `200 {status:"ready", queue:{…}}` or `503` |

---

`GET /api/v1/usage` response `data` (from Cloudinary's Admin API `GET /usage`; the free plan reports `credits`, paid plans report storage, bandwidth and transformations; `used_percent` is the highest of those, `null` when none is known; the memory driver reports `plan: "memory"`):

```json
{
  "plan": "Free",
  "last_updated": "2026-11-20",
  "credits": { "usage": 18.4, "limit": 25, "used_percent": 73.6 },
  "storage": { "usage": 1200000, "limit": null, "used_percent": null },
  "bandwidth": null,
  "transformations": null,
  "objects": { "usage": 812 },
  "used_percent": 73.6
}
```

## 10. Callbacks (webhooks)

When a request includes `callback_url`, the service POSTs the finished job to that URL:

```
POST {callback_url}
Content-Type: application/json
X-Automation-Token: <API_TOKEN>
X-VRT-Event: vrt.job.completed | vrt.job.failed
X-VRT-Delivery: <uuid, unique per delivery: use for idempotency>
X-VRT-Timestamp: <unix seconds>
X-VRT-Signature: sha256=<hex HMAC-SHA256(API_TOKEN, "{timestamp}.{raw body}")>
```

Body:

```json
{ "event": "vrt.job.completed", "job": { /* same object as GET /jobs/{id}, including result */ } }
```

- Reply `2xx` quickly and do heavy work (emails, saving meta) after you respond, or in a scheduled action.
- Retries: up to 3 attempts with backoff of 1s and 2s, on network errors, `5xx`, `408`, `425` and `429`.
  Other `4xx` replies are not retried.
- The same `X-VRT-Delivery` is sent on every retry of a delivery. Ignore duplicates.

**Verify the signature in WordPress:**

```php
register_rest_route( 'wdm-vrt/v1', '/callback', [
    'methods'             => 'POST',
    'permission_callback' => '__return_true', // verified below
    'callback'            => function ( WP_REST_Request $request ) {
        $token     = get_option( 'wdm_vrt_api_token' );
        $timestamp = (string) $request->get_header( 'x-vrt-timestamp' );
        $signature = (string) $request->get_header( 'x-vrt-signature' );
        $expected  = 'sha256=' . hash_hmac( 'sha256', $timestamp . '.' . $request->get_body(), $token );

        if ( ! hash_equals( $expected, $signature ) || abs( time() - (int) $timestamp ) > 300 ) {
            return new WP_Error( 'invalid_signature', 'Invalid signature', [ 'status' => 401 ] );
        }

        $delivery = sanitize_text_field( $request->get_header( 'x-vrt-delivery' ) );
        if ( get_transient( 'wdm_vrt_delivery_' . $delivery ) ) {
            return [ 'ok' => true, 'duplicate' => true ];
        }
        set_transient( 'wdm_vrt_delivery_' . $delivery, 1, DAY_IN_SECONDS );

        $payload = $request->get_json_params();
        $job     = $payload['job'];
        // $job['type'], $job['status'], $job['post_id'] / $job['site_ids'], $job['result'] …
        do_action( 'wdm_vrt_job_finished', $job );

        return [ 'ok' => true ];
    },
] );
```

---

## 11. Status values

| Context | Values |
|---|---|
| Job | `queued`, `running`, `completed`, `failed` |
| Before page | `captured`, `error` |
| After / Compare page | `pass` (< `thresholds.pass`), `warn`, `fail` (≥ `thresholds.fail`), `missing_before` (after only: the page was not in *before*), `error` |
| Before/after stored state | `pending_after` (stored *before* without an *after*), then the after statuses |
| Daily page | `baseline`, `pass`, `alert`, `error` |
| Daily alert `reason` | `visual_change`, `http_error`, `capture_failed` |

---

## 12. Error codes

| HTTP | `error.code` | When |
|---|---|---|
| 400 | `INVALID_JSON` | Body is not valid JSON |
| 401 | `UNAUTHORIZED` | Token missing or wrong |
| 404 | `ROUTE_NOT_FOUND` | Unknown endpoint |
| 404 | `NO_DATA` | Nothing is stored for that site or use case |
| 404 | `DATE_NOT_FOUND` | Daily reference: that date has no captures |
| 404 | `JOB_NOT_FOUND` | Unknown or expired job id |
| 409 | `BEFORE_NOT_FOUND` | *After* requested without a *before* |
| 413 | `PAYLOAD_TOO_LARGE` | Body larger than 1 MB |
| 422 | `VALIDATION_ERROR` | Schema violation; `details[]` lists each `path` and `message` |
| 500 | `INTERNAL_ERROR` | Unexpected error (logged with `request_id`) |
| 502 | `STORAGE_ERROR`, `STORAGE_DOWNLOAD_FAILED` | Cloudinary failed |
| 503 | `QUEUE_FULL` | The queue is at capacity (`MAX_QUEUE_SIZE`) or the service is shutting down. Retry later |

---

## 13. Cloudinary storage layout

All paths sit under `CLOUDINARY_ROOT_FOLDER` (default `vrt`). Images are PNG, and each one
carries Cloudinary *context* metadata (`status`, `diff_percent`, `page_path`, `page_url`,
`captured_at`, …). That metadata is what lets the service rebuild results without a database.

```
vrt/{site_id}/before-after/{staging|live}/before/{slug}
vrt/{site_id}/before-after/{staging|live}/after/{slug}
vrt/{site_id}/before-after/{staging|live}/diff/{slug}
vrt/{site_id}/compare/{staging|live|diff}/{slug}
vrt/{site_id}/daily/captures/{YYYY-MM-DD}/{slug}     ← newest 7 dates kept
vrt/{site_id}/daily/diffs/{YYYY-MM-DD}/{slug}
vrt/{site_id}/daily/reference/{slug}                 ← pinned baseline
```

Assets are also tagged with `vrt`, the use case (`before-after`/`compare`/`daily`), `site-{site_id}`,
and `diff`/`reference` where it applies. That makes them easy to find in the Media Library.

---

## 14. WordPress integration recipes

### 14.1 Minimal client

```php
function wdm_vrt_request( $method, $path, $body = null, $timeout = 30 ) {
    $response = wp_remote_request( trailingslashit( get_option( 'wdm_vrt_base_url' ) ) . 'api/v1/' . ltrim( $path, '/' ), [
        'method'  => $method,
        'timeout' => $timeout,
        'headers' => [
            'Content-Type'       => 'application/json',
            'X-Automation-Token' => get_option( 'wdm_vrt_api_token' ),
        ],
        'body'    => $body ? wp_json_encode( $body ) : null,
    ] );
    if ( is_wp_error( $response ) ) {
        return $response;
    }
    $data = json_decode( wp_remote_retrieve_body( $response ), true );
    if ( empty( $data['success'] ) ) {
        return new WP_Error( $data['error']['code'] ?? 'vrt_error', $data['error']['message'] ?? 'VRT request failed', $data );
    }
    return $data['data'];
}
```

### 14.2 Before/after around maintenance work

```php
$site = [
    'site_id'     => 'wp-' . $post_id,
    'post_id'     => $post_id,
    'staging_url' => get_post_meta( $post_id, 'staging_url', true ),
    'urls'        => get_post_meta( $post_id, 'vrt_urls', true ), // array of paths
];
// 1) Before work starts
wdm_vrt_request( 'POST', 'vrt/before-after/staging/before', [ 'site' => $site, 'callback_url' => rest_url( 'wdm-vrt/v1/callback' ) ] );
// … updates / development …
// 2) When work is finished (urls may be omitted)
wdm_vrt_request( 'POST', 'vrt/before-after/staging/after', [ 'site' => $site, 'callback_url' => rest_url( 'wdm-vrt/v1/callback' ) ] );
// 3) Render the report any time
$report = wdm_vrt_request( 'GET', 'vrt/before-after/staging/' . $site['site_id'] );
```

### 14.3 Daily VRT via WP-Cron (batch, callback-driven)

```php
add_action( 'wdm_vrt_daily', function () {
    $sites = []; // build from your site CPT: site_id, post_id, name, live_url, urls
    foreach ( array_chunk( $sites, 50 ) as $chunk ) {
        wdm_vrt_request( 'POST', 'vrt/daily', [
            'sites'        => $chunk,
            'options'      => [ 'hide_selectors' => [ '#cookie-notice' ] ],
            'callback_url' => rest_url( 'wdm-vrt/v1/callback' ),
        ] );
    }
} );
if ( ! wp_next_scheduled( 'wdm_vrt_daily' ) ) {
    wp_schedule_event( strtotime( 'tomorrow 02:00' ), 'daily', 'wdm_vrt_daily' );
}

// In the callback handler: job.type === 'daily' → job.result.alerts holds every page that needs attention.
add_action( 'wdm_vrt_job_finished', function ( $job ) {
    if ( 'daily' !== $job['type'] || 'completed' !== $job['status'] ) {
        return;
    }
    foreach ( $job['result']['alerts'] as $alert ) {
        // store against $alert['post_id'], email $alert['page_url'], $alert['diff_url'] …
    }
} );
```

WP-Cron only fires when the site gets traffic. For reliable daily runs, trigger `wp-cron.php`
from a system cron job, or use Action Scheduler.

### 14.4 "Accept change" button

```php
wdm_vrt_request( 'POST', "vrt/daily/{$site_id}/reference", [ 'date' => $date, 'urls' => [ $path ] ] );
```

---

## 15. Limits

| Limit | Value |
|---|---|
| Request body | 1 MB |
| URLs per site | 200 |
| Sites per daily request | 50 |
| Max capture height | `MAX_SCREENSHOT_HEIGHT` (10 000 px). Taller pages are clipped and get `truncated: true` |
| Concurrent jobs / pages per job | `MAX_CONCURRENT_JOBS` (2) / `PAGE_CONCURRENCY` (3) |
| Queue size | `MAX_QUEUE_SIZE` (200) |
| `?wait=true` hold time | `SYNC_WAIT_TIMEOUT_SEC` (300 s) |

**Cloudinary plan notes:** the free plan caps a single image at 10 MB, and the Admin API (used for
listing and deleting) is rate-limited to about 500 calls/hour. A run makes 1–3 Admin calls per
site, plus one upload per image. For large fleets, use a paid plan or raise `MAX_SCREENSHOT_HEIGHT` with care.
