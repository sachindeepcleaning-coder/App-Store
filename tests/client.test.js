import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { __test } from '../worker/index.js';

function makeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    _map: map
  };
}

function loadClient({ fetchImpl, xhrImpl } = {}) {
  const localStorage = makeStorage();
  const sessionStorage = makeStorage();
  const window = {
    localStorage,
    sessionStorage,
    fetch: fetchImpl || (async () => { throw new Error('no fetch stub'); }),
    XMLHttpRequest: xhrImpl,
    location: { href: 'https://sachinapp.store/' }
  };
  const sandbox = { window, console, Promise, Date, JSON, Math, Number, String, Object, Array, Error, URL, CustomEvent: class {} };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const file of ['store.js', 'vault.js']) {
    vm.runInContext(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), sandbox, { filename: file });
  }
  return { window, localStorage, sessionStorage, AppStore: window.AppStore, Vault: window.Vault };
}

function futureToken(payload = 'session') {
  return `${Date.now() + 60_000}.${payload}.sig`;
}

test('slugify/formatSize parity between store.js and worker', () => {
  const { AppStore } = loadClient();
  for (const input of ['My Cool App!', '  --Weird__Name--  ', '', 'a'.repeat(100), 'Ünïcode App']) {
    assert.equal(AppStore.slugify(input), __test.slugify(input), `slugify(${input})`);
  }
  for (const bytes of [0, 512, 1024, 1536, 5 * 1024 * 1024, 3 * 1024 * 1024 * 1024]) {
    assert.equal(AppStore.formatSize(bytes), __test.formatSize(bytes), `formatSize(${bytes})`);
  }
});

test('remember token never counts as unlocked and is cleared', () => {
  const { Vault, localStorage } = loadClient();
  localStorage.setItem('sachin-appstore-remember', futureToken('remember'));
  localStorage.setItem('sasin-appstore-remember', futureToken('remember'));
  assert.equal(Vault.isUnlocked(), false);
  assert.equal(localStorage.getItem('sachin-appstore-remember'), null);
  assert.equal(localStorage.getItem('sasin-appstore-remember'), null);
  assert.equal(Vault.rememberToken, undefined);
});

test('valid session token counts as unlocked (boot restore)', () => {
  const { Vault, sessionStorage } = loadClient();
  const token = futureToken();
  sessionStorage.setItem('sachin-appstore-session', token);
  sessionStorage.setItem('sachin-appstore-session-expires', String(Date.now() + 60_000));
  assert.equal(Vault.isUnlocked(), true);
  assert.equal(Vault.sessionToken(), token);
});

test('GitHub PAT is session-only and legacy persisted tokens are deleted', () => {
  const { AppStore, localStorage, sessionStorage } = loadClient();
  localStorage.setItem('sasin-appstore-token', 'ghp_legacy');
  assert.equal(AppStore.getToken(), '');
  assert.equal(localStorage.getItem('sasin-appstore-token'), null);

  AppStore.setToken('ghp_new');
  assert.equal(sessionStorage.getItem('sachin-appstore-github-token'), 'ghp_new');
  assert.equal(localStorage.getItem('sachin-appstore-github-token'), null);
  assert.equal(AppStore.getToken(), 'ghp_new');
});

test('unlock sends password untrimmed, one POST, stores no remember token', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({
      ok: true,
      token: futureToken(),
      expires: Date.now() + 60_000
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const { Vault, localStorage, sessionStorage } = loadClient({ fetchImpl });
  localStorage.setItem('sachin-appstore-remember', futureToken('remember'));
  await Vault.unlock('  spaced password  ');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.password, '  spaced password  ');
  assert.equal('remember' in calls[0].body, false);
  assert.equal(localStorage.getItem('sachin-appstore-remember'), null);
  assert.ok(sessionStorage.getItem('sachin-appstore-session'));
});

test('upload meta header is truncated to fit the budget', async () => {
  const sent = [];
  class FakeXHR {
    constructor() { this.upload = {}; this.headers = {}; }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(k, v) { this.headers[k] = v; }
    send(body) {
      sent.push({ headers: this.headers, body });
      this.status = 200;
      this.responseText = JSON.stringify({ ok: true });
      this.onload();
    }
  }
  const { Vault, sessionStorage } = loadClient({ xhrImpl: FakeXHR });
  sessionStorage.setItem('sachin-appstore-session', futureToken());
  sessionStorage.setItem('sachin-appstore-session-expires', String(Date.now() + 60_000));
  const file = { name: 'a.apk', size: 10, type: 'application/octet-stream' };
  await Vault.upload({ id: 'a', name: 'A', description: 'x'.repeat(50000) }, file);
  assert.ok(sent[0].headers['x-app-meta'].length <= 6000);
  assert.equal(sent[0].body, file, 'file sent as-is, not buffered');
});

test('uploadLarge streams the File (no arrayBuffer) and cleans up release on catalogue failure', async () => {
  const deleted = [];
  const fetchImpl = async (url, options = {}) => {
    const u = String(url);
    if (u.endsWith('/release')) {
      return new Response(JSON.stringify({
        ok: true, releaseId: 42, owner: 'owner', repo: 'my-apps', fileName: 'big.apk'
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.endsWith('/catalogue')) {
      return new Response(JSON.stringify({ ok: false, error: 'catalogue down' }), {
        status: 500, headers: { 'Content-Type': 'application/json' }
      });
    }
    if (u.includes('api.github.com') && options.method === 'DELETE') {
      deleted.push(u);
      return new Response(null, { status: 204 });
    }
    throw new Error('unexpected fetch ' + u);
  };
  const sent = [];
  class FakeXHR {
    constructor() { this.upload = {}; this.headers = {}; }
    open(method, url) { this.url = url; }
    setRequestHeader(k, v) { this.headers[k] = v; }
    send(body) {
      sent.push(body);
      if (this.upload.onprogress) this.upload.onprogress({ lengthComputable: true, loaded: 5, total: 10 });
      this.status = 201;
      this.responseText = JSON.stringify({ id: 99, name: 'big.apk' });
      this.onload();
    }
  }
  const { Vault, sessionStorage } = loadClient({ fetchImpl, xhrImpl: FakeXHR });
  sessionStorage.setItem('sachin-appstore-session', futureToken());
  sessionStorage.setItem('sachin-appstore-session-expires', String(Date.now() + 60_000));

  // No arrayBuffer method: the old implementation would have crashed.
  const file = { name: 'big.apk', size: 150 * 1024 * 1024, type: 'application/octet-stream' };
  const progress = [];
  await assert.rejects(
    Vault.uploadLarge(
      { id: 'big', name: 'Big', version: '1.0.0', size: '150 MB' },
      file, 'ghp_test', (msg) => progress.push(msg)
    ),
    /catalogue down/
  );
  assert.equal(sent[0], file, 'File object sent directly');
  assert.ok(progress.some((m) => m.includes('50%')), 'progress reported');
  assert.deepEqual(deleted, ['https://api.github.com/repos/owner/my-apps/releases/42']);
});

test('uploadLarge rejects files over 2 GB before creating a release', async () => {
  const { Vault } = loadClient();
  await assert.rejects(
    Vault.uploadLarge({ id: 'x', name: 'X' }, { name: 'huge.bin', size: 3 * 1024 * 1024 * 1024 }, 'tok'),
    /2 GB/
  );
});
