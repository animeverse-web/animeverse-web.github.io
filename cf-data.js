/* AnimeVerse: Firebase reads ko Cloudflare Pages (static JSON) se serve karne wala shim.
 * CF_NODES mein jo node true hai, uski reads Cloudflare se hongi (fail/missing ho toh Firebase fallback).
 * Jab tak bot/admin Cloudflare par data redeploy nahi karta, un nodes ko false rakho jo roz badalte hain
 * (all_anime, anime_links, audio_tracks, server2_links, subtitles, zip_links, hindi_dub_upcoming).
 */
(function () {
    var BASE = 'https://animeverse-704.pages.dev/data';
    var CF_NODES = {
        meta_cache: true,          // poster/meta cache, roz nahi badalta
        all_anime: false,
        hindi_dub_upcoming: false,
        anime_links: false,        // per-id file: /data/anime_links/{slug}.json
        audio_tracks: false,
        server2_links: false,
        subtitles: false,
        zip_links: false
    };
    var PERID = { anime_links: 1, audio_tracks: 1, server2_links: 1 };
    var cache = {};

    function safe(n) { return String(n).replace(/[^A-Za-z0-9_\-]/g, '_'); }
    function getJSON(url) {
        if (!cache[url]) {
            cache[url] = fetch(url).then(function (r) {
                if (!r.ok) throw new Error('HTTP ' + r.status);
                return r.json();
            });
            cache[url].catch(function () { delete cache[url]; });
        }
        return cache[url];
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
    function cfRead(path) {
        var parts = String(path).split('/').filter(Boolean);
        var node = parts[0], rest = parts.slice(1);
        if (PERID[node] && rest.length) {
            return getJSON(BASE + '/' + node + '/' + safe(rest[0]) + '.json').then(function (d) {
                rest.slice(1).forEach(function (k) { d = d == null ? null : d[k]; });
                return d;
            });
        }
        return getJSON(BASE + '/' + node + '.json').then(function (d) {
            rest.forEach(function (k) { d = d == null ? null : d[k]; });
            if (d == null && rest.length) throw new Error('not in CF');
            return d;
        });
    }
    function wrapRef(real, path) {
        return new Proxy(real, {
            get: function (t, k) {
                if (k === 'once' || k === 'on') {
                    return function (ev, cb, errCb) {
                        if (ev !== 'value') return t[k].apply(t, arguments);
                        var p = cfRead(path).then(function (d) { return mkSnap(path, d); })
                            .catch(function () { return t.once('value'); });   // Firebase fallback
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
                        return CF_NODES[String(p).split('/')[0]] ? wrapRef(r, p) : r;
                    };
                }
                var v = t[k];
                return typeof v === 'function' ? v.bind(t) : v;
            }
        });
    };
})();
