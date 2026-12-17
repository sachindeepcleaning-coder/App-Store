import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker, { __test, LoginGuard } from '../worker/index.js';

const realFetch = globalThis.fetch;

function b64(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}

function makeGuardBinding(env) {
  const instances = new Map();
  return {
    idFromName(name) { return name; },
    get(id) {
      if (!instances.has(id)) {
        const store = new Map();
        const state = {
          storage: {
            get: async (k) => store.get(k),
            put: async (k, v) => { store.set(k, v); }
          }
        };
        instances.set(id, new LoginGuard(state, env));
      }
      const guard = instances.get(id);
      return { fetch: (url) => guard.fetch(new Request(url)) };
    }
  };
}

function makeWorld(overrides = {}) {
  const state = {
    items: overrides.items || [],
    sha: 1,
    nextReleaseId: 100,
    nextAssetId: 200,
    releases: new Map(),
    deletedReleases: [],
    conflictOnce: false,
    failCataloguePut: false,
    assetContent: '0123456789'
  };
  const env = {
    STORE_PASSWORD: 'correct horse battery',
    TOKEN_SECRET: 'test-token-secret',
    GITHUB_OWNER: 'owner',
    GITHUB_REPO: 'my-apps',
    GITHUB_BRANCH: 'main',
    GITHUB_TOKEN: 'gh-test',
    PASSWORD_MIN_LENGTH: '10',
    LOCKOUT_FREE_ATTEMPTS: '4',
    LOGIN_LIMITER: { limit: async () => ({ success: true }) },
    WRITE_LIMITER: { limit: async () => ({ success: true }) },
    ...overrides.env
  };
  env.LOGIN_GUARD = overrides.guard || makeGuardBinding(env);

  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    const method = options.method || 'GET';
    const jsonRes = (data, status = 200) => new Response(JSON.stringify(data), {
      status, headers: { 'Content-Type': 'application/json' }
    });

    if (u.hostname === 'uploads.github.com') {
      const body = options.body;
      let size = 0;
      if (body) size = (await new Response(body).arrayBuffer()).byteLength;
      return jsonRes({ id: state.nextAssetId++, size }, 201);
    }
    if (u.pathname.endsWith('/contents/catalogue.json') && method === 'GET') {
      return jsonRes({ content: b64(JSON.stringify(state.items)), sha: String(state.sha) });
    }
    if (u.pathname.endsWith('/contents/catalogue.json') && method === 'PUT') {
      const body = JSON.parse(options.body);
      if (state.failCataloguePut) return jsonRes({ message: 'boom' }, 500);
      if (state.conflictOnce) {
        state.conflictOnce = false;
        // Simulate a concurrent edit landing first.
        state.items = [...state.items, { id: 'concurrent', name: 'Concurrent', source: 'link', url: 'https://example.com' }];
        state.sha += 1;
        return jsonRes({ message: 'sha does not match' }, 409);
      }
      if (body.sha !== String(state.sha)) return jsonRes({ message: 'sha does not match' }, 422);
      state.items = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
      state.sha += 1;
      return jsonRes({ content: { sha: String(state.sha) } });
    }
    if (u.pathname.endsWith('/releases') && method === 'POST') {
      const body = JSON.parse(options.body);
      const id = state.nextReleaseId++;
      state.releases.set(id, body);
      return jsonRes({ id, tag_name: body.tag_name }, 201);
    }
    const releaseMatch = u.pathname.match(/\/releases\/(\d+)$/);
    if (releaseMatch && method === 'DELETE') {
      state.deletedReleases.push(Number(releaseMatch[1]));
      state.releases.delete(Number(releaseMatch[1]));
      return new Response(null, { status: 204 });
    }
    const assetMatch = u.pathname.match(/\/releases\/assets\/(\d+)$/);
    if (assetMatch && method === 'GET') {
      const range = (options.headers || {}).Range;
      const content = state.assetContent;
      if (range) {
        const m = range.match(/^bytes=(\d*)-(\d*)$/);
        const start = m[1] === '' ? content.length - Number(m[2]) : Number(m[1]);
        const end = m[1] === '' || m[2] === '' ? content.length - 1 : Number(m[2]);
        if (start > end || start >= content.length) {
          return new Response('range not satisfiable', {
            status: 416, headers: { 'Content-Range': `bytes */${content.length}` }
          });
        }
        const slice = content.slice(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            'Content-Length': String(slice.length),
            'Content-Range': `bytes ${start}-${end}/${content.length}`
          }
        });
      }
      return new Response(content, { status: 200, headers: { 'Content-Length': String(content.length) } });
    }
    return jsonRes({ message: `unmocked ${method} ${u.pathname}` }, 404);
  };

  return { state, env };
}

function req(path, options = {}) {
  const headers = { Origin: 'https://sachinapp.store', ...(options.headers || {}) };
  let body = options.body;
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.json);
  }
  if (options.token) headers['x-store-token'] = options.token;
  if (options.meta) headers['x-app-meta'] = JSON.stringify(options.meta);
  return new Request('https://worker.example' + path, {
    method: options.method || 'GET', headers, body
  });
}

async function login(env, extra = {}) {
  const res = await worker.fetch(req('/session', {
    method: 'POST', json: { password: env.STORE_PASSWORD, ...extra }
  }), env);
  assert.equal(res.status, 200);
  return res.json();
}

afterEach(() => { globalThis.fetch = realFetch; });

test('GET / leaks neither repo name nor password length', async () => {
  const { env } = makeWorld();
  const res = await worker.fetch(req('/'), env);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal('repo' in data, false);
  assert.equal('passwordPolicy' in data, false);
  assert.equal(JSON.stringify(data).includes('my-apps'), false);
});

test('CORS is pinned to the store origin, localhost allowed for dev', async () => {
  const { env } = makeWorld();
  const evil = await worker.fetch(req('/', { headers: { Origin: 'https://evil.example' } }), env);
  assert.equal(evil.headers.get('access-control-allow-origin'), 'https://sachinapp.store');
  const local = await worker.fetch(req('/', { headers: { Origin: 'http://localhost:8000' } }), env);
  assert.equal(local.headers.get('access-control-allow-origin'), 'http://localhost:8000');
  const preflight = await worker.fetch(req('/catalogue', {
    method: 'OPTIONS', headers: { Origin: 'https://evil.example' }
  }), env);
  assert.notEqual(preflight.headers.get('access-control-allow-origin'), '*');
});

test('login mints only a session token; remember tokens are rejected', async () => {
  const { env } = makeWorld();
  const data = await login(env, { remember: true });
  assert.ok(data.token);
  assert.equal('rememberToken' in data, false);
  assert.equal('rememberExpires' in data, false);

  const remember = await __test.signToken(env, 'remember', 7 * 24 * 60 * 60 * 1000);
  const catalogue = await worker.fetch(req('/catalogue', { token: remember.token }), env);
  assert.equal(catalogue.status, 401);

  const rememberRoute = await worker.fetch(req('/remember', {
    method: 'POST', json: { password: env.STORE_PASSWORD }
  }), env);
  assert.equal(rememberRoute.status, 404);

  const rotated = { ...env, STORE_PASSWORD: 'a brand new password' };
  assert.equal(await __test.verifyToken(rotated, data.token, 'session'), false);
  // ...but the owner is not locked out: the new password signs in fine.
  const relogin = await login(rotated);
  assert.ok(relogin.token);
});

test('login fails closed when limiter or guard is unavailable', async () => {
  const noLimiter = makeWorld({ env: { LOGIN_LIMITER: undefined } });
  let res = await worker.fetch(req('/session', {
    method: 'POST', json: { password: noLimiter.env.STORE_PASSWORD }
  }), noLimiter.env);
  assert.equal(res.status, 503);

  const brokenLimiter = makeWorld({
    env: { LOGIN_LIMITER: { limit: async () => { throw new Error('down'); } } }
  });
  res = await worker.fetch(req('/session', {
    method: 'POST', json: { password: brokenLimiter.env.STORE_PASSWORD }
  }), brokenLimiter.env);
  assert.equal(res.status, 503);

  const noGuard = makeWorld({ guard: undefined });
  noGuard.env.LOGIN_GUARD = undefined;
  res = await worker.fetch(req('/session', {
    method: 'POST', json: { password: noGuard.env.STORE_PASSWORD }
  }), noGuard.env);
  assert.equal(res.status, 503);
});

test('lockout: first 4 failures free, 5th backs off (config/README/code agree)', async () => {
  const { env } = makeWorld();
  for (let i = 0; i < 4; i++) {
    const res = await worker.fetch(req('/session', {
      method: 'POST', json: { password: 'wrong password' }
    }), env);
    assert.equal(res.status, 401, `attempt ${i + 1}`);
  }
  const fifth = await worker.fetch(req('/session', {
    method: 'POST', json: { password: 'wrong password' }
  }), env);
  assert.equal(fifth.status, 401);
  const locked = await worker.fetch(req('/session', {
    method: 'POST', json: { password: env.STORE_PASSWORD }
  }), env);
  assert.equal(locked.status, 429);
});

test('catalogue projection passes link fields through', async () => {
  const { env } = makeWorld({
    items: [
      { id: 'linked', name: 'Linked', source: 'link', url: 'https://example.com/app', website: 'https://example.com', icon: 'https://example.com/i.png' },
      { id: 'priv', name: 'Priv', source: 'private', releaseId: 1, assetId: 2, fileName: 'p.apk', website: 'https://example.com' }
    ]
  });
  const { token } = await login(env);
  const res = await worker.fetch(req('/catalogue', { token }), env);
  const { apps } = await res.json();
  const linked = apps.find((a) => a.id === 'linked');
  assert.equal(linked.source, 'link');
  assert.equal(linked.url, 'https://example.com/app');
  assert.equal(linked.website, 'https://example.com');
  assert.equal(linked.icon, 'https://example.com/i.png');
  const priv = apps.find((a) => a.id === 'priv');
  assert.equal(priv.source, 'private');
  assert.equal(priv.website, 'https://example.com');
  assert.equal('assetId' in priv, false);
  assert.equal('releaseId' in priv, false);
});

test('POST /catalogue validates schema and strips client share state', async () => {
  const { state, env } = makeWorld();
  const { token } = await login(env);
  const post = (entry) => worker.fetch(req('/catalogue', {
    method: 'POST', token, json: { entry }
  }), env);

  let res = await post({ id: 'x', name: 'X', source: 'link', url: 'javascript:alert(1)' });
  assert.equal(res.status, 400);
  res = await post({ id: 'x', name: 'X', source: 'private' });
  assert.equal(res.status, 400, 'private without asset rejected');
  res = await post({ id: 'x', name: 'X', source: 'bogus', url: 'https://example.com' });
  assert.equal(res.status, 400);
  res = await post({
    id: 'linked', name: 'Linked', source: 'link', url: 'https://example.com/app',
    shareId: 'attacker-chosen', assetId: 999, evil: 'field'
  });
  assert.equal(res.status, 200);
  const stored = state.items.find((i) => i.id === 'linked');
  assert.equal(stored.shareId, undefined);
  assert.equal(stored.assetId, undefined);
  assert.equal(stored.evil, undefined);
});

test('catalogue conflict retry re-reads and reapplies, preserving concurrent edit', async () => {
  const { state, env } = makeWorld();
  state.conflictOnce = true;
  const { token } = await login(env);
  const res = await worker.fetch(req('/catalogue', {
    method: 'POST', token,
    json: { entry: { id: 'mine', name: 'Mine', source: 'link', url: 'https://example.com' } }
  }), env);
  assert.equal(res.status, 200);
  assert.ok(state.items.some((i) => i.id === 'mine'));
  assert.ok(state.items.some((i) => i.id === 'concurrent'), 'concurrent edit preserved');
});

test('upload replaces entry and deletes superseded release; version sanitised in tag', async () => {
  const { state, env } = makeWorld({
    items: [{ id: 'app', name: 'App', source: 'private', releaseId: 55, assetId: 66, fileName: 'old.apk', shareId: 'keepme' }]
  });
  const { token } = await login(env);
  const res = await worker.fetch(req('/upload', {
    method: 'POST', token,
    meta: { id: 'app', idTyped: true, name: 'App', version: '1.0 beta/../x', fileName: 'new.apk', website: 'https://example.com' },
    body: new Uint8Array([1, 2, 3, 4])
  }), env);
  assert.equal(res.status, 200);
  const entry = state.items.find((i) => i.id === 'app');
  assert.notEqual(entry.releaseId, 55);
  assert.equal(entry.shareId, 'keepme', 'share state preserved');
  assert.equal(entry.website, 'https://example.com');
  assert.deepEqual(state.deletedReleases, [55]);
  const tag = [...state.releases.values()][0].tag_name;
  assert.match(tag, /^app-v[A-Za-z0-9._-]+-\d+$/);
  assert.equal(tag.includes('..'), false);
  assert.equal(tag.includes('/'), false);
  assert.equal(tag.includes(' '), false);
});

test('catalogue-write failure after upload deletes the new release (no orphan)', async () => {
  const { state, env } = makeWorld();
  const { token } = await login(env);
  state.failCataloguePut = true;
  const res = await worker.fetch(req('/upload', {
    method: 'POST', token,
    meta: { id: 'app', idTyped: true, name: 'App', version: '1.0.0', fileName: 'a.apk' },
    body: new Uint8Array([1, 2, 3])
  }), env);
  assert.equal(res.status, 500);
  assert.equal(state.deletedReleases.length, 1);
  assert.equal(state.releases.size, 0);
});

test('oversized x-app-meta header is rejected with a clear error', async () => {
  const { env } = makeWorld();
  const { token } = await login(env);
  const res = await worker.fetch(req('/release', {
    method: 'POST', token,
    meta: { id: 'app', name: 'App', description: 'x'.repeat(9000) }
  }), env);
  assert.equal(res.status, 413);
});

test('downloads support Range and HEAD; link apps cannot mint tickets/shares', async () => {
  const { env } = makeWorld({
    items: [
      { id: 'priv', name: 'Priv', source: 'private', releaseId: 1, assetId: 2, fileName: 'p.bin' },
      { id: 'linked', name: 'Linked', source: 'link', url: 'https://example.com' }
    ]
  });
  const { token } = await login(env);

  let res = await worker.fetch(req('/ticket/linked', { method: 'POST', token, json: {} }), env);
  assert.equal(res.status, 400);
  res = await worker.fetch(req('/share', { method: 'POST', token, json: { id: 'linked' } }), env);
  assert.equal(res.status, 400);

  res = await worker.fetch(req('/ticket/priv', { method: 'POST', token, json: {} }), env);
  const { url } = await res.json();
  const path = new URL(url).pathname + new URL(url).search;

  const ranged = await worker.fetch(req(path, { headers: { Range: 'bytes=2-5' } }), env);
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(ranged.headers.get('accept-ranges'), 'bytes');
  assert.equal(await ranged.text(), '2345');

  const head = await worker.fetch(req(path, { method: 'HEAD' }), env);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '10');
  assert.equal(await head.text(), '');
});

test('share links default to 30-day expiry', async () => {
  const { state, env } = makeWorld({
    items: [{ id: 'priv', name: 'Priv', source: 'private', releaseId: 1, assetId: 2, fileName: 'p.bin' }]
  });
  const { token } = await login(env);
  const before = Date.now();
  const res = await worker.fetch(req('/share', { method: 'POST', token, json: { id: 'priv' } }), env);
  const data = await res.json();
  const days = (data.expires - before) / (24 * 60 * 60 * 1000);
  assert.ok(days > 29.9 && days <= 30.1, `expires in ~30 days, got ${days}`);
  assert.ok(state.items[0].shareId);
});

test('delete removes catalogue entry before deleting release', async () => {
  const { state, env } = makeWorld({
    items: [{ id: 'priv', name: 'Priv', source: 'private', releaseId: 77, assetId: 2, fileName: 'p.bin' }]
  });
  const { token } = await login(env);
  state.failCataloguePut = true;
  let res = await worker.fetch(req('/file/priv', { method: 'DELETE', token }), env);
  assert.equal(res.status, 500);
  assert.deepEqual(state.deletedReleases, [], 'release kept when catalogue write fails');
  assert.equal(state.items.length, 1);

  state.failCataloguePut = false;
  res = await worker.fetch(req('/file/priv', { method: 'DELETE', token }), env);
  assert.equal(res.status, 200);
  assert.deepEqual(state.deletedReleases, [77]);
  assert.equal(state.items.length, 0);
});

test('validateEntry / sanitizeVersion units', () => {
  assert.equal(__test.sanitizeVersion(' 1.2.3 '), '1.2.3');
  assert.equal(__test.sanitizeVersion('../../etc'), 'etc');
  assert.equal(__test.sanitizeVersion(''), '1.0.0');
  const { entry, error } = __test.validateEntry({
    name: 'A'.repeat(500), source: 'link', url: 'https://example.com', description: 'd'.repeat(5000)
  });
  assert.equal(error, undefined);
  assert.equal(entry.name.length, 120);
  assert.equal(entry.description.length, 2000);
});
