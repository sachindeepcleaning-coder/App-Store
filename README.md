# Sachin App Store

Personal app store hosted on GitHub Pages at **https://sachinapp.store/**.

Upload apps straight from the site, download them later, and keep every download link in one list.

## What is in this repo

| File | Purpose |
| --- | --- |
| `index.html` | The store page markup. |
| `styles.css` | Page styles (extracted so the CSP needs no `unsafe-inline`). |
| `app.js` | Grid/downloads rendering, lock screen, copy/remove actions. |
| `config.js` | Site configuration (worker URL). |
| `store.js` | Browser storage (IndexedDB) and the session-only GitHub token. |
| `vault.js` | Client for the private store. |
| `upload.js` | The upload dialog. |
| `worker/` | Source for the Cloudflare Worker that guards the private store. |
| `tests/` | Node test suite for the worker and client logic (`npm test`). |
| `CNAME` | Binds the site to `sachinapp.store`. |

The site itself is a login screen. Nothing about your apps is in the page: the app list is served by the Worker only to an unlocked session, and the builds are never on the public repository at all.

## Signing in

Open the site and you get a password prompt. The password is checked by the Worker, not by the page, so it is never embedded in the HTML, and it is sent exactly as typed (leading/trailing spaces count).

Tick **Remember on this device** and the Worker issues a signed token valid for **7 days** that the browser stores; your actual password is **never** written to disk anywhere. Leave it unticked and you get a 1-hour session that survives a page refresh in the same tab, then you are asked again.

> **Deploy note:** token signing keys are derived from the store password. Deploying the current worker (or changing `STORE_PASSWORD` at any time) revokes every existing session/remember token, so each device signs in once more with the password. Nobody is locked out — the password itself is unchanged — and share links keep working.

## What guards the store

| Control | Detail |
| --- | --- |
| Password | Checked by the Worker against a secret, compared as digests. Never in the page, never in browser storage, never in a URL or a log. |
| Password policy | The Worker refuses sign-in if the stored password is under 10 characters. |
| Rate limiting | Two layers. A coarse per-client limit of 10 requests per 60 seconds, plus an exact lockout counter. If either layer is unavailable, sign-in **fails closed** (503) rather than letting attempts through uncounted. |
| Failed login backoff | The first 4 wrong passwords are answered normally (`LOCKOUT_FREE_ATTEMPTS = "4"`). After that each further failure backs off: 10s, 60s, 5 min, 15 min. The counter resets the moment you sign in correctly. |
| Write attempts | 30 catalogue or upload operations per 60 seconds. |
| Session token | Signed, scoped to the store, 1 hour, kept in `sessionStorage`. |
| Remember token | Signed, scoped to the store, 7 days, kept in `localStorage`. Revoked by changing the store password (see deploy note). |
| Download ticket | Signed, scoped to one file, 15 minutes. Downloads support `Range` requests, so they can resume. |
| Share links | Random 96-bit ids, expire in 30 days by default, revocable with one click. |
| CORS | Pinned to `https://sachinapp.store` (localhost origins are reflected for local development only). Other websites cannot drive the API from a browser. |
| Content-Security-Policy | `default-src 'none'`, `script-src 'self'` and `style-src 'self'` with no `unsafe-inline` (only generated icon gradients use inline style attributes), connections limited to the store and GitHub. |
| Response headers | `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`. |
| Catalogue | Lives in the private repository. Writes are validated against a schema (unknown fields and client-supplied share state are dropped), and conflict retries re-read and re-apply the change so a concurrent edit is never overwritten. |
| Filenames and versions | Sanitised at every point where they are stored, placed in a header, or used in a release tag. |

The Worker origin is pinned in both `config.js` and the CSP, so the page can only ever talk to one store. To move it, change both.

### Residual risks, honestly

- The 7-day remember token lives in `localStorage`, so any script that ever runs on the page origin could read it. The tightened CSP (no inline scripts, self-only sources, escaped rendering) is the mitigation; the token is scoped and short-lived, and changing the password revokes it.
- The GitHub token used for >95 MB uploads is kept in `sessionStorage` only and deleted when the tab closes; it is never persisted to disk. It still exists in page memory while you use it, so keep it scoped to the `my-apps` repository only.
- Lockout and rate limits are per client IP, so a distributed guessing attempt is slowed by the coarse limiter and password length, not stopped outright. Use a long password.

## Where you can store an upload

Pick one in the upload dialog.

### Private store — the default

Your builds are kept somewhere only you can reach. Only you can upload, and only you can download, with your password. It also gives you per-app **share links**: a random one-off URL for handing a single build to a friend or a tester, without exposing the rest of your store.

Files up to 2 GB each, with no total size limit and no bandwidth limit. Builds over 95 MB are uploaded straight to the private repository (with progress, streamed from disk — the file is never loaded into page memory), which needs a GitHub token scoped to it. Re-uploading an existing id replaces the app and deletes the previous build; if an upload fails part-way, the half-created release is cleaned up instead of orphaned.

### Add by link

No file at all: paste a URL and the app card opens it in a new tab. Link apps appear in the downloads panel and in **Copy all links** alongside share links.

### This device

No setup. The file is stored in your browser (IndexedDB), shows up with an **On this device** badge, and gets a working Download button. It survives a refresh, but it lives on that one device and browser profile, and it is gone if you clear site data.

Removing any app asks for confirmation first, because removal deletes the stored build.

## Editing the catalogue by hand

The catalogue lives in the private repository, in `catalogue.json` at its root. Each entry looks like this:

```json
{
  "id": "my-cool-app",
  "name": "My Cool App",
  "developer": "Sachin",
  "category": "Utilities",
  "version": "1.0.0",
  "size": "12.4 MB",
  "sizeBytes": 13002342,
  "description": "What the app does.",
  "fileName": "my-cool-app-1.0.0.apk",
  "website": "https://example.com",
  "icon": "https://example.com/icon.png",
  "releaseId": 123456,
  "assetId": 234567,
  "updated": "2026-10-20",
  "featured": false,
  "source": "private",
  "shareId": null
}
```

A link entry instead has `"source": "link"` and a `"url"` field, and no `releaseId`/`assetId`/`fileName`.

Editing that file in the private repo updates the store within a minute. Uploading a new build through the site does it for you.

## Field reference

| Field | Required | Notes |
| --- | --- | --- |
| `id` | yes | Unique slug. Re-using an id replaces that app. |
| `name` | yes | Shown on the card (max 120 chars). |
| `source` | yes | `"private"` (uploaded build) or `"link"` (external URL). |
| `url` | link only | The link the card opens. Must be http(s). |
| `releaseId` / `assetId` | private only | The release asset holding the build. Managed by uploads; don't invent values. |
| `developer` | no | Defaults to "Sachin". |
| `category` | no | Becomes a filter chip automatically. |
| `version` | no | Displayed as `v1.0.0`; sanitised before use in release tags. |
| `size` / `sizeBytes` | no | Human readable size plus exact bytes. Used for the total size stat. |
| `description` | no | Shown on the card, clamped to 3 lines (max 2000 chars). |
| `icon` | no | http(s) image URL. Falls back to a generated letter tile. |
| `fileName` | private only | Download filename, sanitised. |
| `website` | no | External link, opens in a new tab. Must be http(s). |
| `updated` | no | `YYYY-MM-DD`. Apps updated within 14 days get a "New" badge. |
| `featured` | no | `true` adds a "Featured" badge. |
| `shareId` / `shareExpires` | no | Managed by the Share button. Values sent by clients are ignored. |

## Development

```sh
npm run check   # syntax-check every script
npm test        # worker + client test suite (Node 20+, no dependencies)
```

CI runs both on every push and pull request. The worker deploys from `worker/` with Wrangler as before; `wrangler.toml` is unchanged apart from the lockout count now matching this README.

## Limits worth knowing

- Uploads over 95 MB skip the private worker and go straight to the storage backend instead. Everything stays private either way.
- Release assets allow **2 GB per file**, no limit on total size, and no limit on bandwidth.
- Very long descriptions are trimmed to fit the upload metadata header; the catalogue keeps up to 2000 characters.
