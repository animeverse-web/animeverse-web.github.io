/* AnimeVerse: content reads D1 Worker se, meta_cache static Cloudflare se.
 * Worker fail ho to Firebase fallback. */
(function () {
    var API = 'https://yellow-surf-6a1c.ayushkum099766.workers.dev';
    var META = 'https://animeverse-704.pages.dev/data/meta_cache.json';
    var D1 = { all_anime: 1, anime_links: 1, audio_tracks: 1, server2_links: 1, server3: 1,
               subtitles: 1, zip_links: 1, hindi_dub_upcoming: 1 };

    function getJSON(url) {
        return fetch(url).then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        });
    }
    function mkSnap(path, v) {
        return {
            key: String(path).split('/').pop(),
            val: function () { return v === undefined ? null : v; },
            exists: function () { return v != null; },
            forEach: function (fn) {
                if (v && typeof v === 'object') Object.keys(v).some(function (k) {
                    return fn({ key: k, val: function () { return v[k]; } }) === true;
                });
            }
        };
    }
    function read(path) {
        var parts = String(path).split('/').filter(Boolean);
        if (parts[0] === 'meta_cache') {
            return getJSON(META).then(function (d) {
                parts.slice(1).forEach(function (k) { d = d == null ? null : d[k]; });
                return d;
            });
        }
        return getJSON(API + '/' + parts.map(encodeURIComponent).join('/') + '.json');
    }
    function wrapRef(real, path) {
        return new Proxy(real, {
            get: function (t, k) {
                if (k === 'once' || k === 'on') {
                    return function (ev, cb, errCb) {
                        if (ev !== 'value') return t[k].apply(t, arguments);
                        var p = read(path).then(function (d) { return mkSnap(path, d); })
                            .catch(function () { return t.once('value'); });
                        if (typeof cb === 'function') {
                            p.then(cb, function (e) { if (typeof errCb === 'function') errCb(e); });
                            return cb;
                        }
                        return p;
                    };
                }
                var v = t[k];
                return typeof v === 'function' ? v.bind(t) : v;
            }
        });
    }
    window.cfDb = function (real) {
        return new Proxy(real, {
            get: function (t, k) {
                if (k === 'ref') {
                    return function (p) {
                        var r = t.ref.apply(t, arguments);
                        if (!p) return r;
                        var node = String(p).split('/')[0];
                        return (D1[node] || node === 'meta_cache') ? wrapRef(r, p) : r;
                    };
                }
                var v = t[k];
                return typeof v === 'function' ? v.bind(t) : v;
            }
        });
    };
})();
