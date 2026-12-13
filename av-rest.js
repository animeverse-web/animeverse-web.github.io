/*!
 * av-rest.js — AnimeVerse: Firebase Realtime Database over plain HTTPS (REST)
 *
 * WHY: the Firebase JS SDK keeps one websocket open per browser tab, and every
 * open tab counts as a "simultaneous connection" (Spark plan limit = 100).
 * REST requests are NOT counted as connections, so the public pages
 * (index.html, player.html) use this file instead of the SDK.
 *
 * What this file gives you
 *   1. window.firebase  — a tiny compatible stand-in, so the existing page code
 *      keeps working unchanged:  firebase.initializeApp(cfg), firebase.database().ref(path)
 *      .once('value') / .on('value') (ONE-TIME read, not live) / .set / .update / .remove
 *      / .orderByKey() / .limitToFirst() ... plus .increment(n) for atomic counters.
 *      Skipped automatically if the real SDK is already loaded (dashboard.html).
 *   2. window.AVRest    — low-level helpers used by av-stats.js:
 *        write(path, value)  queued; everything written within ~1.2 s is sent as ONE
 *                            multi-path PATCH request (1 request instead of ~20)
 *        inc(n)              atomic server-side increment placeholder
 *        post(path, value)   push a child with a server-generated key
 *
 * Not supported on purpose: live listeners (.on keeps NO connection open),
 * onDisconnect (no-op), atomic transaction() — use .increment() for counters.
 */
(function (window) {
    'use strict';

    var BASE = 'https://animeverse-9eada-default-rtdb.firebaseio.com';
    var PUSH_CHARS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';
    var FLUSH_MS = 1200;     // writes made inside this window leave as one request
    var MAX_QUEUED = 60;     // ...or earlier, once this many are waiting

    function noop() {}
    function setBase(url) { if (url) BASE = String(url).replace(/\/+$/, ''); }
    function cleanPath(p) { return String(p == null ? '' : p).split('/').filter(Boolean).join('/'); }
    function encPath(p) {
        var c = cleanPath(p);
        return c ? c.split('/').map(encodeURIComponent).join('/') : '';
    }
    function urlFor(path, params) {
        var qs = [];
        if (params) Object.keys(params).forEach(function (k) {
            if (params[k] != null) qs.push(k + '=' + encodeURIComponent(params[k]));
        });
        return BASE + '/' + encPath(path) + '.json' + (qs.length ? '?' + qs.join('&') : '');
    }

    // ───────────────────────── raw HTTP ─────────────────────────
    // No custom headers and no JSON content-type on purpose: keeps requests as
    // "simple" as CORS allows (a POST needs no preflight at all).
    function request(method, path, body, opts) {
        opts = opts || {};
        var params = Object.assign({}, opts.params || {});
        // print=silent: server answers 204 with an empty body (saves download bandwidth)
        if ((method === 'PUT' || method === 'PATCH' || method === 'POST') && opts.silent !== false) params.print = 'silent';
        var init = { method: method };
        if (body !== undefined) init.body = JSON.stringify(body);
        if (opts.keepalive) init.keepalive = true;
        return fetch(urlFor(path, params), init).then(function (r) {
            if (!r.ok) {
                var e = new Error('RTDB ' + method + ' /' + cleanPath(path) + ' -> HTTP ' + r.status);
                e.status = r.status;
                throw e;
            }
            if (r.status === 204) return null;
            return r.text().then(function (t) { return t ? JSON.parse(t) : null; });
        });
    }
    function get(path, params) { return request('GET', path, undefined, { params: params }); }
    function post(path, value) { return request('POST', path, value).catch(noop); }
    function remove(path, opts) { return request('DELETE', path, undefined, opts).catch(noop); }

    // ───────────────────────── write queue (batching) ─────────────────────────
    function inc(n) { return { '.sv': { increment: n == null ? 1 : n } }; }
    function isInc(v) { return !!(v && typeof v === 'object' && v['.sv'] && typeof v['.sv'] === 'object' && 'increment' in v['.sv']); }

    var queue = Object.create(null), qCount = 0, timer = null;

    // value: primitive | object | null (= delete) | inc(n)
    function write(path, value) {
        path = cleanPath(path);
        if (!path || value === undefined) return;
        var cur = queue[path];
        if (cur !== undefined && isInc(cur) && isInc(value)) {
            value = inc(cur['.sv'].increment + value['.sv'].increment);   // +1 then -1 on the same node = one +0
        }
        if (cur === undefined) qCount++;
        queue[path] = value;
        if (qCount >= MAX_QUEUED) flush();
        else if (!timer) timer = setTimeout(flush, FLUSH_MS);
    }

    // Firebase rejects an update that holds both /a and /a/b. Keep such paths in separate requests.
    function overlaps(a, b) { return a === b || a.indexOf(b + '/') === 0 || b.indexOf(a + '/') === 0; }
    function splitBatches(ops) {
        var batches = [];
        ops.forEach(function (op) {
            for (var i = 0; i < batches.length; i++) {
                var clash = false;
                for (var j = 0; j < batches[i].length; j++) {
                    if (overlaps(batches[i][j][0], op[0])) { clash = true; break; }
                }
                if (!clash) { batches[i].push(op); return; }
            }
            batches.push([op]);
        });
        return batches;
    }

    function send(batch, opts) {
        var body = {};
        batch.forEach(function (o) { body[o[0]] = o[1]; });
        return request('PATCH', '', body, { keepalive: !!(opts && opts.keepalive) }).catch(function (e) {
            // Rules may refuse a root-level multi-path write (or one bad key may spoil the batch):
            // retry every path on its own, so one failure cannot take the others down.
            if (e && e.status >= 400 && e.status < 500 && batch.length > 1) {
                return Promise.all(batch.map(function (o) {
                    return request('PUT', o[0], o[1]).catch(noop);
                }));
            }
        }).catch(noop);
    }

    function flush(opts) {
        if (timer) { clearTimeout(timer); timer = null; }
        var keys = Object.keys(queue);
        if (!keys.length) return Promise.resolve();
        var ops = keys.map(function (k) { return [k, queue[k]]; });
        queue = Object.create(null);
        qCount = 0;
        return splitBatches(ops).reduce(function (chain, batch) {
            return chain.then(function () { return send(batch, opts); });
        }, Promise.resolve());
    }

    // Send whatever is still queued when the tab is hidden / closed.
    try {
        window.addEventListener('pagehide', function () { flush({ keepalive: true }); });
        document.addEventListener('visibilitychange', function () {
            if (document.visibilityState === 'hidden') flush({ keepalive: true });
        });
    } catch (e) {}

    // A push-id's first 8 chars are its creation time (server clock when made by POST).
    function keyTime(key) {
        key = String(key || '');
        if (key.length < 8) return 0;
        var t = 0;
        for (var i = 0; i < 8; i++) {
            var c = PUSH_CHARS.indexOf(key.charAt(i));
            if (c < 0) return 0;
            t = t * 64 + c;
        }
        return t;
    }

    // ───────────────────────── snapshot + ref (SDK look-alike) ─────────────────────────
    function cmp(a, b) {
        if (a == null) return b == null ? 0 : -1;
        if (b == null) return 1;
        return a < b ? -1 : a > b ? 1 : 0;
    }

    function Snap(key, v, orderBy) {
        this.key = key == null ? null : key;
        this._v = v === undefined ? null : v;
        this._o = orderBy;
    }
    Snap.prototype.val = function () { return this._v; };
    Snap.prototype.exportVal = Snap.prototype.val;
    Snap.prototype.exists = function () { return this._v !== null; };
    Snap.prototype.child = function (p) {
        var v = this._v, parts = cleanPath(p).split('/').filter(Boolean);
        parts.forEach(function (k) {
            v = (v !== null && typeof v === 'object' && v[k] !== undefined) ? v[k] : null;
        });
        return new Snap(parts.length ? parts[parts.length - 1] : this.key, v);
    };
    Snap.prototype.hasChild = function (p) { return this.child(p).exists(); };
    Snap.prototype.numChildren = function () {
        return (this._v !== null && typeof this._v === 'object') ? Object.keys(this._v).length : 0;
    };
    Snap.prototype.forEach = function (fn) {
        var v = this._v;
        if (v === null || typeof v !== 'object') return false;
        var keys = Object.keys(v), o = this._o;
        if (o === '$key') keys.sort();
        else if (o && o !== '$value' && o !== '$priority') {
            keys.sort(function (a, b) {
                return cmp(v[a] && v[a][o], v[b] && v[b][o]) || cmp(a, b);
            });
        }
        for (var i = 0; i < keys.length; i++) {
            if (fn(new Snap(keys[i], v[keys[i]])) === true) return true;
        }
        return false;
    };

    function Ref(path, q) {
        this._path = cleanPath(path);
        this._q = q || {};
        this.key = this._path ? this._path.split('/').pop() : null;
    }
    function withQ(ref, patch) { return new Ref(ref._path, Object.assign({}, ref._q, patch)); }

    Ref.prototype.child = function (p) { return new Ref(this._path + '/' + cleanPath(p)); };
    Ref.prototype.orderByKey = function () { return withQ(this, { orderBy: '$key' }); };
    Ref.prototype.orderByChild = function (c) { return withQ(this, { orderBy: String(c) }); };
    Ref.prototype.orderByValue = function () { return withQ(this, { orderBy: '$value' }); };
    Ref.prototype.limitToFirst = function (n) { return withQ(this, { limitToFirst: n }); };
    Ref.prototype.limitToLast = function (n) { return withQ(this, { limitToLast: n }); };
    Ref.prototype.startAt = function (v) { return withQ(this, { startAt: v }); };
    Ref.prototype.endAt = function (v) { return withQ(this, { endAt: v }); };
    Ref.prototype.equalTo = function (v) { return withQ(this, { equalTo: v }); };

    Ref.prototype._params = function () {
        var q = this._q, p = {};
        if (q.orderBy != null) p.orderBy = JSON.stringify(q.orderBy);
        if (q.limitToFirst != null) p.limitToFirst = q.limitToFirst;
        if (q.limitToLast != null) p.limitToLast = q.limitToLast;
        if (q.startAt !== undefined) p.startAt = JSON.stringify(q.startAt);
        if (q.endAt !== undefined) p.endAt = JSON.stringify(q.endAt);
        if (q.equalTo !== undefined) p.equalTo = JSON.stringify(q.equalTo);
        return p;
    };
    Ref.prototype._read = function () {
        var self = this;
        return get(this._path, this._params()).then(function (d) {
            return new Snap(self.key, d, self._q.orderBy);
        });
    };

    // Works both ways, like the SDK:  await ref.once('value')  and  ref.once('value', cb, errCb)
    Ref.prototype.once = function (ev, cb, errCb) {
        var p = this._read();
        if (typeof cb === 'function') p.then(cb, typeof errCb === 'function' ? errCb : noop);
        return p;
    };
    // NOT live: reads once and calls cb once, so no connection stays open.
    Ref.prototype.on = function (ev, cb, errCb) {
        if (ev !== 'value') {
            if (window.console) console.warn('[av-rest] only the "value" event is supported (one-time read):', ev);
            return cb;
        }
        this.once('value', cb, errCb);
        return cb;
    };
    Ref.prototype.off = noop;

    Ref.prototype.set = function (v) { return request('PUT', this._path, v === undefined ? null : v); };
    Ref.prototype.update = function (v) { return request('PATCH', this._path, v); };
    Ref.prototype.remove = function () { return request('DELETE', this._path); };
    // Atomic server-side counter (batched with other queued writes).
    Ref.prototype.increment = function (n) { write(this._path, inc(n)); return Promise.resolve(); };

    var warnedTx = false;
    Ref.prototype.transaction = function (fn, onComplete) {
        var self = this;
        if (!warnedTx && window.console) {
            warnedTx = true;
            console.warn('[av-rest] transaction() here is read-modify-write and NOT atomic; use .increment() for counters.');
        }
        return self._read().then(function (snap) {
            var next = fn(snap.val());
            if (next === undefined) return { committed: false, snapshot: snap };
            return request('PUT', self._path, next).then(function () {
                return { committed: true, snapshot: new Snap(self.key, next) };
            });
        }).then(function (res) {
            if (typeof onComplete === 'function') onComplete(null, res.committed, res.snapshot);
            return res;
        });
    };
    // Without a socket there is no server-side disconnect hook.
    Ref.prototype.onDisconnect = function () {
        var done = function () { return Promise.resolve(); };
        return { remove: done, set: done, update: done, cancel: done };
    };

    var database = {
        ref: function (p) { return new Ref(p || ''); },
        goOnline: noop,
        goOffline: noop
    };

    // ───────────────────────── exports ─────────────────────────
    if (!window.firebase) {
        var fb = {
            apps: [],
            initializeApp: function (cfg) {
                if (cfg && cfg.databaseURL) setBase(cfg.databaseURL);
                var app = { name: '[DEFAULT]', options: cfg || {} };
                fb.apps.push(app);
                return app;
            },
            database: function () { return database; }
        };
        window.firebase = fb;
    }

    window.AVRest = {
        setBase: setBase,
        request: request,
        get: get,
        post: post,
        remove: remove,
        write: write,
        flush: flush,
        inc: inc,
        keyTime: keyTime,
        db: database
    };
})(window);
