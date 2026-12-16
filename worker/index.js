// Sachin App Store worker.
//
// Guards the private catalogue: password login with lockout, signed
// session/remember/download tokens, catalogue CRUD backed by a private
// GitHub repo (catalogue.json + release assets), share links.
//
// Token signing keys are derived from BOTH TOKEN_SECRET and the current
// STORE_PASSWORD, so changing the store password revokes every session,
// remember token and download ticket issued before the change. Deploying
// this version therefore signs every device out once; signing in again
// with the (unchanged) password restores access. Share links are random
// ids stored in the catalogue and are unaffected.

const GITHUB_API = 'https://api.github.com';
const GITHUB_UPLOAD = 'https://uploads.github.com';

const ALLOWED_ORIGINS = ['https://sachinapp.store'];
const LOCAL_DEV_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=()'
};

const MAX_WORKER_UPLOAD = 95 * 1024 * 1024;
const MAX_ENTRY_BYTES = 64 * 1024;
const MAX_META_BYTES = 8 * 1024;
const SESSION_TTL = 60 * 60 * 1000;
const REMEMBER_TTL = 7 * 24 * 60 * 60 * 1000;
const TICKET_TTL = 15 * 60 * 1000;
const CATALOGUE_FILE = 'catalogue.json';
const AUTH_PAYLOADS = ['session', 'remember'];

function corsHeaders(request) {
  const origin = request && request.headers ? request.headers.get('Origin') || '' : '';
  const allowed = ALLOWED_ORIGINS.includes(origin) || LOCAL_DEV_ORIGIN.test(origin);
  return {
    // Pin to the store origin; reflect localhost only for local dev.
    // Any other origin gets the pinned value, which browsers will reject.
    'Access-Control-Allow-Origin': allowed ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS, HEAD',
    'Access-Control-Allow-Headers': 'Content-Type, x-store-token, x-app-meta',
    'Vary': 'Origin'
  };
}

function json(request, data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...SECURITY,
      ...corsHeaders(request),
      ...extraHeaders
    }
  });
}

function fail(request, message, status = 400, extra = {}) {
  return json(request, { ok: false, error: message, ...extra }, status);
}

function httpError(message, status) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function b64encode(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function b64decode(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Signing key depends on the current password: rotating STORE_PASSWORD
// revokes all outstanding tokens without needing a token-version store.
async function signingKey(env) {
  if (!env.TOKEN_SECRET || !env.STORE_PASSWORD) return null;
  return hmacHex(env.TOKEN_SECRET, `token-signing-v2:${env.STORE_PASSWORD}`);
}

async function signToken(env, payload, ttlMs) {
  const key = await signingKey(env);
  if (!key) throw httpError('Store is not configured.', 503);
  const expiry = Date.now() + ttlMs;
  const body = `${expiry}.${payload}`;
  const sig = await hmacHex(key, body);
  return { token: `${expiry}.${payload}.${sig}`, expires: expiry };
}

async function verifyToken(env, token, payload) {
  if (!token) return false;
  const key = await signingKey(env);
  if (!key) return false;
  const parts = String(token).split('.');
  if (parts.length !== 3) return false;
  const [expiryRaw, tokenPayload, sig] = parts;
  const expiry = Number(expiryRaw);
  if (!Number.isFinite(expiry) || expiry < Date.now()) return false;
  if (payload !== undefined) {
    const allowed = Array.isArray(payload) ? payload : [payload];
    if (allowed.indexOf(tokenPayload) === -1) return false;
  }
  const expected = await hmacHex(key, `${expiryRaw}.${tokenPayload}`);
  return constantTimeEqual(expected, sig);
}

// Fail closed: a missing/erroring limiter or guard must not silently
// disable login protection. Returns 'ok' | 'limited' | 'unavailable'.
async function takeLimit(env, binding, key) {
  if (!env || !env[binding] || typeof env[binding].limit !== 'function') return 'unavailable';
  try {
    const result = await env[binding].limit({ key: String(key || 'anon') });
    return result && result.success ? 'ok' : 'limited';
  } catch (e) {
    return 'unavailable';
  }
}

function clientKey(request) {
  return request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'anon';
}

async function guardStub(env, request) {
  if (!env || !env.LOGIN_GUARD || typeof env.LOGIN_GUARD.idFromName !== 'function') return null;
  try {
    const id = env.LOGIN_GUARD.idFromName(String(clientKey(request)).slice(0, 64));
    return env.LOGIN_GUARD.get(id);
  } catch (e) {
    return null;
  }
}

async function guardCheck(env, request) {
  const stub = await guardStub(env, request);
  if (!stub) return { locked: true, unavailable: true };
  try {
    const res = await stub.fetch('https://guard/check');
    const data = await res.json();
    if (!data || typeof data.locked !== 'boolean') return { locked: true, unavailable: true };
    return data;
  } catch (e) {
    return { locked: true, unavailable: true };
  }
}

async function guardRecord(env, request, ok) {
  const stub = await guardStub(env, request);
  if (!stub) return false;
  try {
    await stub.fetch('https://guard/record?ok=' + (ok ? 'true' : 'false'));
    return true;
  } catch (e) {
    return false;
  }
}

async function checkPassword(env, password) {
  if (!env.STORE_PASSWORD) return false;
  // Compare digests so neither length nor prefix leaks through timing.
  const [given, expected] = await Promise.all([
    sha256Hex(String(password == null ? '' : password)),
    sha256Hex(String(env.STORE_PASSWORD))
  ]);
  return constantTimeEqual(given, expected);
}

function passwordPolicy(env) {
  const min = parseInt(env.PASSWORD_MIN_LENGTH || '10', 10) || 10;
  const stored = String(env.STORE_PASSWORD || '');
  return { min, weak: stored.length < min };
}

function ghHeaders(env, extra = {}) {
  return {
    'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'sachin-app-store-worker',
    ...extra
  };
}

async function ghJson(env, path, options = {}) {
  const res = await fetch(GITHUB_API + path, {
    method: options.method || 'GET',
    headers: ghHeaders(env, options.headers || {}),
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const text = await res.text();
  let data = {};
  if (text) {
    try { data = JSON.parse(text); } catch (e) { data = {}; }
  }
  if (!res.ok) {
    const err = new Error(data.message || `GitHub responded with ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function repoPath(env, suffix) {
  return `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}${suffix}`;
}

async function readCatalogue(env) {
  try {
    const data = await ghJson(env, repoPath(env, `/contents/${CATALOGUE_FILE}`));
    const text = b64decode(String(data.content || '').replace(/\n/g, ''));
    const parsed = JSON.parse(text);
    return { items: Array.isArray(parsed) ? parsed : [], sha: data.sha };
  } catch (err) {
    if (err.status === 404) return { items: [], sha: null };
    throw err;
  }
}

// Read-modify-write with conflict retry that RE-READS and RE-APPLIES the
// mutation to the fresh catalogue, so a concurrent edit is never silently
// overwritten by a stale item list. `mutator(items)` must be safe to run
// more than once and returns { items, result }.
async function updateCatalogue(env, mutator) {
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const { items, sha } = await readCatalogue(env);
    const working = JSON.parse(JSON.stringify(items));
    const { items: next, result } = mutator(working);
    const body = {
      message: `Update app catalogue (${next.length} app${next.length === 1 ? '' : 's'})`,
      content: b64encode(JSON.stringify(next, null, 2)),
      branch: env.GITHUB_BRANCH || 'main'
    };
    if (sha) body.sha = sha;
    try {
      await ghJson(env, repoPath(env, `/contents/${CATALOGUE_FILE}`), { method: 'PUT', body });
      return result;
    } catch (err) {
      const conflict = err && (err.status === 409 ||
        (err.status === 422 && /sha|conflict/i.test(err.message || '')));
      if (!conflict) throw err;
      lastError = err;
    }
  }
  throw lastError || httpError('Catalogue kept changing; try again.', 409);
}

// NOTE: slugify/formatSize also exist in store.js (browser) because the
// worker and the static site are separate runtimes. tests/client.test.js
// asserts both copies behave identically; keep them in sync.
function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'app';
}

function safeFileName(value) {
  return String(value || '')
    .replace(/[^\w.\- ]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120) || 'download';
}

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// Versions go into git tag names: keep only tag-safe characters.
function sanitizeVersion(value) {
  const cleaned = String(value == null ? '' : value)
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .replace(/\.\.+/g, '.')
    .slice(0, 40);
  return cleaned || '1.0.0';
}

function isHttpUrl(value) {
  try {
    const parsed = new URL(String(value || ''));
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (e) {
    return false;
  }
}

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// Validate + whitelist a catalogue entry from the client. Unknown fields
// (including client-supplied shareId/shareExpires) are dropped; share
// state is preserved server-side from the existing entry on upsert.
function validateEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Missing app entry.' };
  }
  const name = cleanText(raw.name, 120);
  if (!name) return { error: 'Give the app a name.' };
  const source = raw.source || (raw.url ? 'link' : 'private');
  if (source !== 'private' && source !== 'link') {
    return { error: 'Unknown app source.' };
  }
  const entry = {
    id: slugify(raw.id || name),
    name,
    developer: cleanText(raw.developer, 80) || 'Sachin',
    category: cleanText(raw.category, 60) || 'Utilities',
    version: cleanText(raw.version, 40),
    description: cleanText(raw.description, 2000),
    updated: /^\d{4}-\d{2}-\d{2}$/.test(String(raw.updated || ''))
      ? String(raw.updated)
      : new Date().toISOString().slice(0, 10),
    featured: !!raw.featured,
    source
  };
  for (const field of ['website', 'icon']) {
    if (raw[field]) {
      const value = String(raw[field]).slice(0, 2048);
      if (!isHttpUrl(value)) return { error: `The ${field} must be an http(s) URL.` };
      entry[field] = value;
    }
  }
  const sizeBytes = Number(raw.sizeBytes);
  entry.sizeBytes = Number.isSafeInteger(sizeBytes) && sizeBytes >= 0 && sizeBytes <= 3 * 1024 * 1024 * 1024
    ? sizeBytes
    : 0;
  entry.size = cleanText(raw.size, 30) || (entry.sizeBytes ? formatSize(entry.sizeBytes) : '');

  if (source === 'link') {
    const url = String(raw.url || '').slice(0, 2048);
    if (!isHttpUrl(url)) return { error: 'Paste a valid app link (starts with http:// or https://).' };
    entry.url = url;
    entry.fileName = '';
  } else {
    const releaseId = positiveInt(raw.releaseId);
    const assetId = positiveInt(raw.assetId);
    if (!releaseId || !assetId) {
      return { error: 'Private entries must reference an uploaded release asset.' };
    }
    entry.releaseId = releaseId;
    entry.assetId = assetId;
    entry.fileName = safeFileName(raw.fileName || `${entry.id}.bin`);
  }
  return { entry };
}

// Validate upload metadata from the x-app-meta header. Long descriptions
// are truncated (the client also truncates to fit the header budget).
function validateMeta(raw) {
  const meta = raw && typeof raw === 'object' ? raw : {};
  const name = cleanText(meta.name, 120);
  const cleaned = {
    id: slugify(meta.id || name),
    idTyped: meta.idTyped !== false,
    name,
    developer: cleanText(meta.developer, 80) || 'Sachin',
    category: cleanText(meta.category, 60) || 'Utilities',
    version: sanitizeVersion(meta.version),
    description: cleanText(meta.description, 2000),
    featured: !!meta.featured,
    fileName: meta.fileName ? safeFileName(meta.fileName) : ''
  };
  for (const field of ['website', 'icon']) {
    if (meta[field] && isHttpUrl(String(meta[field]).slice(0, 2048))) {
      cleaned[field] = String(meta[field]).slice(0, 2048);
    }
  }
  return cleaned;
}

function parseMetaHeader(request) {
  const raw = request.headers.get('x-app-meta') || '{}';
  if (raw.length > MAX_META_BYTES) {
    throw httpError('App details are too large. Shorten the description and try again.', 413);
  }
  let parsed = {};
  try { parsed = JSON.parse(raw); } catch (e) { parsed = {}; }
  return validateMeta(parsed);
}

function randomId(bytes = 16) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// What an unlocked session may see. Link apps keep their url/website/icon;
// private apps never expose release/asset ids.
function publicView(item) {
  const source = item.source === 'link' || (!item.assetId && item.url) ? 'link' : 'private';
  const view = {
    id: item.id,
    name: item.name,
    developer: item.developer,
    category: item.category,
    version: item.version,
    size: item.size,
    sizeBytes: item.sizeBytes,
    description: item.description,
    fileName: item.fileName,
    website: item.website || null,
    icon: item.icon || null,
    updated: item.updated,
    featured: item.featured,
    shareId: item.shareId || null,
    source
  };
  if (source === 'link') view.url = item.url || null;
  return view;
}

async function findById(env, id) {
  const { items } = await readCatalogue(env);
  return items.find((item) => item.id === id) || null;
}

async function findByShareId(env, shareId) {
  const { items } = await readCatalogue(env);
  return items.find((item) => item.shareId && item.shareId === shareId) || null;
}

async function deleteRelease(env, releaseId) {
  if (!releaseId) return true;
  try {
    await ghJson(env, repoPath(env, `/releases/${releaseId}`), { method: 'DELETE' });
    return true;
  } catch (e) {
    return false;
  }
}

// Insert/replace an entry, preserving share state, then delete the
// superseded release so re-uploads don't orphan old builds.
async function upsertEntry(env, entry) {
  const outcome = await updateCatalogue(env, (items) => {
    const existing = items.find((item) => item.id === entry.id) || null;
    const finalEntry = { ...entry };
    if (existing && existing.shareId) {
      finalEntry.shareId = existing.shareId;
      if (existing.shareExpires) finalEntry.shareExpires = existing.shareExpires;
    }
    const next = items.filter((item) => item.id !== entry.id);
    next.push(finalEntry);
    return { items: next, result: { entry: finalEntry, superseded: existing } };
  });
  let warning = null;
  const old = outcome.superseded;
  if (old && old.releaseId && old.releaseId !== entry.releaseId) {
    if (!(await deleteRelease(env, old.releaseId))) {
      warning = 'Saved, but the previous build could not be deleted from storage.';
    }
  }
  return { entry: outcome.entry, warning };
}

function isPrivateFile(entry) {
  return !!entry && entry.source !== 'link' && !!positiveInt(entry.assetId);
}

async function streamAsset(env, entry, request) {
  const headers = ghHeaders(env, { 'Accept': 'application/octet-stream' });
  const range = request.headers.get('Range') || '';
  if (/^bytes=\d*-\d*$/.test(range) && range !== 'bytes=-') {
    headers['Range'] = range;
  }
  const res = await fetch(`${GITHUB_API}${repoPath(env, `/releases/assets/${entry.assetId}`)}`, { headers });
  if (!res.ok) {
    const text = await res.text();
    let message = `GitHub responded with ${res.status}`;
    try { message = JSON.parse(text).message || message; } catch (e) { /* keep default */ }
    const outHeaders = { ...SECURITY, ...corsHeaders(request) };
    const contentRange = res.headers.get('content-range');
    if (contentRange) outHeaders['Content-Range'] = contentRange;
    return new Response(message, {
      status: res.status === 404 ? 404 : (res.status === 416 ? 416 : 502),
      headers: outHeaders
    });
  }
  const out = new Headers();
  out.set('Content-Type', 'application/octet-stream');
  out.set('Content-Disposition', `attachment; filename="${safeFileName(entry.fileName || 'download')}"`);
  const length = res.headers.get('content-length');
  if (length) out.set('Content-Length', length);
  const contentRange = res.headers.get('content-range');
  if (contentRange) out.set('Content-Range', contentRange);
  out.set('Accept-Ranges', 'bytes');
  out.set('Cache-Control', 'private, no-store');
  Object.keys(SECURITY).forEach((key) => out.set(key, SECURITY[key]));
  const cors = corsHeaders(request);
  Object.keys(cors).forEach((key) => out.set(key, cors[key]));
  if (request.method === 'HEAD') {
    if (res.body && res.body.cancel) res.body.cancel().catch(() => null);
    return new Response(null, { status: res.status, headers: out });
  }
  return new Response(res.body, { status: res.status, headers: out });
}

async function readJsonBody(request, maxBytes = MAX_ENTRY_BYTES) {
  const text = await request.text();
  if (text.length > maxBytes) throw httpError('Request body is too large.', 413);
  if (!text) return {};
  try { return JSON.parse(text); } catch (e) { return {}; }
}

async function requireAuth(env, request) {
  const tokenHeader = request.headers.get('x-store-token') || '';
  return verifyToken(env, tokenHeader, AUTH_PAYLOADS);
}

async function requireWriteLimit(env, request) {
  const limit = await takeLimit(env, 'WRITE_LIMITER', clientKey(request));
  if (limit === 'unavailable') throw httpError('Store is temporarily unavailable. Try again shortly.', 503);
  if (limit === 'limited') throw httpError('Too many requests. Slow down a moment and try again.', 429);
}

async function handleLogin(request, env, rememberByDefault) {
  const guard = await guardCheck(env, request);
  if (guard.unavailable) {
    return fail(request, 'Sign-in is temporarily unavailable. Try again shortly.', 503);
  }
  if (guard.locked) {
    const wait = Math.max(1, Number(guard.retryAfter) || 60);
    const unit = wait < 60 ? 'second' : 'minute';
    const amount = wait < 60 ? wait : Math.ceil(wait / 60);
    return fail(request, `Too many failed attempts. Try again in ${amount} ${unit}${amount === 1 ? '' : 's'}.`, 429);
  }
  const limit = await takeLimit(env, 'LOGIN_LIMITER', clientKey(request));
  if (limit === 'unavailable') {
    return fail(request, 'Sign-in is temporarily unavailable. Try again shortly.', 503);
  }
  if (limit === 'limited') {
    return fail(request, 'Too many attempts. Wait a minute and try again.', 429);
  }
  if (passwordPolicy(env).weak) {
    return fail(request, 'The store password is too short. Set a longer one with: npx wrangler secret put STORE_PASSWORD', 503);
  }
  const body = await readJsonBody(request, 4096);
  const ok = await checkPassword(env, body.password);
  await guardRecord(env, request, ok);
  if (!ok) return fail(request, 'Incorrect password.', 401);

  const session = await signToken(env, 'session', SESSION_TTL);
  const response = { ok: true, token: session.token, expires: session.expires };
  // One password POST can mint both tokens (previously the client called
  // /remember and then /session with the same password).
  if (rememberByDefault || body.remember) {
    const remember = await signToken(env, 'remember', REMEMBER_TTL);
    response.rememberToken = remember.token;
    response.rememberExpires = remember.expires;
  }
  return json(request, response);
}

async function createRelease(env, meta) {
  const tag = `${meta.id}-v${meta.version}-${Date.now()}`;
  const release = await ghJson(env, repoPath(env, '/releases'), {
    method: 'POST',
    body: {
      tag_name: tag,
      name: `${meta.name || meta.id} ${meta.version}`,
      body: meta.description || '',
      draft: false,
      prerelease: false
    }
  });
  return { release, tag };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    try {
      if (url.pathname === '/' && request.method === 'GET') {
        // No repo name, no password details: this route is public.
        return json(request, {
          ok: true,
          service: 'sachin-app-store',
          maxWorkerUpload: MAX_WORKER_UPLOAD
        });
      }

      if (url.pathname === '/catalogue' && request.method === 'GET') {
        if (!(await requireAuth(env, request))) {
          return fail(request, 'Unlock the store to see the catalogue.', 401);
        }
        const { items } = await readCatalogue(env);
        return json(request, { ok: true, apps: items.map(publicView) });
      }

      if (url.pathname === '/session' && request.method === 'POST') {
        return handleLogin(request, env, false);
      }

      if (url.pathname === '/remember' && request.method === 'POST') {
        return handleLogin(request, env, true);
      }

      if (url.pathname === '/upload' && request.method === 'POST') {
        if (!(await requireAuth(env, request))) {
          return fail(request, 'Your session has expired. Unlock the store again.', 401);
        }
        await requireWriteLimit(env, request);
        const meta = parseMetaHeader(request);
        if (!meta.name) return fail(request, 'Give the app a name.', 400);

        const declaredLength = Number(request.headers.get('content-length') || 0);
        if (declaredLength > MAX_WORKER_UPLOAD) {
          return fail(request, 'This file is too large for the private worker. Use the GitHub release upload instead.', 413, {
            tooLarge: true,
            maxWorkerUpload: MAX_WORKER_UPLOAD,
            size: declaredLength
          });
        }
        if (declaredLength === 0 && !request.body) {
          return fail(request, 'The uploaded file was empty.', 400);
        }

        const { items: existingItems } = await readCatalogue(env);
        if (!meta.idTyped && existingItems.some((item) => item.id === meta.id)) {
          meta.id = meta.id + '-' + randomId(2);
        }
        const fileName = meta.fileName || safeFileName(`${meta.id}-${meta.version}.bin`);

        const { release } = await createRelease(env, meta);

        // Stream the body to GitHub when its length is known instead of
        // buffering up to 95 MB in the worker; buffer only as a fallback.
        let uploadBody;
        let sizeBytes = declaredLength;
        if (declaredLength > 0 && request.body) {
          uploadBody = request.body;
        } else {
          const buffer = await request.arrayBuffer();
          sizeBytes = buffer.byteLength;
          if (!sizeBytes) {
            await deleteRelease(env, release.id);
            return fail(request, 'The uploaded file was empty.', 400);
          }
          if (sizeBytes > MAX_WORKER_UPLOAD) {
            await deleteRelease(env, release.id);
            return fail(request, 'This file is too large for the private worker. Use the GitHub release upload instead.', 413, {
              tooLarge: true,
              maxWorkerUpload: MAX_WORKER_UPLOAD,
              size: sizeBytes
            });
          }
          uploadBody = buffer;
        }

        const uploadRes = await fetch(
          `${GITHUB_UPLOAD}${repoPath(env, `/releases/${release.id}/assets?name=${encodeURIComponent(fileName)}`)}`,
          {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(sizeBytes),
              'User-Agent': 'sachin-app-store-worker'
            },
            body: uploadBody
          }
        );
        if (!uploadRes.ok) {
          const text = await uploadRes.text();
          let message = `GitHub rejected the upload (${uploadRes.status})`;
          try { message = JSON.parse(text).message || message; } catch (e) { /* keep default */ }
          await deleteRelease(env, release.id);
          return fail(request, message, 502);
        }
        const asset = await uploadRes.json();
        if (positiveInt(asset.size)) sizeBytes = asset.size;

        const entry = {
          id: meta.id,
          name: meta.name,
          developer: meta.developer,
          category: meta.category,
          version: meta.version,
          size: formatSize(sizeBytes),
          sizeBytes,
          description: meta.description,
          fileName,
          releaseId: release.id,
          assetId: asset.id,
          updated: new Date().toISOString().slice(0, 10),
          featured: meta.featured,
          source: 'private'
        };
        if (meta.website) entry.website = meta.website;
        if (meta.icon) entry.icon = meta.icon;

        let outcome;
        try {
          outcome = await upsertEntry(env, entry);
        } catch (err) {
          // Don't orphan the just-uploaded release.
          await deleteRelease(env, release.id);
          throw err;
        }
        return json(request, { ok: true, app: publicView(outcome.entry), warning: outcome.warning || undefined });
      }

      if (url.pathname === '/release' && request.method === 'POST') {
        if (!(await requireAuth(env, request))) {
          return fail(request, 'Your session has expired. Unlock the store again.', 401);
        }
        await requireWriteLimit(env, request);
        const meta = parseMetaHeader(request);
        if (!meta.name) return fail(request, 'Give the app a name.', 400);
        const { release, tag } = await createRelease(env, meta);
        return json(request, {
          ok: true,
          releaseId: release.id,
          tag,
          owner: env.GITHUB_OWNER,
          repo: env.GITHUB_REPO,
          fileName: meta.fileName || safeFileName(`${meta.id}-${meta.version}.bin`)
        });
      }

      if (url.pathname === '/catalogue' && request.method === 'POST') {
        if (!(await requireAuth(env, request))) {
          return fail(request, 'Your session has expired. Unlock the store again.', 401);
        }
        await requireWriteLimit(env, request);
        const payload = await readJsonBody(request);
        const { entry, error } = validateEntry(payload.entry);
        if (error) return fail(request, error, 400);
        const outcome = await upsertEntry(env, entry);
        return json(request, { ok: true, app: publicView(outcome.entry), warning: outcome.warning || undefined });
      }

      if (url.pathname === '/share' && request.method === 'POST') {
        if (!(await requireAuth(env, request))) {
          return fail(request, 'Your session has expired. Unlock the store again.', 401);
        }
        await requireWriteLimit(env, request);
        const payload = await readJsonBody(request, 4096);
        const existing = await findById(env, payload.id);
        if (!existing) return fail(request, 'That app is not in the catalogue.', 404);
        if (!isPrivateFile(existing)) {
          return fail(request, 'Link apps have no private file to share. Copy the link instead.', 400);
        }
        const shareId = payload.rotate || !existing.shareId ? randomId(12) : existing.shareId;
        const days = Math.min(Math.max(parseInt(payload.expiresInDays, 10) || 30, 1), 365);
        const shareExpires = Date.now() + days * 24 * 60 * 60 * 1000;
        await updateCatalogue(env, (items) => {
          const entry = items.find((item) => item.id === payload.id);
          if (!entry) throw httpError('That app is not in the catalogue.', 404);
          entry.shareId = shareId;
          entry.shareExpires = shareExpires;
          return { items, result: entry };
        });
        return json(request, {
          ok: true,
          shareId,
          url: `${url.origin}/share/${shareId}`,
          expires: shareExpires
        });
      }

      if (url.pathname.startsWith('/share/') && request.method === 'DELETE') {
        if (!(await requireAuth(env, request))) {
          return fail(request, 'Your session has expired. Unlock the store again.', 401);
        }
        const shareId = decodeURIComponent(url.pathname.slice('/share/'.length));
        await updateCatalogue(env, (items) => {
          const target = items.find((item) => item.shareId && item.shareId === shareId);
          if (!target) throw httpError('That share link is not valid.', 404);
          delete target.shareId;
          delete target.shareExpires;
          return { items, result: target };
        });
        return json(request, { ok: true, revoked: shareId });
      }

      if (url.pathname.startsWith('/file/') && (request.method === 'GET' || request.method === 'HEAD')) {
        const id = decodeURIComponent(url.pathname.slice('/file/'.length));
        const ticket = url.searchParams.get('t') || '';
        if (!(await verifyToken(env, ticket, `file:${id}`))) {
          return fail(request, 'That download link is invalid or has expired.', 401);
        }
        const entry = await findById(env, id);
        if (!isPrivateFile(entry)) return fail(request, 'That app is not in the catalogue.', 404);
        return streamAsset(env, entry, request);
      }

      if (url.pathname.startsWith('/ticket/') && request.method === 'POST') {
        if (!(await requireAuth(env, request))) {
          return fail(request, 'Your session has expired. Unlock the store again.', 401);
        }
        await requireWriteLimit(env, request);
        const payload = await readJsonBody(request, 4096).catch(() => ({}));
        const id = String(payload.id || decodeURIComponent(url.pathname.slice('/ticket/'.length)));
        if (!id) return fail(request, 'Missing app id.', 400);
        const entry = await findById(env, id);
        if (!entry) return fail(request, 'That app is not in the catalogue.', 404);
        if (!isPrivateFile(entry)) {
          return fail(request, 'Link apps open their link directly; no download ticket is needed.', 400);
        }
        const ticket = await signToken(env, `file:${id}`, TICKET_TTL);
        return json(request, {
          ok: true,
          ticket: ticket.token,
          url: `${url.origin}/file/${encodeURIComponent(id)}?t=${encodeURIComponent(ticket.token)}`,
          expires: ticket.expires
        });
      }

      if (url.pathname.startsWith('/share/') && (request.method === 'GET' || request.method === 'HEAD')) {
        const shareId = decodeURIComponent(url.pathname.slice('/share/'.length));
        const entry = await findByShareId(env, shareId);
        if (!isPrivateFile(entry)) return fail(request, 'That share link is not valid.', 404);
        if (entry.shareExpires && Date.now() > Number(entry.shareExpires)) {
          return fail(request, 'That share link has expired.', 410);
        }
        return streamAsset(env, entry, request);
      }

      if (url.pathname.startsWith('/file/') && request.method === 'DELETE') {
        if (!(await requireAuth(env, request))) {
          return fail(request, 'Your session has expired. Unlock the store again.', 401);
        }
        const id = decodeURIComponent(url.pathname.slice('/file/'.length));
        // Catalogue first: if this fails the entry still points at a live
        // release, instead of a live entry pointing at a deleted release.
        const removed = await updateCatalogue(env, (items) => {
          const entry = items.find((item) => item.id === id);
          if (!entry) throw httpError('That app is not in the catalogue.', 404);
          return { items: items.filter((item) => item.id !== id), result: entry };
        });
        let warning = null;
        if (removed.releaseId && !(await deleteRelease(env, removed.releaseId))) {
          warning = 'Removed from the catalogue, but its stored build could not be deleted.';
        }
        return json(request, { ok: true, removed: id, warning: warning || undefined });
      }

      return fail(request, 'Unknown route.', 404);
    } catch (err) {
      const status = err && Number.isInteger(err.status) && err.status >= 400 && err.status < 600
        ? err.status
        : 500;
      const message = status < 500 && err && err.message
        ? err.message
        : (status === 503 && err && err.message ? err.message : 'Something went wrong.');
      return fail(request, message, status);
    }
  }
};

export class LoginGuard {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  backoffFor(fails) {
    // LOCKOUT_FREE_ATTEMPTS = number of wrong passwords answered normally
    // before backoff starts (wrangler.toml, README and this default agree).
    const free = parseInt(this.env.LOCKOUT_FREE_ATTEMPTS || '4', 10);
    const base = Number.isFinite(free) && free >= 0 ? free : 4;
    if (fails <= base) return 0;
    if (fails <= base + 2) return 10;
    if (fails <= base + 5) return 60;
    if (fails <= base + 9) return 300;
    return 900;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const now = Date.now();
    let state = (await this.state.storage.get('lock')) || { fails: 0, blockedUntil: 0 };

    if (url.pathname === '/check') {
      const blockedUntil = Number(state.blockedUntil || 0);
      const locked = blockedUntil > now;
      return new Response(JSON.stringify({
        locked,
        retryAfter: locked ? Math.ceil((blockedUntil - now) / 1000) : 0
      }), { headers: { 'Content-Type': 'application/json' } });
    }

    const ok = url.searchParams.get('ok') === 'true';
    if (ok) {
      state = { fails: 0, blockedUntil: 0 };
    } else {
      state.fails = (Number(state.fails) || 0) + 1;
      const wait = this.backoffFor(state.fails);
      state.blockedUntil = wait ? now + wait * 1000 : 0;
    }
    await this.state.storage.put('lock', state);
    return new Response(JSON.stringify({
      ok,
      fails: state.fails,
      locked: Number(state.blockedUntil || 0) > Date.now()
    }), { headers: { 'Content-Type': 'application/json' } });
  }
}

// Exported for the test suite only.
export const __test = {
  slugify,
  formatSize,
  safeFileName,
  sanitizeVersion,
  validateEntry,
  validateMeta,
  publicView,
  signToken,
  verifyToken,
  corsHeaders,
  takeLimit,
  guardCheck,
  updateCatalogue,
  REMEMBER_TTL,
  MAX_WORKER_UPLOAD
};
