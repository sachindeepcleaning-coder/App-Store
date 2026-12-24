  (function () {
    var LOCAL_APPS = [];
    var PRIVATE_APPS = [];
    var blobUrls = {};
    var grid = document.getElementById('grid');
    var chips = document.getElementById('chips');
    var countEl = document.getElementById('resultCount');
    var dlList = document.getElementById('dlList');
    var toast = document.getElementById('toast');
    var search = document.getElementById('search');
    var activeCat = 'All';
    var toastTimer = null;

    function esc(value) {
      return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function safeUrl(value, allowed) {
      var raw = String(value == null ? '' : value).trim();
      if (!raw) return '';
      var schemes = allowed || ['http:', 'https:', 'mailto:'];
      try {
        var parsed = new URL(raw, window.location.href);
        if (schemes.indexOf(parsed.protocol) !== -1) return raw;
      } catch (e) {
        return '';
      }
      return '';
    }


    function hueFor(id) {
      var s = String(id || '');
      var h = 0x811c9dc5;
      for (var i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
      }
      return h % 360;
    }

    function iconHtml(app) {
      var hue = hueFor(app.id);
      var bg = 'linear-gradient(135deg, hsl(' + hue + ', 78%, 66%), hsl(' + ((hue + 48) % 360) + ', 80%, 56%))';
      var iconSrc = safeUrl(app.icon, ['http:', 'https:']);
      if (iconSrc) {
        return '<span class="app-icon"><img src="' + esc(iconSrc) + '" alt="' + esc(app.name) + ' icon" loading="lazy"></span>';
      }
      var letter = String(app.name || '?').trim().charAt(0).toUpperCase();
      return '<span class="app-icon" style="background:' + bg + '" aria-hidden="true">' + esc(letter) + '</span>';
    }

    function sizeToMb(size) {
      if (!size) return 0;
      var m = String(size).match(/([\d.]+)\s*(kb|mb|gb)/i);
      if (!m) return 0;
      var n = parseFloat(m[1]);
      var unit = m[2].toLowerCase();
      if (unit === 'kb') return n / 1024;
      if (unit === 'gb') return n * 1024;
      return n;
    }

    function isNew(app) {
      if (!app.updated) return false;
      var then = new Date(app.updated).getTime();
      if (isNaN(then)) return false;
      return (Date.now() - then) < (14 * 24 * 60 * 60 * 1000);
    }

    function showToast(message) {
      toast.textContent = message;
      toast.classList.add('show');
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(function () {
        toast.classList.remove('show');
      }, 1900);
    }

    function copyText(text) {
      if (navigator.clipboard && window.isSecureContext) {
        return navigator.clipboard.writeText(text);
      }
      return new Promise(function (resolve, reject) {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        var ok = false;
        try {
          ok = document.execCommand('copy');
        } catch (e) {
          ok = false;
        }
        document.body.removeChild(ta);
        ok ? resolve() : reject(new Error('copy failed'));
      });
    }

    function renderChips(categories) {
      var html = '';
      var all = ['All'].concat(categories);
      all.forEach(function (cat) {
        html += '<button type="button" class="chip' + (cat === activeCat ? ' active' : '') + '" data-cat="' + esc(cat) + '">' + esc(cat) + '</button>';
      });
      chips.innerHTML = html;
      chips.querySelectorAll('.chip').forEach(function (btn) {
        btn.addEventListener('click', function () {
          activeCat = btn.getAttribute('data-cat');
          renderChips(categories);
          render();
        });
      });
    }

    function catalog() {
      return LOCAL_APPS.concat(PRIVATE_APPS);
    }

    function fileUrl(app) {
      if (app.source === 'local') {
        if (!app.file) return null;
        if (!blobUrls[app.id]) {
          blobUrls[app.id] = URL.createObjectURL(app.file);
        }
        return blobUrls[app.id];
      }
      return null;
    }

    function handlePrivateError(err, action) {
      var message = err && err.message ? err.message : '';
      if (err && err.status === 401) {
        lockStore();
        return;
      }
      if (/unlock/i.test(message) && window.AppStoreUI) {
        window.AppStoreUI.showPrivate('Unlock the private store to ' + action + '.');
        return;
      }
      showToast(message || ('Could not ' + action));
    }

    function cardHtml(app) {
      var isPrivate = app.source === 'private';
      var isLink = app.source === 'link';
      var linkUrl = isLink ? safeUrl(app.url, ['http:', 'https:']) : '';
      var url = fileUrl(app);
      var hasFile = !!url;
      var tags = '';
      if (isPrivate) tags += '<span class="tag private-badge">Private</span>';
      if (isLink) tags += '<span class="tag link-badge">Link</span>';
      if (app.source === 'local') tags += '<span class="tag local-badge">On this device</span>';
      if (app.featured) tags += '<span class="tag tag-featured">Featured</span>';
      if (isNew(app)) tags += '<span class="tag tag-new">New</span>';
      if (app.category) tags += '<span class="tag">' + esc(app.category) + '</span>';
      if (app.version) tags += '<span class="tag">v' + esc(app.version) + '</span>';
      if (app.size) tags += '<span class="tag">' + esc(app.size) + '</span>';

      var dlHref = safeUrl(url, ['http:', 'https:', 'blob:']);
      var download = isLink
        ? (linkUrl
          ? '<a class="btn btn-primary btn-sm" href="' + esc(linkUrl) + '" target="_blank" rel="noopener">Open link</a>'
          : '<button class="btn btn-ghost btn-sm" type="button" disabled>Not uploaded</button>')
        : (isPrivate
          ? '<button class="btn btn-primary btn-sm" type="button" data-private-dl="' + esc(app.id) + '">Download</button>'
          : (hasFile && dlHref
            ? '<a class="btn btn-primary btn-sm" href="' + esc(dlHref) + '" download>Download</a>'
            : '<button class="btn btn-ghost btn-sm" type="button" disabled>Not uploaded</button>'));

      var share = isLink
        ? (linkUrl ? '<button class="btn btn-ghost btn-sm" type="button" data-link-share="' + esc(linkUrl) + '">Copy link</button>' : '')
        : (isPrivate
          ? '<button class="btn btn-ghost btn-sm" type="button" data-share="' + esc(app.id) + '">Share</button>'
          : '');

      var siteUrl = safeUrl(app.website, ['http:', 'https:', 'mailto:']);
      var website = siteUrl
        ? '<a class="btn btn-ghost btn-sm" href="' + esc(siteUrl) + '" target="_blank" rel="noopener">Site</a>'
        : '';

      var remove = (app.source === 'local' || isPrivate || isLink)
        ? '<button class="btn btn-ghost btn-sm" type="button" data-remove="' + esc(app.id) + '" data-source="' + esc(isLink ? 'private' : app.source) + '">Remove</button>'
        : '';

      return '<article class="app-card">' +
        '<div class="app-top">' +
          iconHtml(app) +
          '<div class="app-meta">' +
            '<h3 class="app-name">' + esc(app.name) + '</h3>' +
            '<p class="app-dev">' + esc(app.developer || 'Sachin') + '</p>' +
          '</div>' +
        '</div>' +
        '<p class="app-desc">' + esc(app.description || 'No description provided yet.') + '</p>' +
        '<div class="app-tags">' + tags + '</div>' +
        '<div class="app-actions">' + download + share + website + remove + '</div>' +
      '</article>';
    }

    function render() {
      var all = catalog();
      var query = (search.value || '').trim().toLowerCase();
      var list = all.filter(function (app) {
        if (activeCat !== 'All' && app.category !== activeCat) return false;
        if (!query) return true;
        var haystack = [app.name, app.developer, app.category, app.description, app.version]
          .join(' ').toLowerCase();
        return haystack.indexOf(query) !== -1;
      });

      if (!list.length) {
        grid.innerHTML = '<div class="empty">' +
          '<h3>' + (all.length ? 'No apps match that search' : 'No apps yet') + '</h3>' +
          '<p>' + (all.length
            ? 'Try a different name, category or developer.'
            : 'Hit Upload to add your first app, or publish one with the Upload button.') + '</p>' +
        '</div>';
      } else {
        grid.innerHTML = list.map(cardHtml).join('');
      }

      grid.querySelectorAll('[data-remove]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var id = btn.getAttribute('data-remove');
          var source = btn.getAttribute('data-source') || 'local';
          var app = catalog().filter(function (a) { return a.id === id; })[0];
          var label = app && app.name ? app.name : id;
          var warning = source === 'private'
            ? 'Remove "' + label + '" from your private store? Its stored build will be deleted. This cannot be undone.'
            : 'Remove "' + label + '" from this device? This cannot be undone.';
          if (!window.confirm(warning)) return;
          btn.disabled = true;
          var promise = source === 'private'
            ? window.Vault.remove(id)
            : window.AppStore.deleteLocal(id);
          promise.then(function (result) {
            showToast(result && result.warning ? result.warning : 'Removed');
            refreshAll();
          }).catch(function (err) {
            btn.disabled = false;
            showToast(err && err.message ? err.message : 'Could not remove that app');
          });
        });
      });

      grid.querySelectorAll('[data-private-dl]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var id = btn.getAttribute('data-private-dl');
          btn.disabled = true;
          window.Vault.ticket(id).then(function (data) {
            var target = safeUrl(data.url, ['http:', 'https:']);
            if (!target) throw new Error('That download link looked wrong.');
            window.location.href = target;
          }).catch(function (err) {
            handlePrivateError(err, 'download it');
          }).then(function () {
            btn.disabled = false;
          });
        });
      });

      grid.querySelectorAll('[data-share]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var id = btn.getAttribute('data-share');
          btn.disabled = true;
          window.Vault.share(id, { expiresInDays: 30 }).then(function (data) {
            return copyText(data.url).then(function () {
              showToast('Share link copied. It expires in 30 days.');
            }).catch(function () {
              showToast('Share link: ' + data.url);
            });
          }).catch(function (err) {
            handlePrivateError(err, 'create a share link');
          }).then(function () {
            btn.disabled = false;
            refreshAll();
          });
        });
      });

      grid.querySelectorAll('[data-link-share]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          copyText(btn.getAttribute('data-link-share')).then(function () {
            showToast('Link copied to clipboard');
          }).catch(function () {
            showToast('Copy failed - select the link manually');
          });
        });
      });

      countEl.textContent = list.length === all.length
        ? all.length + (all.length === 1 ? ' app' : ' apps')
        : list.length + ' of ' + all.length + ' apps';
    }

    function renderDownloads() {
      var all = catalog();
      if (!all.length) {
        dlList.innerHTML = '<div class="dl-row"><span class="dl-none">No apps yet. Links will appear here once you upload one.</span></div>';
        return;
      }
      dlList.innerHTML = all.map(function (app) {
        var hue = hueFor(app.id);
        var bg = 'linear-gradient(135deg, hsl(' + hue + ', 78%, 66%), hsl(' + ((hue + 48) % 360) + ', 80%, 56%))';
        var panelIcon = safeUrl(app.icon, ['http:', 'https:']);
        var icon = panelIcon
          ? '<span class="dl-app-icon"><img src="' + esc(panelIcon) + '" alt="" loading="lazy"></span>'
          : '<span class="dl-app-icon" style="background:' + bg + '" aria-hidden="true">' + esc(String(app.name || '?').trim().charAt(0).toUpperCase()) + '</span>';

        var isLocal = app.source === 'local';
        var isPrivate = app.source === 'private';
        var isLink = app.source === 'link';
        var linkUrl = isLink ? safeUrl(app.url, ['http:', 'https:']) : '';
        var url = fileUrl(app);
        var shareLink = isPrivate && app.shareId ? window.Vault.shareUrl(app.shareId) : '';

        var link = isLink
          ? (linkUrl
            ? '<span class="dl-link"><a href="' + esc(linkUrl) + '" target="_blank" rel="noopener">' + esc(linkUrl) + '</a></span>'
            : '<span class="dl-link dl-none">No link saved</span>')
          : (isLocal
            ? '<span class="dl-link dl-none">Saved on this device, no public link</span>'
            : (isPrivate
              ? (shareLink
                ? '<span class="dl-link"><a href="' + esc(shareLink) + '" target="_blank" rel="noopener">' + esc(shareLink) + '</a></span>'
                : '<span class="dl-link dl-none">Private. Use Share on the card to create a link.</span>')
              : '<span class="dl-link dl-none">No file uploaded yet</span>'));

        var actions;
        if (isLink) {
          actions = linkUrl ? '<button class="btn btn-ghost btn-sm" type="button" data-copy="' + esc(linkUrl) + '">Copy link</button>' : '';
        } else if (isLocal) {
          actions = safeUrl(url, ['http:', 'https:', 'blob:'])
            ? '<a class="btn btn-ghost btn-sm" href="' + esc(safeUrl(url, ['http:', 'https:', 'blob:'])) + '" download>Save file</a>'
            : '';
        } else if (isPrivate) {
          actions = '<button class="btn btn-ghost btn-sm" type="button" data-share="' + esc(app.id) + '">'
            + (shareLink ? 'Copy share link' : 'Create share link') + '</button>'
            + (shareLink
              ? '<button class="btn btn-ghost btn-sm" type="button" data-revoke="' + esc(app.shareId) + '">Revoke</button>'
              : '');
        } else {
          actions = '';
        }

        return '<div class="dl-row">' +
          '<div class="dl-app">' + icon +
            '<div><div class="dl-app-name">' + esc(app.name) + '</div>' +
            '<div class="dl-app-sub">' + esc(app.version ? 'v' + app.version : (isLink ? 'Link' : 'No version')) +
              (app.size ? ' · ' + esc(app.size) : '') +
              (app.updated ? ' · ' + esc(app.updated) : '') +
              (isLocal ? ' · on this device' : '') + '</div></div>' +
          '</div>' +
          link +
          '<div class="dl-actions">' + actions + '</div>' +
        '</div>';
      }).join('');

      dlList.querySelectorAll('[data-copy]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          copyText(btn.getAttribute('data-copy')).then(function () {
            showToast('Link copied to clipboard');
          }).catch(function () {
            showToast('Copy failed - select the link manually');
          });
        });
      });

      dlList.querySelectorAll('[data-revoke]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var shareId = btn.getAttribute('data-revoke');
          btn.disabled = true;
          window.Vault.revokeShare(shareId).then(function () {
            showToast('Share link revoked');
            refreshAll();
          }).catch(function (err) {
            btn.disabled = false;
            handlePrivateError(err, 'revoke the share link');
          });
        });
      });

      dlList.querySelectorAll('[data-share]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var id = btn.getAttribute('data-share');
          btn.disabled = true;
          window.Vault.share(id, { expiresInDays: 30 }).then(function (data) {
            return copyText(data.url).then(function () {
              showToast('Share link copied. It expires in 30 days.');
            }).catch(function () {
              showToast('Share link: ' + data.url);
            });
          }).catch(function (err) {
            handlePrivateError(err, 'create a share link');
          }).then(function () {
            btn.disabled = false;
            refreshAll();
          });
        });
      });
    }

    function renderStats() {
      var cats = [];
      var total = 0;
      catalog().forEach(function (app) {
        if (app.category && cats.indexOf(app.category) === -1) cats.push(app.category);
        total += sizeToMb(app.size);
      });
      document.getElementById('statApps').textContent = catalog().length;
      document.getElementById('statCats').textContent = cats.length;
      document.getElementById('statSize').textContent = (total >= 1024 ? (total / 1024).toFixed(1) + ' GB' : Math.round(total) + ' MB');
    }

    document.getElementById('year').textContent = new Date().getFullYear();

    function renderAll() {
      var categories = [];
      catalog().forEach(function (app) {
        if (app.category && categories.indexOf(app.category) === -1) categories.push(app.category);
      });
      if (activeCat !== 'All' && categories.indexOf(activeCat) === -1) activeCat = 'All';
      renderChips(categories);
      render();
      renderDownloads();
      renderStats();
    }

    function loadLocal() {
      if (!window.AppStore) {
        renderAll();
        return Promise.resolve();
      }
      return window.AppStore.listLocal().then(function (rows) {
        Object.keys(blobUrls).forEach(function (key) {
          URL.revokeObjectURL(blobUrls[key]);
        });
        blobUrls = {};
        LOCAL_APPS = rows || [];
        renderAll();
      }).catch(function () {
        renderAll();
      });
    }

    function loadPrivate() {
      if (!window.Vault) {
        renderAll();
        return Promise.resolve();
      }
      return window.Vault.catalogue().then(function (apps) {
        PRIVATE_APPS = apps || [];
        renderAll();
      }).catch(function (err) {
        if (err && err.status === 401) {
          lockStore();
          return;
        }
        renderAll();
      });
    }

    function refreshAll() {
      return Promise.all([loadLocal(), loadPrivate()]);
    }

    var lockScreen = document.getElementById('lockScreen');
    var lockForm = document.getElementById('lockForm');
    var lockPassword = document.getElementById('lockPassword');
    var lockBtn = document.getElementById('lockBtn');
    var lockError = document.getElementById('lockError');

    function lockStore() {
      document.body.classList.add('locked');
      PRIVATE_APPS = [];
      LOCAL_APPS = [];
      Object.keys(blobUrls).forEach(function (key) {
        URL.revokeObjectURL(blobUrls[key]);
      });
      blobUrls = {};
      renderAll();
      setTimeout(function () {
        if (lockPassword) lockPassword.focus();
      }, 120);
    }

    function unlockStore(pass) {
      lockError.hidden = true;
      lockBtn.disabled = true;
      var signIn = window.Vault.unlock(document.getElementById('lockEmail').value, pass);

      return signIn.then(function () {
        lockPassword.value = '';
        document.body.classList.remove('locked');
        return refreshAll().then(function () {
          showToast('Welcome back');
        });
      }).catch(function (err) {
        lockError.textContent = err && err.status === 401
          ? 'OTP galat hai.'
          : (err && err.status === 429
            ? 'Too many attempts. Wait a minute and try again.'
            : (err && err.message ? err.message : 'Could not reach the store.'));
        lockError.hidden = false;
      }).then(function () {
        lockBtn.disabled = false;
      });
    }

    document.getElementById('otpBtn').addEventListener('click', function () {
      var email = document.getElementById('lockEmail').value;
      if (!email) { lockError.textContent = 'Admin email daalo.'; lockError.hidden = false; return; }
      window.Vault.requestOtp(email).then(function () {
        lockError.textContent = 'OTP email par bhej diya.'; lockError.hidden = false;
      }).catch(function (err) {
        lockError.textContent = err && err.message ? err.message : 'OTP nahi gaya.';
        lockError.hidden = false;
      });
    });
    lockForm.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var pass = lockPassword.value;
      if (!pass) {
        lockError.textContent = 'OTP daalo.';
        lockError.hidden = false;
        return;
      }
      unlockStore(pass);
    });

    document.addEventListener('appstore:change', function (ev) {
      if (ev.detail && ev.detail.type === 'unlocked') {
        showToast('Private store unlocked');
        return;
      }
      if (ev.detail && ev.detail.type === 'published') {
        showToast(ev.detail.provider === 'private'
          ? 'Saved to your private store.'
          : 'Published. The site rebuilds in about a minute.');
      }
      refreshAll();
    });

    (function boot() {
      // Only a still-valid session token from this same tab restores
      // the unlocked store. A new visit always asks for the password.
      if (!window.Vault || !window.Vault.isUnlocked()) {
        lockStore();
        return;
      }
      window.Vault.catalogue().then(function () {
        document.body.classList.remove('locked');
        refreshAll();
      }).catch(function (err) {
        if (err && err.status === 401) window.Vault.lock();
        lockStore();
      });
    })();

    search.addEventListener('input', render);

    document.getElementById('copyAll').addEventListener('click', function () {
      var links = [];
      catalog().forEach(function (a) {
        if (a.source === 'link') {
          var linkUrl = safeUrl(a.url, ['http:', 'https:']);
          if (linkUrl) links.push(a.name + ': ' + linkUrl);
        } else if (a.source === 'private' && a.shareId) {
          links.push(a.name + ': ' + window.Vault.shareUrl(a.shareId));
        }
      });
      if (!links.length) {
        showToast('No shareable links yet. Add a link app or create a share link first.');
        return;
      }
      copyText(links.join('\n')).then(function () {
        showToast(links.length + (links.length === 1 ? ' link copied' : ' links copied'));
      }).catch(function () {
        showToast('Copy failed - select the link manually');
      });
    });
  })();
