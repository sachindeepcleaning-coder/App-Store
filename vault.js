window.Vault = (function () {
  'use strict';

  var CONFIG = window.STORE_CONFIG || {};
  var TOKEN_KEY = 'sachin-appstore-session';
  var TOKEN_EXPIRES_KEY = 'sachin-appstore-session-expires';
  // Remember-me was removed: every new visit asks for the password.
  // Delete tokens stored by older versions so they can never unlock again.
  var REMEMBER_KEYS = ['sachin-appstore-remember', 'sasin-appstore-remember'];
  // Pre-rename keys ("sasin" typo). Read once, migrate, delete.
  var LEGACY_KEYS = {
    'sachin-appstore-session': 'sasin-appstore-token',
    'sachin-appstore-session-expires': 'sasin-appstore-token-expires'
  };
  var DEFAULT_URL = 'https://app-store.sachindeepcleaning.workers.dev';
  var MAX_WORKER_UPLOAD = 95 * 1024 * 1024;
  var MAX_LARGE_UPLOAD = 2 * 1024 * 1024 * 1024;
  var MAX_META_CHARS = 6000;

  function workerUrl() {
    return String(CONFIG.workerUrl || DEFAULT_URL).replace(/\/+$/, '');
  }

  function storageGet(storage, key) {
    try {
      var value = storage.getItem(key);
      if (value) return value;
      var legacy = LEGACY_KEYS[key];
      if (legacy) {
        value = storage.getItem(legacy);
        // The old session key collided with the GitHub-token key; only
        // migrate values that are actually store tokens.
        if (value && !/^\d+\.session\.[0-9a-f]+$/.test(value) &&
            !/^\d+$/.test(value)) {
          value = '';
        }
        if (value) {
          storage.setItem(key, value);
          storage.removeItem(legacy);
          return value;
        }
      }
    } catch (e) { /* ignore */ }
    return '';
  }

  function storageSet(storage, key, value) {
    try {
      if (value) storage.setItem(key, value);
      else storage.removeItem(key);
      if (LEGACY_KEYS[key]) {
        var legacyValue = storage.getItem(LEGACY_KEYS[key]) || '';
        if (/^\d+\.session\.[0-9a-f]+$/.test(legacyValue) ||
            /^\d+$/.test(legacyValue)) {
          storage.removeItem(LEGACY_KEYS[key]);
        }
      }
    } catch (e) { /* ignore */ }
  }

  // Tokens are "<expiryMs>.<payload>.<signature>"; the expiry is readable
  // client-side so an expired session token never counts as unlocked.
  function tokenExpiry(token) {
    var expiry = Number(String(token || '').split('.')[0]);
    return Number.isFinite(expiry) ? expiry : 0;
  }

  function clearRememberToken() {
    try {
      REMEMBER_KEYS.forEach(function (key) {
        window.localStorage.removeItem(key);
      });
    } catch (e) { /* ignore */ }
  }

  function sessionToken() {
    var stored = storageGet(window.sessionStorage, TOKEN_KEY);
    var expires = Number(storageGet(window.sessionStorage, TOKEN_EXPIRES_KEY) || 0);
    if (stored && expires > Date.now() && tokenExpiry(stored) > Date.now()) return stored;
    if (stored) clearSessionToken();
    return '';
  }

  function setSessionToken(value, expires) {
    storageSet(window.sessionStorage, TOKEN_KEY, value || '');
    storageSet(window.sessionStorage, TOKEN_EXPIRES_KEY, String(expires || 0));
  }

  function clearSessionToken() {
    storageSet(window.sessionStorage, TOKEN_KEY, '');
    storageSet(window.sessionStorage, TOKEN_EXPIRES_KEY, '');
  }

  // The x-app-meta header has a size budget: trim the description (the
  // only field that can realistically blow it) instead of failing.
  function encodeMeta(meta) {
    var copy = {};
    Object.keys(meta || {}).forEach(function (key) { copy[key] = meta[key]; });
    var encoded = JSON.stringify(copy);
    while (encoded.length > MAX_META_CHARS && copy.description) {
      copy.description = copy.description.slice(0, Math.floor(copy.description.length / 2));
      encoded = JSON.stringify(copy);
    }
    return encoded;
  }

  function request(path, options) {
    var opts = options || {};
    var headers = {};
    var body = opts.body;

    if (opts.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.json);
    }
    if (opts.meta) {
      headers['x-app-meta'] = encodeMeta(opts.meta);
    }
    if (opts.token) {
      headers['x-store-token'] = opts.token;
    }
    if (opts.rawContentType) {
      headers['Content-Type'] = opts.rawContentType;
    }

    return window.fetch(workerUrl() + path, {
      method: opts.method || 'GET',
      headers: headers,
      body: body
    }).then(function (res) {
      return res.text().then(function (text) {
        var data = {};
        if (text) {
          try { data = JSON.parse(text); } catch (e) { data = { error: text }; }
        }
        if (!res.ok) {
          var err = new Error(data.error || ('Request failed with ' + res.status));
          err.status = res.status;
          err.data = data;
          throw err;
        }
        return data;
      });
    });
  }

  // One password POST mints a short session token for this tab only.
  // The password is sent exactly as typed (no trimming), and nothing is
  // remembered on the device for a later visit.
  function requestOtp(email) {
    return request('/session', { method: 'POST', json: { email: email, action: 'request' } });
  }
  function unlock(email, otp) {
    clearRememberToken();
    return request('/session', {
      method: 'POST',
      json: { email: email, otp: otp }
    }).then(function (data) {
      clearRememberToken();
      setSessionToken(data.token, data.expires);
      return data;
    });
  }

  function isUnlocked() {
    clearRememberToken();
    return !!sessionToken();
  }

  function ensureToken() {
    clearRememberToken();
    var session = sessionToken();
    if (session) return Promise.resolve(session);
    return Promise.reject(new Error('Unlock the private store first.'));
  }

  function catalogue() {
    return ensureToken().then(function (tok) {
      return request('/catalogue', { token: tok });
    }).then(function (data) {
      return Array.isArray(data.apps) ? data.apps : [];
    });
  }

  // XHR sends a File/Blob straight from disk with real progress; fetch
  // would work too but cannot report upload progress. Crucially, neither
  // path loads the file into JS memory via arrayBuffer().
  function xhrUpload(url, headers, file, onProgress) {
    if (typeof window.XMLHttpRequest !== 'function') {
      return window.fetch(url, { method: 'POST', headers: headers, body: file })
        .then(function (res) {
          return res.text().then(function (text) {
            var data = {};
            try { data = JSON.parse(text); } catch (e) { data = {}; }
            if (!res.ok) {
              var err = new Error(data.error || data.message || ('Upload failed with ' + res.status));
              err.status = res.status;
              throw err;
            }
            return data;
          });
        });
    }
    return new Promise(function (resolve, reject) {
      var xhr = new window.XMLHttpRequest();
      xhr.open('POST', url);
      Object.keys(headers).forEach(function (key) { xhr.setRequestHeader(key, headers[key]); });
      if (xhr.upload && onProgress) {
        xhr.upload.onprogress = function (ev) {
          if (ev.lengthComputable && ev.total > 0) {
            onProgress(Math.round((ev.loaded / ev.total) * 100));
          }
        };
      }
      xhr.onload = function () {
        var data = {};
        try { data = JSON.parse(xhr.responseText || '{}'); } catch (e) { data = {}; }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(data);
        } else {
          var err = new Error(data.error || data.message || ('Upload failed with ' + xhr.status));
          err.status = xhr.status;
          err.data = data;
          reject(err);
        }
      };
      xhr.onerror = function () { reject(new Error('Upload failed. Check your connection and try again.')); };
      xhr.send(file);
    });
  }

  function upload(meta, file, onProgress) {
    return ensureToken().then(function (tok) {
      return xhrUpload(workerUrl() + '/upload', {
        'Content-Type': file.type || 'application/octet-stream',
        'x-store-token': tok,
        'x-app-meta': encodeMeta(meta)
      }, file, onProgress);
    });
  }

  function createRelease(meta) {
    return ensureToken().then(function (tok) {
      return request('/release', { method: 'POST', token: tok, meta: meta });
    });
  }

  function recordEntry(entry) {
    return ensureToken().then(function (tok) {
      return request('/catalogue', { method: 'POST', token: tok, json: { entry: entry } });
    });
  }

  // Best-effort cleanup so a failed large upload doesn't orphan a release.
  function deleteGithubRelease(owner, repo, releaseId, githubToken) {
    if (!releaseId || !githubToken) return Promise.resolve();
    return window.fetch(
      'https://api.github.com/repos/' + owner + '/' + repo + '/releases/' + releaseId,
      {
        method: 'DELETE',
        headers: {
          'Authorization': 'Bearer ' + githubToken,
          'X-GitHub-Api-Version': '2022-11-28'
        }
      }
    ).catch(function () { /* best effort */ });
  }

  function uploadLarge(meta, file, githubToken, onProgress) {
    if (file.size > MAX_LARGE_UPLOAD) {
      return Promise.reject(new Error('Files over 2 GB cannot be stored as release assets.'));
    }
    var owner = meta.owner || 'sachindeepcleaning-coder';
    var repo = meta.repo || 'my-apps';
    return createRelease(meta).then(function (release) {
      owner = release.owner || owner;
      repo = release.repo || repo;
      if (onProgress) onProgress('Uploading ' + file.name + ' directly to GitHub');
      return xhrUpload(
        'https://uploads.github.com/repos/' + owner + '/' + repo +
          '/releases/' + release.releaseId + '/assets?name=' + encodeURIComponent(release.fileName),
        {
          'Authorization': 'Bearer ' + githubToken,
          'Content-Type': 'application/octet-stream',
          'X-GitHub-Api-Version': '2022-11-28'
        },
        file,
        function (percent) {
          if (onProgress) onProgress('Uploading ' + file.name + ' directly to GitHub (' + percent + '%)');
        }
      ).then(function (asset) {
        var entry = {
          id: meta.id,
          name: meta.name,
          developer: meta.developer,
          category: meta.category,
          version: meta.version,
          size: meta.size,
          sizeBytes: file.size,
          description: meta.description,
          website: meta.website || '',
          fileName: asset.name || release.fileName,
          releaseId: release.releaseId,
          assetId: asset.id,
          updated: new Date().toISOString().slice(0, 10),
          featured: !!meta.featured,
          source: 'private'
        };
        return recordEntry(entry).then(function () { return entry; });
      }).catch(function (err) {
        // Asset upload or catalogue write failed: remove the release so
        // it doesn't linger as an orphaned, unlisted build.
        return deleteGithubRelease(owner, repo, release.releaseId, githubToken)
          .then(function () { throw err; });
      });
    });
  }

  function ticket(id) {
    return ensureToken().then(function (tok) {
      return request('/ticket/' + encodeURIComponent(id), { method: 'POST', token: tok });
    });
  }

  function share(id, options) {
    var opts = options || {};
    return ensureToken().then(function (tok) {
      return request('/share', {
        method: 'POST',
        token: tok,
        json: { id: id, rotate: !!opts.rotate, expiresInDays: opts.expiresInDays || 0 }
      });
    });
  }

  function revokeShare(shareId) {
    return ensureToken().then(function (tok) {
      return request('/share/' + encodeURIComponent(shareId), { method: 'DELETE', token: tok });
    });
  }

  function remove(id) {
    return ensureToken().then(function (tok) {
      return request('/file/' + encodeURIComponent(id), { method: 'DELETE', token: tok });
    });
  }

  function shareUrl(shareId) {
    return shareId ? (workerUrl() + '/share/' + shareId) : '';
  }

  function lock() {
    clearSessionToken();
    clearRememberToken();
  }

  // Clean up any remember token left by an older version on first load.
  clearRememberToken();

  return {
    workerUrl: workerUrl,
    sessionToken: sessionToken,
    unlock: unlock, requestOtp: requestOtp,
    isUnlocked: isUnlocked,
    lock: lock,
    catalogue: catalogue,
    upload: upload,
    uploadLarge: uploadLarge,
    recordEntry: recordEntry,
    ticket: ticket,
    share: share,
    revokeShare: revokeShare,
    shareUrl: shareUrl,
    remove: remove,
    maxWorkerUpload: MAX_WORKER_UPLOAD,
    maxLargeUpload: MAX_LARGE_UPLOAD
  };
})();
