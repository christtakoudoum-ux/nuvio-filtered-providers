/* __FETCH_RETRY_PRELUDE__ v5 (webOS TV): the TV plugin fetch service
   intermittently returns status-0 transport failures, sometimes in
   host-specific dead windows lasting tens of seconds. Wrap the global
   fetch: retry a rejection or status-0 up to 4 attempts with SHORT
   spin pauses (0.3/0.9/2s, ~3.2s span, no timers exist in the guest).
   Longer window-spanning is left to the chain-retry postlude, which
   re-runs the whole provider chain seconds later. v3's ~31s ladder
   blew the per-provider budget on long chains; v4's instant retries
   all landed inside dead windows and regressed medium chains. */
(function () {
  try {
    var cur = (typeof fetch !== "undefined") ? fetch : null;
    if (!cur || cur.__nuvioRetry) return;
    var raw = cur;
    var PAUSES = [300, 900, 2000];
    function spin(ms) { var t = Date.now(); while (Date.now() - t < ms) {} }
    var wrapped = function (url, opts) {
      var tries = 0;
      var attempt = function () {
        tries++;
        return raw(url, opts).then(function (r) {
          if (r && r.status === 0 && tries < 4) { spin(PAUSES[tries - 1]); return attempt(); }
          return r;
        }, function (e) {
          if (tries < 4) { spin(PAUSES[tries - 1]); return attempt(); }
          throw e;
        });
      };
      return attempt();
    };
    wrapped.__nuvioRetry = true;
    try { fetch = wrapped; } catch (e) {}
    if (typeof globalThis !== "undefined") { try { globalThis.fetch = wrapped; } catch (e) {} }
  } catch (e) {}
})();



// PirateXPlay scraper for Nuvio
// Standalone, sandbox-compatible (no Node APIs, no external deps).
// Source: PirateXPlay provider — TMDB-slug site with multi-mirror embeds.
// Resolves: AWSStream (as-cdn), generic players, AbyssPlayer, Byse/Filemoon,
// GDMirrorbot mirrors.
//
// NOTE: set TMDB_API_KEY below (free key from themoviedb.org) — used to turn
// the TMDB ID Nuvio passes in into a title for searching.


// Pure-JS crypto block for Nuvio providers (TV-compat).
// The NuvioTVSmart (webOS) QuickJS guest has NO WebCrypto and no
// TextEncoder/TextDecoder. Everything here is dependency-free ES5-ish JS.
// Contents: UTF-8 codec shims (install only if missing), AES (128/192/256)
// block encrypt+decrypt with key expansion, CBC decrypt (PKCS#7), SHA-256,
// AES-GCM decrypt (12-byte IV, 128-bit tag, no AAD).

// ---------- UTF-8 shims ----------
if (typeof TextEncoder === "undefined") {
  globalThis.TextEncoder = function TextEncoder() {};
  globalThis.TextEncoder.prototype.encode = function (str) {
    str = String(str == null ? "" : str);
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var cp = str.codePointAt(i);
      if (cp > 0xffff) i++;
      if (cp < 0x80) out.push(cp);
      else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
    return new Uint8Array(out);
  };
}
if (typeof TextDecoder === "undefined") {
  globalThis.TextDecoder = function TextDecoder() {};
  globalThis.TextDecoder.prototype.decode = function (bytes) {
    if (!bytes) return "";
    var out = "", i = 0;
    while (i < bytes.length) {
      var b = bytes[i];
      if (b < 0x80) { out += String.fromCharCode(b); i++; }
      else if ((b & 0xe0) === 0xc0 && i + 1 < bytes.length) { out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f)); i += 2; }
      else if ((b & 0xf0) === 0xe0 && i + 2 < bytes.length) { out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f)); i += 3; }
      else if ((b & 0xf8) === 0xf0 && i + 3 < bytes.length) {
        var cp = ((b & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f);
        cp -= 0x10000;
        out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff)); i += 4;
      } else i++;
    }
    return out;
  };
}

var TMDB_API_KEY = "5f39fd16e987a9e3fce30d55cf09b438";

var BASE_URL = "https://piratexplay.cc";
var HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Cache-Control": "no-cache",
};
var RESOLVE_TIMEOUT = 12000;
// Fast-path budgets (v1.0.26): anchored at getStreams entry. The
// guest has no timers and a microtask poll starves fetch I/O, so
// speed comes only from ordering/waves and start-deadlines checked
// between hops (Date.now elapsed); essential hops are awaited.
var PXP_T0 = 0;
function pxpElapsed() { return PXP_T0 ? Date.now() - PXP_T0 : 0; }

// ---------- helpers ----------

function fetchWithTimeout(url, options, timeoutMs) {
  // Timer-free (webOS TV QuickJS has no setTimeout): plain fetch;
  // the platform service bounds each request.
  return fetch(url, options || {});
}

function fetchHtml(url, referer, timeoutMs) {
  var headers = Object.assign({}, HEADERS, { Referer: referer || BASE_URL + "/" });
  return fetchWithTimeout(url, { headers: headers }, timeoutMs || 20000).then(function (res) {
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res.text();
  });
}

function b64decode(s) {
  s = String(s).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  var bin = atob(s);
  var bytes = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function absoluteUrl(href, base) {
  base = base || BASE_URL;
  if (!href) return "";
  if (href.indexOf("http") === 0) return href;
  if (href.indexOf("//") === 0) return "https:" + href;
  return base + (href.charAt(0) === "/" ? href : "/" + href);
}

function normTitle(t) {
  return String(t || "").toLowerCase().replace(/[:\-–—]/g, " ").replace(/[^\w\s]/g, "").replace(/\b(the|a|an)\b/g, "").replace(/\s+/g, " ").trim();
}

function titleScore(a, b) {
  var na = normTitle(a), nb = normTitle(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  var wa = na.split(" "), wb = nb.split(" ");
  var hit = 0;
  wa.forEach(function (w) { if (wb.indexOf(w) !== -1) hit++; });
  return (2 * hit) / (wa.length + wb.length);
}

// Exact-title gate (zero-mismatch): every distinctive word of the TMDB title
// must appear as a whole word in the candidate, and the word sets must be
// near-identical (dice >= 0.8) once release/season noise words are dropped.
var TITLE_NOISE = { the: 1, a: 1, an: 1, with: 1, season: 1, seasons: 1, episode: 1, episodes: 1, ep: 1,
  english: 1, hindi: 1, dub: 1, dubbed: 1, sub: 1, subbed: 1, subtitle: 1, subtitles: 1, subs: 1, multi: 1, audio: 1, complete: 1,
  hevc: 1, x264: 1, x265: 1, h264: 1, webdl: 1, hdtv: 1, bluray: 1, brrip: 1, hdrip: 1,
  "480p": 1, "720p": 1, "1080p": 1, "1440p": 1, "2160p": 1, "4k": 1, uhd: 1, hd: 1,
  watch: 1, download: 1, online: 1, sony: 1, yay: 1, uncensored: 1, uncut: 1, hungama: 1, tamil: 1, telugu: 1 };
var ACCENT_MAP = { "ā": "a", "á": "a", "à": "a", "â": "a", "ä": "a", "ã": "a", "å": "a",
  "ē": "e", "é": "e", "è": "e", "ê": "e", "ë": "e", "ī": "i", "í": "i", "ì": "i", "î": "i", "ï": "i",
  "ō": "o", "ó": "o", "ò": "o", "ô": "o", "ö": "o", "õ": "o", "ū": "u", "ú": "u", "ù": "u", "û": "u",
  "ü": "u", "ñ": "n", "ç": "c", "ý": "y", "ÿ": "y" };
function foldAccents(s) {
  return String(s).replace(/[āáàâäãåēéèêëīíìîïōóòôöõūúùûüñçýÿ]/g, function (ch) { return ACCENT_MAP[ch] || ch; });
}
function exactWords(t) {
  var seen = {}, out = [];
  normTitle(foldAccents(String(t).toLowerCase())).split(" ").forEach(function (w) {
    if (!w || TITLE_NOISE[w] || /^\d+$/.test(w) || /^s\d{1,2}(e\d{1,2})?$/.test(w) || /^e\d{1,2}$/.test(w)) return;
    if (!seen[w]) { seen[w] = 1; out.push(w); }
  });
  return out;
}
var TAIL_JUNK = { mal: 1, ben: 1, jap: 1, kor: 1, chi: 1, eng: 1, hq: 1, dvdrip: 1, xvid: 1, aac: 1,
  proper: 1, repack: 1, extended: 1, unrated: 1, remastered: 1, dual: 1, web: 1, dl: 1 };
function isTailJunk(w) { return !!TAIL_JUNK[w] || /^\d{3,4}p$/.test(w) || /^\d+bit$/.test(w); }
function isExactTitle(queryTitle, candTitle) {
  var q = exactWords(queryTitle), c = exactWords(candTitle);
  if (!q.length || !c.length) return false;
  if (q.join("") === c.join("")) return true; // one-word listings: "Shinchan" == "Shin Chan"
  var contained = true;
  for (var i = 0; i < q.length; i++) if (c.indexOf(q[i]) === -1) { contained = false; break; }
    if (contained && (2 * q.length) / (q.length + c.length) >= 0.8) return true;
  // Release-junk tail: the title words lead and only tech/release tokens
  // follow (e.g. "Shinchan Season 1 ... 480p HQ DVDRip 10bit HEVC").
  var stripped = [];
  for (var j = 0; j < c.length; j++) { if (!isTailJunk(c[j])) stripped.push(c[j]); }
  if (stripped.length && stripped.join("") === q.join("") && c.slice(0, stripped.length).join("") === q.join("")) return true;
  return false;
}

function tmdbTitle(tmdbId, mediaType) {
  if (!TMDB_API_KEY || TMDB_API_KEY === "<redacted>") return Promise.resolve(null);
  var kind = mediaType === "tv" ? "tv" : "movie";
  return fetchWithTimeout(
    "https://api.themoviedb.org/3/" + kind + "/" + tmdbId + "?api_key=" + TMDB_API_KEY, {}, 12000
  ).then(function (r) { return r.ok ? r.json() : null; })
    .then(function (j) { return j ? (j.title || j.name || null) : null; })
    .catch(function () { return null; });
}

// TMDB alternative titles (e.g. "Shin Chan" for "Crayon Shin-chan"):
// the catalog often lists a show under an alias, so when the canonical
// name fails the exact gate, each Latin-script alias gets the same try.
function tmdbAltTitles(tmdbId, mediaType) {
  var kind = mediaType === "tv" ? "tv" : "movie";
  return fetchWithTimeout(
    "https://api.themoviedb.org/3/" + kind + "/" + tmdbId + "/alternative_titles?api_key=" + TMDB_API_KEY, {}, 12000
  ).then(function (r) { return r.ok ? r.json() : null; })
    .then(function (j) {
      if (!j) return [];
      var arr = Array.isArray(j.results) ? j.results : (Array.isArray(j.titles) ? j.titles : []);
      var out = [], seen = {};
      arr.forEach(function (it) {
        var t = (it && typeof it.title === "string") ? it.title.trim() : "";
        if (!t) return;
        if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\u0400-\u04ff\u0e00-\u0e7f\u0590-\u05ff\u0600-\u06ff]/.test(t)) return;
        var k = t.toLowerCase();
        if (seen[k]) return;
        seen[k] = 1;
        out.push(t);
      });
      out.sort(function (a, b) { return a.length - b.length; });
      return out.slice(0, 4);
    })
    .catch(function () { return []; });
}

function buildSearchQueries(title) {
  var queries = [title];
  var words = title.split(/\s+/);
  if (words.length > 1) {
    queries.push(words.slice(1).join(" "));
    if (words.length > 2) queries.push(words.slice(0, 2).join(" "));
  }
  var ci = title.indexOf(":");
  if (ci > 2) queries.push(title.slice(0, ci).trim());
  var nh = title.replace(/-/g, "");
  if (nh !== title) queries.push(nh);
  var seen = {}, out = [];
  queries.forEach(function (q) { if (q.length > 1 && !seen[q]) { seen[q] = 1; out.push(q); } });
  return out;
}

// ---------- search (JSON API) ----------

function searchAnime(query) {
  var url = BASE_URL + "/api/search-ajax.php?keyword=" + encodeURIComponent(query);
  return fetchWithTimeout(url, { headers: HEADERS }, 15000).then(function (res) {
    if (!res.ok) return [];
    return res.json();
  }).then(function (data) {
    if (!data || data.status !== "success" || !Array.isArray(data.data)) return [];
    return data.data.map(function (item) {
      var tmdb = item.tmdb || {};
      var type = tmdb.type === "movies" ? "movies" : "series";
      var slug = tmdb.url || "";
      return {
        type: type, slug: slug, title: tmdb.title || "",
        detailUrl: BASE_URL + "/" + type + "/" + slug,
      };
    }).filter(function (c) { return c.slug && c.title; });
  }).catch(function () { return []; });
}

// ---------- embed resolvers ----------

// ---------- Dean Edwards packer unpacker (pure JS) ----------
// Many embed hosts (StreamRuby, Ravok/AWStream family) hide the JWPlayer
// setup inside eval(function(p,a,c,k,e,d){...}) packed scripts.
function readJsString(s, i) {
  var q = s.charAt(i), out = "", j = i + 1;
  while (j < s.length) {
    var ch = s.charAt(j);
    if (ch === "\\") {
      var n = s.charAt(j + 1);
      if (n === "x") { out += String.fromCharCode(parseInt(s.substr(j + 2, 2), 16)); j += 4; }
      else if (n === "u") { out += String.fromCharCode(parseInt(s.substr(j + 2, 4), 16)); j += 6; }
      else { out += n; j += 2; }
      continue;
    }
    if (ch === q) return { value: out, end: j + 1 };
    out += ch; j++;
  }
  return { value: out, end: j };
}
function packerToken(c, a) {
  var out = "", rem = c;
  do {
    var d = rem % a;
    out = (d > 35 ? String.fromCharCode(d + 29) : d.toString(36)) + out;
    rem = Math.floor(rem / a);
  } while (rem > 0);
  return out;
}
function unpackPackedAll(html) {
  var marker = "eval(function(p,a,c,k,e,d)";
  var results = [], pos = 0;
  while (true) {
    var idx = html.indexOf(marker, pos);
    if (idx === -1) break;
    var argsStart = html.indexOf("}(", idx);
    if (argsStart === -1) break;
    var i = argsStart + 2, fail = false;
    if (html.charAt(i) !== "'" && html.charAt(i) !== '"') break;
    var p = readJsString(html, i); i = p.end;
    while (html.charAt(i) === " " || html.charAt(i) === ",") i++;
    var aMatch = /^(\d+)/.exec(html.slice(i, i + 6));
    if (!aMatch) break;
    var radix = parseInt(aMatch[1], 10); i += aMatch[1].length;
    while (html.charAt(i) === " " || html.charAt(i) === ",") i++;
    var cMatch = /^(\d+)/.exec(html.slice(i, i + 6));
    if (!cMatch) break;
    var count = parseInt(cMatch[1], 10); i += cMatch[1].length;
    while (html.charAt(i) === " " || html.charAt(i) === ",") i++;
    if (html.charAt(i) !== "'" && html.charAt(i) !== '"') break;
    var kw = readJsString(html, i);
    var words = kw.value.split("|");
    var payload = p.value;
    for (var c = count - 1; c >= 0; c--) {
      var token = packerToken(c, radix);
      var replacement = words[c] || token;
      var esc = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      payload = payload.replace(new RegExp("\\b" + esc + "\\b", "g"), String(replacement).replace(/\$/g, "$$$$"));
    }
    results.push(payload);
    pos = kw.end;
  }
  return results;
}

var GENERIC_PATTERNS = [
  /file\s*:\s*["']([^"']+\.m3u8[^"']*?)["']/,
  /source\s*:\s*["']([^"']+\.m3u8[^"']*?)["']/,
  /"file"\s*:\s*"([^"]+\.m3u8[^"]*?)"/,
  /src\s*:\s*["']([^"']+\.m3u8[^"']*?)["']/,
  /var\s+urlPlay\s*=\s*["']([^"']+\.m3u8[^"']*?)["']/,
  /<source[^>]+src=["']([^"']+\.m3u8[^"']*?)["']/,
  /"(https?:\/\/[^"]+\.m3u8(?:[?#][^"]*)?)"/,
  /(https?:\/\/[^\s"'\\]+\.m3u8[^\s"'\\]*)/,
  /file\s*:\s*["']([^"']+\.mp4[^"']*?)["']/,
  /"file"\s*:\s*"([^"]+\.mp4[^"]*?)"/,
  /"(https?:\/\/[^"]+\.mp4(?:[?#][^"]*)?)"/,
];
function findStreamInTexts(texts) {
  for (var t = 0; t < texts.length; t++) {
    var text = String(texts[t]).replace(/\\\//g, "/");
    for (var i = 0; i < GENERIC_PATTERNS.length; i++) {
      var m = GENERIC_PATTERNS[i].exec(text);
      if (m && m[1] && m[1].indexOf("undefined") === -1) return m[1];
    }
  }
  return null;
}
function extractGenericPlayer(url, referer) {
  return fetchHtml(url, referer, 15000).then(function (html) {
    if (!html) return null;
    var found = findStreamInTexts([html].concat(unpackPackedAll(html)));
    if (found) return found;
    // challenge pages bounce via JS redirect — follow it once and retry
    var redir = /window\.location\.replace\(["']([^"']+)["']\)/.exec(html) || /window\.location(?:\.href)?\s*=\s*["']([^"']+)["']/.exec(html);
    if (redir && redir[1] && redir[1].indexOf("http") === 0 && redir[1] !== url && pxpElapsed() <= 38000) {
      return fetchHtml(redir[1], url, 15000).then(function (html2) {
        if (!html2) return null;
        return findStreamInTexts([html2].concat(unpackPackedAll(html2)));
      }).catch(function () { return null; });
    }
    return null;
  }).catch(function () { return null; });
}

function extractAWSStream(url, referer) {
  try {
    var base = new URL(url).origin;
    var hash = new URL(url).searchParams.get("data") || url.split("/").filter(Boolean).pop() || "";
    if (!hash) return Promise.resolve(null);
    var apiUrl = base + "/player/index.php?data=" + hash + "&do=getVideo";
    return fetchWithTimeout(apiUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Requested-With": "XMLHttpRequest",
        "User-Agent": HEADERS["User-Agent"],
        Referer: referer, Origin: base,
      },
      body: "hash=" + encodeURIComponent(hash) + "&r=" + encodeURIComponent(referer),
    }, 15000).then(function (res) {
      if (!res.ok) return null;
      return res.json();
    }).then(function (data) {
      return (data && data.videoSource) || null;
    }).catch(function () { return null; });
  } catch (e) { return Promise.resolve(null); }
}

// Abyss storage (sssrr.org /sora/) 403s without the player referer -
// the same rule the AniDisk provider lives by (probe-verified: bare
// 403, with Referer a 302 to the file). AbyssPlayer streams previously
// carried no headers and failed at playback; other servers are fine
// bare and are left untouched.
var ABYSS_PLAYBACK_HEADERS = { Referer: "https://player.abyssplayer.com/", "User-Agent": HEADERS["User-Agent"] };
function isAbyssStorageUrl(u) { return /\/sora\//i.test(u || "") || /sssrr\.org/i.test(u || ""); }
function abyssify(stream) {
  stream.headers = ABYSS_PLAYBACK_HEADERS;
  stream.behaviorHints = { notWebReady: true, proxyHeaders: { request: ABYSS_PLAYBACK_HEADERS } };
  return stream;
}

function isAbyssPlayerUrl(url) {
  return /(?:^|\/\/)(?:www\.)?abyssplayer\.com\//i.test(url);
}

// The /sora/ source URL answers a 302 to a per-session tunnel host.
// Players commonly drop custom headers across a cross-host redirect,
// so the tunnel request arrives bare and is refused - resolve the
// redirect HERE (same device, same network) and hand the player the
// final URL directly, headers still attached.
function abyssPickFinal(res, url) {
  var finalUrl = url;
  try { var loc = res && res.headers && res.headers.get ? res.headers.get("location") : null; if (loc) finalUrl = loc; } catch (e) {}
  if (finalUrl === url && res && res.url && res.url !== url) finalUrl = res.url;
  try { if (res && res.body && res.body.cancel) res.body.cancel(); } catch (e) {}
  return finalUrl;
}
function resolveAbyssFinalUrl(url) {
  // HEAD first (the endpoint answers with the bare 302, no body).
  // Redirect resolution is optional (the raw /sora/ URL carries the
  // player Referer), so past 30s elapsed it is not even started;
  // once started, each attempt is awaited normally.
  if (pxpElapsed() > 30000) return Promise.resolve(url);
  var hdrs = { "User-Agent": HEADERS["User-Agent"], Referer: "https://player.abyssplayer.com/" };
  return fetchWithTimeout(url, { method: "HEAD", headers: hdrs }, 12000)
    .then(function (res) { return abyssPickFinal(res, url); })
    .catch(function () { return "__ERR__"; })
    .then(function (u) {
      if (u !== "__ERR__") return u;
      if (pxpElapsed() > 30000) return url;
      var gh = { "User-Agent": hdrs["User-Agent"], Referer: hdrs.Referer, Range: "bytes=0-0" };
      return fetchWithTimeout(url, { headers: gh }, 12000)
        .then(function (res) { return abyssPickFinal(res, url); })
        .catch(function () { return url; });
    }).catch(function () { return url; });
}

// ---------- local Abyss decrypt (ported from anidisk19) ----------
// enc-dec.app took 32s/502 in the 2026-12-18 Shinchan trace and, as an
// essential awaited hop, timed the whole provider out. The datas blob
// decrypts locally (base64 JSON metadata -> AES-256-CTR media payload,
// pure JS, no WebCrypto/timers), exactly as AniDisk does on-device;
// enc-dec is now only a start-deadlined fallback if the local shape
// ever changes. Segment tokens mint chunk=size (full file, working
// Range seeks) instead of the web player's 2MiB chunk.
// ---------- pure-JS MD5 (hex of byte array) ----------
function md5Hex(bytes) {
  function rl(n, c) { return (n << c) | (n >>> (32 - c)); }
  function add(x, y) { return (x + y) | 0; }
  var s = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,
           5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,
           4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,
           6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
  var K = [];
  for (var i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
  var msgLen = bytes.length;
  var bitLen = msgLen * 8;
  var paddedLen = (((msgLen + 8) >> 6) + 1) << 6;
  var padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[msgLen] = 0x80;
  var dv = new DataView(padded.buffer);
  dv.setUint32(paddedLen - 8, bitLen >>> 0, true);
  dv.setUint32(paddedLen - 4, Math.floor(bitLen / 4294967296), true);
  var a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  for (var off = 0; off < paddedLen; off += 64) {
    var M = [];
    for (var j = 0; j < 16; j++) M[j] = dv.getUint32(off + j * 4, true);
    var A = a0, B = b0, C = c0, D = d0;
    for (var k = 0; k < 64; k++) {
      var F, g;
      if (k < 16) { F = (B & C) | (~B & D); g = k; }
      else if (k < 32) { F = (D & B) | (~D & C); g = (5 * k + 1) % 16; }
      else if (k < 48) { F = B ^ C ^ D; g = (3 * k + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * k) % 16; }
      F = add(add(add(F, A), K[k]), M[g]);
      A = D; D = C; C = B;
      B = add(B, rl(F, s[k]));
    }
    a0 = add(a0, A); b0 = add(b0, B); c0 = add(c0, C); d0 = add(d0, D);
  }
  function hex(n) {
    var h = "";
    for (var i = 0; i < 4; i++) {
      var b = (n >>> (i * 8)) & 0xff;
      h += (b < 16 ? "0" : "") + b.toString(16);
    }
    return h;
  }
  return hex(a0) + hex(b0) + hex(c0) + hex(d0);
}

function keyForString(value) {
  return md5Hex(new TextEncoder().encode(value));
}

function keyForNumber(value) {
  var digits = String(value).split("").map(function (ch) {
    return /\d/.test(ch) ? parseInt(ch, 10) : ch.charCodeAt(0);
  });
  return md5Hex(new Uint8Array(digits));
}

// ---------- AES-256-CTR via pure JS (no WebCrypto) ----------
/**
 * Pure-JavaScript AES-256-CTR decryption (no WebCrypto, no Node.js APIs).
 * Sandbox-safe: uses only var, Uint8Array, Math.
 *
 * CTR mode: decryption == encryption (XOR plaintext/ciphertext with keystream).
 * Keystream block i = AES256_Encrypt(key, counter_i), counter starts at IV,
 * incremented as a 128-bit big-endian integer.
 */

var AES_SBOX = new Uint8Array([
  0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
  0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
  0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
  0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
  0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
  0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
  0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
  0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
  0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
  0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
  0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
  0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
  0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
  0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
  0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
  0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16
]);

var AES_RCON = new Uint8Array([
  0x01,0x02,0x04,0x08,0x10,0x20,0x40,0x80,0x1b,0x36
]);

function aesRotWord(w) {
  return ((w << 8) | (w >>> 24)) >>> 0;
}

function aesSubWord(w) {
  return (
    (AES_SBOX[(w >>> 24) & 0xff] << 24) |
    (AES_SBOX[(w >>> 16) & 0xff] << 16) |
    (AES_SBOX[(w >>> 8) & 0xff] << 8) |
    (AES_SBOX[w & 0xff])
  ) >>> 0;
}

// AES-256 key expansion: 32-byte key -> 60 words (240 bytes)
function aes256ExpandKey(keyBytes) {
  var w = new Uint32Array(60);
  var i;
  for (i = 0; i < 8; i++) {
    w[i] = (
      (keyBytes[i * 4] << 24) |
      (keyBytes[i * 4 + 1] << 16) |
      (keyBytes[i * 4 + 2] << 8) |
      (keyBytes[i * 4 + 3])
    ) >>> 0;
  }
  for (i = 8; i < 60; i++) {
    var temp = w[i - 1];
    if (i % 8 === 0) {
      temp = aesSubWord(aesRotWord(temp)) ^ (AES_RCON[(i / 8) - 1] << 24);
    } else if (i % 8 === 4) {
      temp = aesSubWord(temp);
    }
    w[i] = (w[i - 8] ^ temp) >>> 0;
  }
  return w;
}

function aesAddRoundKey(state, w, round) {
  for (var c = 0; c < 4; c++) {
    var word = w[round * 4 + c];
    state[c * 4] ^= (word >>> 24) & 0xff;
    state[c * 4 + 1] ^= (word >>> 16) & 0xff;
    state[c * 4 + 2] ^= (word >>> 8) & 0xff;
    state[c * 4 + 3] ^= word & 0xff;
  }
}

function aesSubBytes(state) {
  for (var i = 0; i < 16; i++) state[i] = AES_SBOX[state[i]];
}

function aesShiftRows(state) {
  var t = new Uint8Array(16);
  t[0] = state[0];  t[4] = state[4];  t[8] = state[8];   t[12] = state[12];
  t[1] = state[5];  t[5] = state[9];  t[9] = state[13];  t[13] = state[1];
  t[2] = state[10]; t[6] = state[14]; t[10] = state[2];  t[14] = state[6];
  t[3] = state[15]; t[7] = state[3];  t[11] = state[7];  t[15] = state[11];
  for (var i = 0; i < 16; i++) state[i] = t[i];
}

function aesXtime(a) {
  return ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff;
}

function aesMixColumns(state) {
  for (var c = 0; c < 4; c++) {
    var i = c * 4;
    var a0 = state[i], a1 = state[i + 1], a2 = state[i + 2], a3 = state[i + 3];
    var b0 = aesXtime(a0), b1 = aesXtime(a1), b2 = aesXtime(a2), b3 = aesXtime(a3);
    state[i]     = b0 ^ (b1 ^ a1) ^ a2 ^ a3;
    state[i + 1] = a0 ^ b1 ^ (b2 ^ a2) ^ a3;
    state[i + 2] = a0 ^ a1 ^ b2 ^ (b3 ^ a3);
    state[i + 3] = (b0 ^ a0) ^ a1 ^ a2 ^ b3;
  }
}

// Encrypt one 16-byte block with AES-256
function aes256EncryptBlock(block16, expandedKey) {
  var state = new Uint8Array(16);
  for (var i = 0; i < 16; i++) state[i] = block16[i];
  aesAddRoundKey(state, expandedKey, 0);
  for (var round = 1; round <= 13; round++) {
    aesSubBytes(state);
    aesShiftRows(state);
    aesMixColumns(state);
    aesAddRoundKey(state, expandedKey, round);
  }
  aesSubBytes(state);
  aesShiftRows(state);
  aesAddRoundKey(state, expandedKey, 14);
  return state;
}

function aesIncrementCounter(counter) {
  for (var i = 15; i >= 0; i--) {
    counter[i] = (counter[i] + 1) & 0xff;
    if (counter[i] !== 0) break;
  }
}

/**
 * AES-256-CTR decrypt (== encrypt). Pure JS.
 * @param {Uint8Array} keyBytes - 32 bytes
 * @param {Uint8Array} ivBytes  - 16-byte initial counter block
 * @param {Uint8Array} dataBytes - ciphertext (any length)
 * @returns {Uint8Array} plaintext
 */
function aesCtrDecrypt(keyBytes, ivBytes, dataBytes) {
  var expandedKey = aes256ExpandKey(keyBytes);
  var counter = new Uint8Array(16);
  var i;
  for (i = 0; i < 16; i++) counter[i] = ivBytes[i];
  var out = new Uint8Array(dataBytes.length);
  var offset = 0;
  while (offset < dataBytes.length) {
    var keystream = aes256EncryptBlock(counter, expandedKey);
    var n = Math.min(16, dataBytes.length - offset);
    for (i = 0; i < n; i++) {
      out[offset + i] = dataBytes[offset + i] ^ keystream[i];
    }
    offset += n;
    aesIncrementCounter(counter);
  }
  return out;
}

function aesCtr(dataBytes, keyHex) {
  var keyBytes = new TextEncoder().encode(keyHex); // 32 ASCII bytes
  var iv = keyBytes.slice(0, 16);
  return Promise.resolve(aesCtrDecrypt(keyBytes, iv, dataBytes));
}

function b64encode(bytes) {
  var s = "";
  for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

var _pxpAbyssCache = {};
// Local datas decrypt -> [{label, quality, videoUrl}] or null when the
// shape is not the known one (caller then tries enc-dec, deadlined).
function abyssLocalSources(datasText) {
  try {
    var metadata = JSON.parse(atob(datasText));
    if (!metadata || typeof metadata.slug !== "string" || typeof metadata.md5_id !== "number" ||
        typeof metadata.user_id !== "number" || typeof metadata.media !== "string") return null;
    var mediaKey = metadata.user_id + ":" + metadata.slug + ":" + metadata.md5_id;
    var enc = new Uint8Array(metadata.media.length);
    for (var i = 0; i < metadata.media.length; i++) enc[i] = metadata.media.charCodeAt(i) & 0xff;
    var keyBytes = new TextEncoder().encode(keyForString(mediaKey));
    var dec = aesCtrDecrypt(keyBytes, keyBytes.slice(0, 16), enc);
    var payload = JSON.parse(new TextDecoder().decode(dec));
    var sources = (payload && payload.mp4 && Array.isArray(payload.mp4.sources)) ? payload.mp4.sources : [];
    var out = [];
    sources.forEach(function (src) {
      if (!src || typeof src.label !== "string" ||
          !Number.isSafeInteger(src.res_id) ||
          !Number.isSafeInteger(src.size) || src.size <= 0 ||
          typeof src.sub !== "string" || !/^[a-z0-9]{1,63}$/i.test(src.sub)) return;
      // chunk=size token (see header note): full-file /sora/ URL.
      var path = "/mp4/" + metadata.md5_id + "/" + src.res_id + "/" + src.size + "/" + src.size + "/0";
      var tokKey = new TextEncoder().encode(keyForNumber(src.size));
      var tokEnc = aesCtrDecrypt(tokKey, tokKey.slice(0, 16), new TextEncoder().encode(path));
      var token = btoa(b64encode(tokEnc).replace(/=/g, "")).replace(/=/g, "");
      var qm = /(\d{3,4})/.exec(src.label);
      out.push({
        label: src.label.trim() || "Stream",
        quality: qm ? qm[1] + "p" : "Unknown",
        videoUrl: "https://" + src.sub + ".sssrr.org/sora/" + src.size + "/" + token
      });
    });
    return out.length ? out : null;
  } catch (e) { return null; }
}
// Redirect resolves are optional polish (rows carry the player
// Referer): sequential, first 3 only, none started past 30s elapsed
// or past a 12s phase budget; unresolved rows keep the raw URL.
function abyssResolveRedirects(mapped) {
  var resolved = mapped.map(function (x) { return { label: x.label, quality: x.quality, videoUrl: x.videoUrl }; });
  var chain = Promise.resolve(null);
  var t0 = Date.now();
  mapped.forEach(function (x, i) {
    chain = chain.then(function () {
      if (i >= 3 || Date.now() - t0 > 12000 || pxpElapsed() > 30000) return null;
      return resolveAbyssFinalUrl(x.videoUrl).then(function (u) {
        resolved[i] = { label: x.label, quality: x.quality, videoUrl: u };
        return null;
      });
    });
  });
  return chain.then(function () { return resolved; });
}
function extractAbyssPlayerSources(url) {
  if (_pxpAbyssCache[url]) return _pxpAbyssCache[url];
  var headers = {
    "User-Agent": HEADERS["User-Agent"],
    Origin: "https://playhydrax.com",
    Referer: "https://playhydrax.com/",
  };
  var job = fetchWithTimeout(url, { headers: headers }, 15000).then(function (res) {
    if (!res.ok) return "";
    return res.text();
  }).catch(function () { return ""; }).then(function (html) {
    if (!html) return [];
    var m = /const\s+datas\s*=\s*"([^"]*)"/.exec(html);
    if (!m || !m[1]) return [];
    var local = abyssLocalSources(m[1]);
    if (local) return abyssResolveRedirects(local);
    // enc-dec fallback is OPTIONAL and start-deadlined: past 35s
    // elapsed it is not even started (it alone took 32s in sandbox);
    // the collector also abandons this lane once other rows are in.
    if (pxpElapsed() > 35000) return [];
    return fetchWithTimeout("https://enc-dec.app/api/dec-abyss", {
      method: "POST",
      headers: Object.assign({}, headers, { "Content-Type": "application/json" }),
      body: JSON.stringify({ text: m[1] }),
    }, 15000).then(function (res) {
      if (!res.ok) return null;
      return res.json();
    }).catch(function () { return null; }).then(function (decoded) {
      var sources = (decoded && decoded.result && Array.isArray(decoded.result.sources)) ? decoded.result.sources : [];
      var mapped = sources.filter(function (x) { return x && x.status !== false && typeof x.url === "string" && x.url; })
        .map(function (x, i) {
          var label = String(x.type || ("Stream " + (i + 1))).trim();
          if (x.codec) label += " \u00b7 " + String(x.codec).toUpperCase();
          return { label: label, quality: qualityFromUrl(x.url), videoUrl: x.url };
        });
      return mapped.length ? abyssResolveRedirects(mapped) : [];
    });
  }).catch(function () { return []; });
  _pxpAbyssCache[url] = job;
  return job;
}

function aesGcmDecrypt(parts, ivB64, payloadB64, version) {
  try {
    if (!Array.isArray(parts)) parts = [];
    var n = parseInt(version, 10);
    var selected = [];
    if (n >= 1 && n <= 20) {
      [n, 31 - n].forEach(function (idx) {
        if (idx >= 1 && idx <= parts.length && parts[idx - 1]) selected.push(parts[idx - 1]);
      });
    } else {
      selected = parts.filter(Boolean);
    }
    if (!selected.length) return Promise.resolve(null);
    var keyBytes = selected.map(b64decode);
    var total = keyBytes.reduce(function (a, b) { return a + b.length; }, 0);
    var keyBuf = new Uint8Array(total), off = 0;
    keyBytes.forEach(function (b) { keyBuf.set(b, off); off += b.length; });
    var iv = b64decode(ivB64);
    var cipherWithTag = b64decode(payloadB64);
    return crypto.subtle.importKey("raw", keyBuf, "AES-GCM", false, ["decrypt"]).then(function (key) {
      return crypto.subtle.decrypt({ name: "AES-GCM", iv: iv }, key, cipherWithTag);
    }).then(function (buf) {
      var obj = JSON.parse(new TextDecoder().decode(buf));
      return (obj && Array.isArray(obj.sources) && obj.sources[0] && obj.sources[0].url) || null;
    }).catch(function () { return null; });
  } catch (e) { return Promise.resolve(null); }
}

function extractBysePlayer(url, referer) {
  var hm = /\/e\/([a-zA-Z0-9]+)\/?/.exec(url);
  if (!hm) return Promise.resolve(null);
  var base = "";
  try { base = new URL(url).origin; } catch (e) { return Promise.resolve(null); }
  var apiUrl = base + "/api/videos/" + encodeURIComponent(hm[1]) + "/";
  return fetchWithTimeout(apiUrl, {
    headers: { "User-Agent": HEADERS["User-Agent"], Referer: referer, Origin: base },
  }, 15000).then(function (res) {
    if (!res.ok) return null;
    return res.json();
  }).then(function (data) {
    if (!data || !data.playback) return null;
    var pb = data.playback;
    return aesGcmDecrypt(pb.key_parts || [], pb.iv, pb.payload, pb.version);
  }).catch(function () { return null; });
}

function extractGDMirrorbot(url, referer) {
  var base = "", sid = "";
  try {
    base = new URL(url).origin;
    sid = url.split("/").filter(Boolean).pop().split("?")[0] || "";
  } catch (e) { return Promise.resolve(null); }
  if (!sid) return Promise.resolve(null);
  return fetchWithTimeout(base + "/embedhelper.php", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Requested-With": "XMLHttpRequest",
      "User-Agent": HEADERS["User-Agent"],
      Referer: url, Origin: base,
    },
    body: "sid=" + encodeURIComponent(sid),
  }, 15000).then(function (res) {
    if (!res.ok) return null;
    return res.json();
  }).then(function (data) {
    if (!data) return null;
    var siteUrls = data.siteUrls || {};
    var mresult = {};
    if (typeof data.mresult === "string") {
      try { mresult = JSON.parse(new TextDecoder().decode(b64decode(data.mresult))); } catch (e) {}
    } else if (data.mresult && typeof data.mresult === "object") {
      mresult = data.mresult;
    }
    var keys = Object.keys(siteUrls).filter(function (k) { return mresult[k]; });
    var chain = Promise.resolve(null);
    keys.forEach(function (key) {
      chain = chain.then(function (done) {
        if (done) return done;
        // Start-deadline between mirrors: a fresh mirror chain
        // started past 38s cannot finish inside the budget.
        if (pxpElapsed() > 38000) return null;
        var b = String(siteUrls[key] || "").replace(/\/$/, "");
        var p = String(mresult[key] || "").replace(/^\//, "");
        if (!b || !p) return null;
        var mirrorUrl = b.charAt(b.length - 1) === "#" ? b + p : b + "/" + p;
        return resolveEmbedUrl(mirrorUrl, url).catch(function () { return null; });
      });
    });
    return chain;
  }).catch(function () { return null; });
}

function isByseHost(url) {
  return /bysezejataos\.com|bysetayico\.com|moonembd\.online|moonfeel\.online|moonfast\.online|filemoon\.(sx|to|in)/.test(url);
}
function isAWSHost(url) {
  return /awstream\.net|as-cdn\d+\.top|awstream|ravok\.buzz/.test(url);
}
function isGDMirrorHost(url) {
  return /gdmirrorbot|techinmind|iqsmartgames\.com/.test(url);
}

function isRubyHost(url) {
  return /rubystm\.com|streamruby\./i.test(url);
}

// StreamRuby's embed page is a click-to-play form: POST op=embed to /dl with
// the file code, then the real player (with the m3u8) is in the packed script
// of the response.
function extractStreamRuby(embedUrl, referer) {
  var code = "";
  try { code = embedUrl.split("/").filter(Boolean).pop().split("?")[0]; } catch (e) {}
  if (!code) return Promise.resolve(null);
  var origin = "https://rubystm.com";
  try { origin = new URL(embedUrl).origin; } catch (e) {}
  return fetchWithTimeout(origin + "/dl", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": HEADERS["User-Agent"],
      Referer: embedUrl,
    },
    body: "op=embed&file_code=" + encodeURIComponent(code) + "&auto=1&referer=",
  }, 15000).then(function (res) {
    if (!res.ok) return null;
    return res.text();
  }).then(function (html) {
    if (!html) return null;
    var texts = [html].concat(unpackPackedAll(html));
    for (var i = 0; i < texts.length; i++) {
      var m = /https?:\/\/[^\s"'\\]+\.m3u8[^\s"'\\]*/.exec(String(texts[i]).replace(/\\\//g, "/"));
      if (m) return m[0];
    }
    return null;
  }).catch(function () { return null; });
}

function resolveEmbedUrl(embedUrl, referer) {
  if (embedUrl.indexOf("piratexplay.cc") !== -1) {
    try {
      var u = new URL(embedUrl);
      var inner = u.searchParams.get("url");
      if (inner) return resolveEmbedUrl(inner.indexOf("//") === 0 ? "https:" + inner : inner, embedUrl);
    } catch (e) {}
    return extractGenericPlayer(embedUrl, referer);
  }
  if (isAbyssPlayerUrl(embedUrl)) {
    return extractAbyssPlayerSources(embedUrl).then(function (ss) {
      return ss.length ? ss[0].videoUrl : null;
    });
  }
  if (isByseHost(embedUrl)) return extractBysePlayer(embedUrl, referer);
  if (isRubyHost(embedUrl)) return extractStreamRuby(embedUrl, referer);
  if (isAWSHost(embedUrl)) return extractAWSStream(embedUrl, referer);
  if (isGDMirrorHost(embedUrl)) return extractGDMirrorbot(embedUrl, referer);
  return extractGenericPlayer(embedUrl, referer);
}

// ---------- page parsing (regex, no cheerio) ----------

function parseServerButtons(html) {
  var names = [];
  var re = /<button[^>]*class="[^"]*server-btn[^"]*"[^>]*data-server="(\d+)"[^>]*>([\s\S]*?)<\/button>/gi, m;
  while ((m = re.exec(html)) !== null) {
    var idx = parseInt(m[1], 10);
    var label = m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() || ("Server " + (idx + 1));
    names[isNaN(idx) ? names.length : idx] = label;
  }
  return names;
}

function parseIframes(html) {
  var urls = [];
  var re = /<div[^>]*id="options-(\d+)"[^>]*>[\s\S]*?<iframe[^>]*(?:src|data-src)="([^"]+)"[^>]*>/gi, m;
  while ((m = re.exec(html)) !== null) {
    var idx = parseInt(m[1], 10), src = m[2];
    if (!src || src === "about:blank") continue;
    urls[isNaN(idx) ? urls.length : idx] = absoluteUrl(src);
  }
  if (!urls.length) {
    var re2 = /<iframe[^>]*(?:src|data-src)="([^"]+)"[^>]*>/gi;
    while ((m = re2.exec(html)) !== null) {
      if (m[1] && m[1] !== "about:blank") urls.push(absoluteUrl(m[1]));
    }
  }
  return urls.filter(Boolean);
}

function isPiratexplayOwnPlayer(url) {
  return url.indexOf("piratexplay.cc") !== -1 && url.indexOf("/player/") !== -1;
}

var ALLOWED_MODAL = { fm: 1, gdmirr: 1, hyd: 1, abyss: 1, abyssplayer: 1 };

function extractModalSources(url, referer) {
  return fetchHtml(url, referer, 20000).catch(function () { return ""; }).then(function (html) {
    if (!html) return [];
    var candidates = [];
    // <div class="server-option ..." data-link="..." data-language="...">
    // (attributes may span multiple lines)
    var re = /class="server-option[^"]*"[\s\S]*?data-link="([^"]+)"[\s\S]*?data-language="([^"]+)"/gi, m;
    var re2 = /data-language="([^"]+)"[\s\S]{0,200}?data-link="([^"]+)"/gi;
    var seen = {};
    while ((m = re.exec(html)) !== null) {
      var link = m[1], label = m[2].trim().toLowerCase();
      if (link && label && ALLOWED_MODAL[label] && !seen[link]) { seen[link] = 1; candidates.push({ label: label, link: link }); }
    }
    while ((m = re2.exec(html)) !== null) {
      var label2 = m[1].trim().toLowerCase(), link2 = m[2];
      if (link2 && label2 && ALLOWED_MODAL[label2] && !seen[link2]) { seen[link2] = 1; candidates.push({ label: label2, link: link2 }); }
    }
    var optional = [];
    var jobs = candidates.map(function (c) {
      var embedUrl = absoluteUrl(c.link, BASE_URL);
      var displayLabel = (c.label === "hyd" || c.label === "abyss" || c.label === "abyssplayer") ? "AbyssPlayer" : c.label.toUpperCase();
      optional.push(isAbyssPlayerUrl(embedUrl) || c.label === "gdmirr");
      if (isAbyssPlayerUrl(embedUrl)) {
        return settleOr(extractAbyssPlayerSources(embedUrl), []).then(function (ss) {
          return (Array.isArray(ss) ? ss : []).map(function (s) {
            return { label: displayLabel + " · " + s.label, quality: s.quality, videoUrl: s.videoUrl };
          });
        });
      }
      return settleOr(resolveEmbedUrl(embedUrl, url), null).then(function (vu) {
        return vu ? [{ label: displayLabel, videoUrl: vu }] : [];
      });
    });
    return collectJobs(jobs, optional);
  }).catch(function () { return []; });
}

function collectJobs(jobs, optional) {
  // Arrival collector (no timers, no polling): every job starts as
  // before and the result is checked at each settlement. All-settled
  // returns the full list (fast case, settle order preserved). With
  // rows already in hand, pending OPTIONAL lanes (Abyss/enc-dec,
  // modal, GDMirror — the lanes that can hang for 30s+) are abandoned
  // once elapsed passes 25s (>=15s with >=2 rows), and any pending
  // lane is abandoned past 40s (>=32s with >=3 rows). Never abandons
  // at 0 rows: an empty result is always fully settled, so a title
  // whose only productive lane is Abyss still waits for it.
  if (!Array.isArray(jobs) || !jobs.length) return Promise.resolve([]);
  return new Promise(function (resolve) {
    var out = [], settled = [], settledCount = 0, done = false;
    function finish() { if (!done) { done = true; resolve(out.slice()); } }
    function check() {
      if (settledCount === jobs.length) return finish();
      if (!out.length) return;
      var el = pxpElapsed();
      if (el >= 40000 || (out.length >= 3 && el >= 32000)) return finish();
      var pendingOptionalOnly = true;
      for (var i = 0; i < jobs.length; i++) {
        if (!settled[i] && !(optional && optional[i])) { pendingOptionalOnly = false; break; }
      }
      if (pendingOptionalOnly && (el >= 25000 || (out.length >= 2 && el >= 15000))) finish();
    }
    jobs.forEach(function (job, idx) {
      Promise.resolve(job).then(function (r) {
        settled[idx] = true; settledCount++;
        if (Array.isArray(r)) out.push.apply(out, r);
        check();
      }, function () { settled[idx] = true; settledCount++; check(); });
    });
  });
}

// Await a job normally; a rejection yields `fallback`, whose shape
// must match the job (array jobs [], embed jobs null).
function settleOr(promise, fallback) {
  return Promise.resolve(promise).catch(function () { return fallback; });
}

function qualityFromUrl(url) {
  var m = /(\d{3,4})p/i.exec(url);
  return m ? m[1] + "p" : "Unknown";
}

// ---------- main fetch ----------

function fetchStreams(type, slug, season, episode) {
  var episodeUrl, seriesPageUrl;
  if (type === "movies" || season == null || episode == null) {
    episodeUrl = BASE_URL + "/" + type + "/" + slug;
    seriesPageUrl = episodeUrl;
  } else {
    episodeUrl = BASE_URL + "/episode/" + slug + "-" + season + "x" + episode + "/";
    seriesPageUrl = BASE_URL + "/series/" + slug + "/";
  }
  return fetchHtml(episodeUrl, seriesPageUrl, 20000).catch(function () { return ""; }).then(function (html) {
    if (!html) return [];
    var serverNames = parseServerButtons(html);
    var iframeUrls = parseIframes(html);
    if (!iframeUrls.length) return [];

    var embeds = [];
    for (var i = 0; i < iframeUrls.length; i++) {
      var eu = iframeUrls[i];
      if (!eu) continue;
      var sn = serverNames[i] || ("Server " + (i + 1));
      // multi-language bundles carry data= base64 JSON [{language, link}]
      // (animesalt links, and piratexplay's own /proxy/multi.php)
      if (/animesalt\.(link|ac|cx)/.test(eu) || eu.indexOf("data=") !== -1) {
        try {
          var u = new URL(eu);
          var data = u.searchParams.get("data");
          if (data) {
            var pairs = JSON.parse(new TextDecoder().decode(b64decode(data)));
            if (Array.isArray(pairs) && pairs.length) {
              pairs.forEach(function (p) {
                if (p.language && p.link) embeds.push({ serverName: sn + " [" + p.language + "]", embedUrl: p.link });
              });
              continue;
            }
          }
        } catch (e) {}
      }
      embeds.push({ serverName: sn, embedUrl: eu });
    }

    // Dedupe embed URLs (language pairs can repeat a host).
    var seenEmbed = {}, deduped = [];
    embeds.forEach(function (em) {
      if (seenEmbed[em.embedUrl]) return;
      seenEmbed[em.embedUrl] = 1; deduped.push(em);
    });
    embeds = deduped;
    var allowed = /awstream\.net|as-cdn\d+\.top|awstream|ravok\.|piratexplay\.cc\/proxy\/|emturbovid\.com|bysezejataos\.com|bysetayico\.com|moonembd\.online|moonfeel\.online|moonfast\.online|iqsmartgames\.com|gdmirrorbot|techinmind|filemoon\.(sx|to|in)|abyssplayer\.com|rubystm\.com|streamruby|vidstreaming\.xyz/i;
    var factories = embeds.map(function (em) {
     return function () {
      if (isAbyssPlayerUrl(em.embedUrl)) {
        return settleOr(extractAbyssPlayerSources(em.embedUrl), []).then(function (ss) {
          return (Array.isArray(ss) ? ss : []).map(function (s) {
            var q = s.quality || qualityFromUrl(s.videoUrl);
            return abyssify({ name: "PirateXPlay", title: "PirateXPlay", size: formatStreamSize({ quality: q, season: season, episode: episode, source: "PirateXPlay", server: "AbyssPlayer", url: s.videoUrl }), url: s.videoUrl, quality: q, type: "direct" });
          });
        });
      }
      // piratexplay's own multi-mirror player: extract FM/Gdmirr/Abyss from modal
      if (isPiratexplayOwnPlayer(em.embedUrl)) {
        return settleOr(extractModalSources(em.embedUrl, episodeUrl), []).then(function (ss) {
          return (Array.isArray(ss) ? ss : []).map(function (s) {
            var _q = s.quality || qualityFromUrl(s.videoUrl);
            var _st = { name: "PirateXPlay", title: "PirateXPlay", size: formatStreamSize({ quality: _q, season: season, episode: episode, source: "PirateXPlay", server: (String(s.label || "Server").split(" · ")[0] || "Server"), url: s.videoUrl }), url: s.videoUrl, quality: _q, type: "direct" }; if (s.label.indexOf("AbyssPlayer") !== -1 || isAbyssStorageUrl(s.videoUrl)) return abyssify(_st); if (s.label.indexOf("FM") === 0 || isByseHost(em.embedUrl)) return fmify(_st, em.embedUrl); return _st;
          });
        });
      }
      if (!allowed.test(em.embedUrl)) return Promise.resolve([]);
      return settleOr(resolveEmbedUrl(em.embedUrl, episodeUrl), null).then(function (videoUrl) {
        if (!videoUrl) return [];
        var _o = { name: "PirateXPlay", title: "PirateXPlay", size: formatStreamSize({ quality: qualityFromUrl(videoUrl), season: season, episode: episode, source: "PirateXPlay", server: serverNameFromEmbed(em.embedUrl), url: videoUrl }), url: videoUrl, quality: qualityFromUrl(videoUrl), type: "direct" }; if (isAbyssStorageUrl(videoUrl)) return [abyssify(_o)]; if (isByseHost(em.embedUrl)) return [fmify(_o, em.embedUrl)]; return [_o];
      });
     };
    });
    // Optional lanes for the collector: Abyss (enc-dec fallback),
    // the own-player modal (contains an Abyss candidate) and
    // GDMirror (sequential mirrors can reach Abyss) may hang long
    // past the other lanes; with rows in hand they are abandoned.
    var optional = embeds.map(function (em) {
      return isAbyssPlayerUrl(em.embedUrl) || isPiratexplayOwnPlayer(em.embedUrl) || isGDMirrorHost(em.embedUrl);
    });
    // Wave-cap: on a fast title every job starts at once (identical
    // rows). If we are already slow, start Abyss + modal + the first
    // 4 other allowed embeds; the rest run only if that wave found
    // nothing and time remains.
    if (pxpElapsed() <= 15000) {
      return collectJobs(factories.map(function (f) { return f(); }), optional);
    }
    var wave1 = [], wave1Opt = [], wave2 = [], wave2Opt = [], otherCount = 0;
    embeds.forEach(function (em, idx) {
      var prio = isAbyssPlayerUrl(em.embedUrl) || isPiratexplayOwnPlayer(em.embedUrl);
      if (!prio && allowed.test(em.embedUrl) && otherCount < 4) { prio = true; otherCount++; }
      if (prio) { wave1.push(factories[idx]); wave1Opt.push(optional[idx]); }
      else { wave2.push(factories[idx]); wave2Opt.push(optional[idx]); }
    });
    return collectJobs(wave1.map(function (f) { return f(); }), wave1Opt).then(function (rows) {
      // Wave 2 start-deadline: only an empty wave 1 inside 40s
      // elapsed earns the remaining embeds.
      if ((rows && rows.length) || !wave2.length || pxpElapsed() > 40000) return rows;
      return collectJobs(wave2.map(function (f) { return f(); }), wave2Opt);
    });
  }).catch(function () { return []; });
}

function fetchStreamsByTitle(title, stremioType, season, episode) {
  var pxpType = stremioType === "movie" ? "movies" : "series";
  var queries = buildSearchQueries(title);
  // Query variants run in PARALLEL (the sequential walk burned >25s
  // on Shin-chan's never-matching canonical variants before the
  // alias chain even started). Selection is unchanged: queries are
  // still considered in order, first query with an exact-gate hit
  // wins, best score inside it.
  return Promise.all(queries.map(function (q) {
    return searchAnime(q).catch(function () { return []; });
  })).then(function (perQuery) {
    var best = null;
    for (var qi = 0; qi < perQuery.length && !best; qi++) {
      var cards = Array.isArray(perQuery[qi]) ? perQuery[qi] : [];
      if (!cards.length) continue;
      var typed = cards.filter(function (c) { return c && c.type === pxpType; });
      var pool = typed.length ? typed : cards;
      var bestScore = 0;
      pool.forEach(function (c) {
        if (!c || !isExactTitle(title, c.title)) return; // zero-mismatch gate
        var sc = titleScore(c.title, title);
        if (sc > bestScore) { bestScore = sc; best = c; }
      });
    }
    if (!best) return [];
    var targetSlug = best.slug;
    if (season != null) {
      var adjusted = best.slug.replace(/(-season-)\d+(-\d+)$/, "$1" + season + "$2");
      if (adjusted !== best.slug) targetSlug = adjusted;
    }
    return fetchStreams(best.type, targetSlug, season, episode);
  });
}

// Byse/Filemoon streams (the "FM" entries) went out bare and failed
// at playback - their SprintCDN links are minted for the embed
// session (the payload even binds the requester ASN and expires in
// ~15 min). Present the embed page as referer, like the real player.
var FM_PLAYBACK_UA = HEADERS["User-Agent"];
function fmify(stream, embedUrl) {
  var h = { Referer: embedUrl, "User-Agent": FM_PLAYBACK_UA };
  stream.headers = h;
  stream.behaviorHints = { notWebReady: true, proxyHeaders: { request: h } };
  return stream;
}

function serverNameFromEmbed(u) {
  u = String(u || "").toLowerCase();
  if (u.indexOf("filemoon") !== -1 || u.indexOf("moon") !== -1) return "Filemoon";
  if (u.indexOf("streamruby") !== -1 || u.indexOf("rubystm") !== -1) return "StreamRuby";
  if (u.indexOf("byse") !== -1) return "Byse";
  if (u.indexOf("gdmirror") !== -1 || u.indexOf("techinmind") !== -1) return "GDMirror";
  if (u.indexOf("awstream") !== -1 || u.indexOf("as-cdn") !== -1) return "AWSStream";
  if (u.indexOf("emturbovid") !== -1) return "EmTurboVid";
  if (u.indexOf("vidstreaming") !== -1) return "VidStreaming";
  if (u.indexOf("abyssplayer") !== -1) return "AbyssPlayer";
  return "Server";
}

// __STREAM_LABEL_FORMATTER__ v2: one-line emoji label for every stream.
// Movie:  🎬 <Title> • 📺 <Quality> • 🔊 <Audio> • 💬 <Subs> • 🖥️ <Provider> • 🗄️ <Server>
// Series: 🎬 <Title> • 📺 <Quality> • 📂 Season <N> • 🎞️ Episode <N> • 🔊 <Audio> • 💬 <Subs> • 🖥️ <Provider> • 🗄️ <Server>
// Segments with no data are omitted, except Quality (always shown, "Unknown" fallback).
// Server = explicit server label when the provider knows one, else the stream URL's hostname.
// Pure string work, no timers, no TextEncoder, no fetch. Never throws.
function formatStreamLabel(o) {
  try {
    o = o || {};
    var parts = [];
    function str(v) { return (v === undefined || v === null) ? "" : String(v).trim(); }
    function langName(v) {
      var k = str(v).toLowerCase();
      var map = { en: "English", eng: "English", english: "English", hi: "Hindi", hin: "Hindi", hindi: "Hindi",
        es: "Spanish", spa: "Spanish", fr: "French", fre: "French", fra: "French", de: "German", ger: "German", deu: "German",
        it: "Italian", ita: "Italian", pt: "Portuguese", por: "Portuguese", ru: "Russian", rus: "Russian",
        ar: "Arabic", ara: "Arabic", bn: "Bengali", ben: "Bengali", zh: "Chinese", chi: "Chinese", zho: "Chinese",
        ja: "Japanese", jpn: "Japanese", ko: "Korean", kor: "Korean", ta: "Tamil", tam: "Tamil", te: "Telugu", tel: "Telugu",
        ml: "Malayalam", mal: "Malayalam", mr: "Marathi", mar: "Marathi", pa: "Punjabi", pan: "Punjabi",
        ur: "Urdu", urd: "Urdu", id: "Indonesian", ind: "Indonesian", ms: "Malay", msa: "Malay", vi: "Vietnamese",
        vie: "Vietnamese", th: "Thai", tha: "Thai", tl: "Filipino", fil: "Filipino", nl: "Dutch", nld: "Dutch",
        sv: "Swedish", swe: "Swedish", da: "Danish", dan: "Danish", fi: "Finnish", fin: "Finnish",
        no: "Norwegian", nor: "Norwegian", pl: "Polish", pol: "Polish", tr: "Turkish", tur: "Turkish",
        uk: "Ukrainian", ukr: "Ukrainian", cs: "Czech", ces: "Czech", cze: "Czech", el: "Greek", ell: "Greek",
        he: "Hebrew", heb: "Hebrew", ro: "Romanian", ron: "Romanian", rum: "Romanian", hu: "Hungarian", hun: "Hungarian", arabic: "Arabic", bengali: "Bengali", chinese: "Chinese", filipino: "Filipino", indonesian: "Indonesian", portuguese: "Portuguese", russian: "Russian", urdu: "Urdu", spanish: "Spanish", french: "French", german: "German", italian: "Italian", japanese: "Japanese", korean: "Korean", tamil: "Tamil", telugu: "Telugu", malayalam: "Malayalam", marathi: "Marathi", punjabi: "Punjabi", vietnamese: "Vietnamese", thai: "Thai", dutch: "Dutch", swedish: "Swedish", danish: "Danish", finnish: "Finnish", norwegian: "Norwegian", polish: "Polish", turkish: "Turkish", ukrainian: "Ukrainian", czech: "Czech", greek: "Greek", hebrew: "Hebrew", romanian: "Romanian", malay: "Malay" };
      if (map[k]) return map[k];
      return str(v);
    }
    var title = str(o.title);
    if (title) parts.push("🎬 " + title);
    var q = str(o.quality);
    if (!q || q.toLowerCase() === "unknown") q = "Unknown";
    parts.push("📺 " + q);
    if (o.season !== undefined && o.season !== null && String(o.season) !== "") parts.push("📂 Season " + o.season);
    if (o.episode !== undefined && o.episode !== null && String(o.episode) !== "") parts.push("🎞️ Episode " + o.episode);
    var audio = o.audio;
    if (Array.isArray(audio)) audio = audio.filter(function (a) { return str(a); }).join(" / ");
    audio = str(audio);
    if (audio && audio.toLowerCase() !== "unknown") parts.push("🔊 " + audio);
    var subs = o.subtitles;
    var langs = [];
    if (Array.isArray(subs)) {
      for (var i = 0; i < subs.length; i++) {
        var lg = (subs[i] && typeof subs[i] === "object") ? (subs[i].language || subs[i].name) : subs[i];
        lg = langName(lg);
        if (lg && langs.indexOf(lg) === -1) langs.push(lg);
      }
    } else if (typeof subs === "string" && str(subs)) { langs = [langName(subs)]; }
    if (langs.length) {
      var shown = langs.slice(0, 3).join(", ");
      if (langs.length > 3) shown += " +" + (langs.length - 3) + " more";
      parts.push("💬 " + shown);
    }
    var size = str(o.size);
    if (size) parts.push("📦 " + size);
    var extra = str(o.extra);
    if (extra) parts.push(extra);
    var src = str(o.source) || str(o.provider);
    if (src) parts.push("🖥️ " + src);
    var server = str(o.server);
    if (!server && str(o.url)) {
      var h = str(o.url).split("/")[2] || "";
      server = h.replace(/^www\./, "");
    }
    if (server) parts.push("🗄️ " + server);
    return parts.join(" • ");
  } catch (e) {
    try { return (o && (o.source || o.provider) ? String(o.source || o.provider) : "Stream") + " • " + (o && o.quality ? String(o.quality) : "Unknown"); } catch (e2) { return "Stream"; }
  }
}

// __STREAM_LABEL_FORMATTER__ v4 (size): user-spec body — heading is the provider name (in `name`), body is the essential info.
// Body lines: 🎬 Title [(Year)] | 📂 Season N • 🎞️ Episode N (series only) | 💎 Quality | ⏱️ Runtime | 🔊 Audio | 💾 File size | 🗄️ Server | 💬 Subtitles.
// Only lines with data are shown. Pure string work, no timers, no TextEncoder, no fetch. Never throws.
function formatStreamSize(o) {
  try {
    o = o || {};
    function str(v) { return (v === undefined || v === null) ? "" : String(v).trim(); }
    function langName(v) {
      var k = str(v).toLowerCase();
      var map = { en: "English", eng: "English", english: "English", hi: "Hindi", hin: "Hindi", hindi: "Hindi",
        es: "Spanish", fr: "French", de: "German", it: "Italian", pt: "Portuguese", ru: "Russian",
        ar: "Arabic", bn: "Bengali", zh: "Chinese", ja: "Japanese", ko: "Korean", ta: "Tamil", te: "Telugu",
        ml: "Malayalam", mr: "Marathi", pa: "Punjabi", ur: "Urdu", id: "Indonesian", ms: "Malay",
        vi: "Vietnamese", th: "Thai", tl: "Filipino", nl: "Dutch", sv: "Swedish", da: "Danish",
        fi: "Finnish", no: "Norwegian", pl: "Polish", tr: "Turkish", uk: "Ukrainian", cs: "Czech",
        el: "Greek", he: "Hebrew", ro: "Romanian", hu: "Hungarian" };
      if (map[k]) return map[k];
      return str(v);
    }
    var lines = [];
    var title = str(o.title);
    if (title) {
      var t = "🎬 " + title;
      var year = str(o.year);
      if (year) t += " (" + year + ")";
      lines.push(t);
    }
    if (o.season !== undefined && o.season !== null && String(o.season) !== "" &&
        o.episode !== undefined && o.episode !== null && String(o.episode) !== "")
      lines.push("📂 Season " + o.season + " • 🎞️ Episode " + o.episode);
    var q = str(o.quality);
    if (q && q.toLowerCase() !== "unknown") lines.push("💎 " + q);
    var rt = o.runtime;
    var rtMin = 0;
    if (typeof rt === "number" && rt > 0) rtMin = Math.round(rt);
    else if (typeof rt === "string" && /^\d+$/.test(rt.trim())) rtMin = parseInt(rt.trim(), 10);
    if (rtMin > 0) {
      var rh = Math.floor(rtMin / 60), rm = rtMin % 60;
      lines.push("⏱️ " + (rh > 0 ? rh + "h " + (rm < 10 ? "0" : "") + rm + "m" : rm + "m"));
    }
    var audio = o.audio;
    if (Array.isArray(audio)) audio = audio.filter(function (a) { return str(a); }).join(" / ");
    audio = str(audio);
    if (audio && audio.toLowerCase() !== "unknown") lines.push("🔊 " + audio);
    var size = str(o.size);
    if (size) lines.push("💾 " + size);
    var server = str(o.server);
    if (!server && str(o.url)) {
      var h = str(o.url).split("/")[2] || "";
      server = h.replace(/^www\./, "");
    }
    if (server) lines.push("🗄️ " + server);
    var subs = o.subtitles;
    var langs = [];
    if (Array.isArray(subs)) {
      for (var i = 0; i < subs.length; i++) {
        var lg = (subs[i] && typeof subs[i] === "object") ? (subs[i].language || subs[i].name) : subs[i];
        lg = langName(lg);
        if (lg && langs.indexOf(lg) === -1) langs.push(lg);
      }
    } else if (typeof subs === "string" && str(subs)) { langs = [langName(subs)]; }
    if (langs.length) {
      var shown = langs.slice(0, 3).join(", ");
      if (langs.length > 3) shown += " +" + (langs.length - 3) + " more";
      lines.push("💬 " + shown);
    }
    return lines.join("\n");
  } catch (e) { return ""; }
}

// Quality rank (v1.0.26, 2026-12-17 fast-path; rank rules 2026-12-12): rows sort highest first —
// 4K/2160p, 1080p, 720p, 480p, 360p. "HD" counts as 720p, "SD" as
// 480p, anything unrecognized ranks last (0). The sort is stable:
// equal qualities keep their original order.
function piratexplayQualityRank(q) {
  var s = String(q || "").toLowerCase();
  if (/4k|2160|uhd/.test(s)) return 2160;
  var m = s.match(/(\d{3,4})/);
  if (m) return parseInt(m[1], 10);
  if (/hd/.test(s)) return 720;
  if (/sd/.test(s)) return 480;
  return 0;
}
function piratexplaySortByQuality(rows) {
  if (!Array.isArray(rows)) rows = [];
  return rows.map(function (r, i) { return { r: r, i: i }; }).sort(function (a, b) {
    var d = piratexplayQualityRank(b.r && b.r.quality) - piratexplayQualityRank(a.r && a.r.quality);
    return d !== 0 ? d : a.i - b.i;
  }).map(function (x) { return x.r; });
}
// The Nuvio phone app re-sorts each provider's rows alphabetically by
// description text (quality first), which flips highest-first into
// lowest-first. Prefixing the quality label with invisible spaces —
// more spaces for higher quality — makes that alphabetical sort land
// highest-first again. Labels still read normally; the TV app keeps
// provider order and is unaffected.
function piratexplayPrefixQuality(rows) {
  (Array.isArray(rows) ? rows : []).forEach(function (r) {
    if (!r || r.quality == null || String(r.quality) === "") return;
    var rank = piratexplayQualityRank(r.quality);
    var n = rank > 2160 ? 7 : rank >= 2160 ? 6 : rank >= 1080 ? 5
      : rank >= 720 ? 4 : rank >= 480 ? 3 : rank >= 360 ? 2 : rank > 0 ? 1 : 0;
    var pad = "";
    for (var i = 0; i < n; i++) pad += " ";
    r.quality = pad + r.quality;
  });
  return rows;
}

function getStreams(tmdbId, mediaType, seasonNum, episodeNum) {
  var stremioType = mediaType === "tv" ? "series" : "movie";
  PXP_T0 = Date.now();
  _pxpAbyssCache = {};
  // Pre-warm alt titles in parallel with the canonical chain (needs
  // only id/type); awaited only if the canonical chain finds nothing.
  var altP = tmdbAltTitles(tmdbId, mediaType).then(function (v) { return v || []; });
  return tmdbTitle(tmdbId, mediaType).then(function (title) {
    if (!title) return [];
    return fetchStreamsByTitle(title, stremioType, seasonNum, episodeNum).then(function (streams) {
      if (streams && streams.length) return streams;
      return altP.then(function (alts) {
        if (!Array.isArray(alts)) alts = [];
        var chain = Promise.resolve([]);
        alts.forEach(function (alt) {
          chain = chain.then(function (got) {
            // Start an alias inside 40s elapsed. Canonical Shin-chan
            // searches (3 sequential variants, gate can never pass)
            // alone burn >25s in sandbox, so the old 25s gate blocked
            // the only chain that finds rows.
            if ((got && got.length) || pxpElapsed() > 40000) return got;
            return fetchStreamsByTitle(alt, stremioType, seasonNum, episodeNum);
          });
        });
        return chain;
      });
    });
  }).then(function (rows) {
    return piratexplayPrefixQuality(piratexplaySortByQuality(rows || []));
  }).catch(function () { return []; });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { getStreams: getStreams };
} else {
  global.PirateXPlayScraperModule = { getStreams: getStreams };
}

/* __CHAIN_RETRY_POSTLUDE__ v2: in a full TV search, providers die when
   the fetch service drops a hop or sits in a dead window. If a chain
   comes back empty, re-run it - the re-run is naturally spaced by the
   first attempt's own duration, which spans the short windows. Up to
   3 attempts, gated on total elapsed (<20s for #2, <38s for #3) so a
   slow provider never overruns the app budget. */
(function () {
  try {
    var g = (typeof globalThis !== "undefined") ? globalThis : null;
    var orig = null;
    if (typeof module !== "undefined" && module.exports && typeof module.exports.getStreams === "function") orig = module.exports.getStreams;
    else if (g && typeof g.getStreams === "function") orig = g.getStreams;
    if (!orig || orig.__chainRetry) return;
    var wrapped = function () {
      var args = arguments;
      var t0 = Date.now();
      var tries = 0;
      var run = function () {
        tries++;
        return Promise.resolve().then(function () { return orig.apply(null, args); }).then(function (res) {
          var el = Date.now() - t0;
          if (Array.isArray(res) && res.length === 0 && ((tries === 1 && el < 20000) || (tries === 2 && el < 38000))) return run();
          return res;
        }, function () {
          var el = Date.now() - t0;
          if ((tries === 1 && el < 20000) || (tries === 2 && el < 38000)) return run();
          return [];
        });
      };
      return run();
    };
    wrapped.__chainRetry = true;
    if (typeof module !== "undefined" && module.exports) module.exports.getStreams = wrapped;
    if (g) { try { g.getStreams = wrapped; } catch (e) {} }
  } catch (e) {}
})();
