/**
 * autoembed - Built from src/autoembed/
 * Generated: 2026-07-11T13:16:02.874Z
 */
var __create = Object.create;
var __defProp = Object.defineProperty;
var __defProps = Object.defineProperties;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropDescs = Object.getOwnPropertyDescriptors;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getOwnPropSymbols = Object.getOwnPropertySymbols;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __propIsEnum = Object.prototype.propertyIsEnumerable;
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __spreadValues = (a, b) => {
  for (var prop in b || (b = {}))
    if (__hasOwnProp.call(b, prop))
      __defNormalProp(a, prop, b[prop]);
  if (__getOwnPropSymbols)
    for (var prop of __getOwnPropSymbols(b)) {
      if (__propIsEnum.call(b, prop))
        __defNormalProp(a, prop, b[prop]);
    }
  return a;
};
var __spreadProps = (a, b) => __defProps(a, __getOwnPropDescs(b));
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __async = (__this, __arguments, generator) => {
  return new Promise((resolve, reject) => {
    var fulfilled = (value) => {
      try {
        step(generator.next(value));
      } catch (e) {
        reject(e);
      }
    };
    var rejected = (value) => {
      try {
        step(generator.throw(value));
      } catch (e) {
        reject(e);
      }
    };
    var step = (x) => x.done ? resolve(x.value) : Promise.resolve(x.value).then(fulfilled, rejected);
    step((generator = generator.apply(__this, __arguments)).next());
  });
};

// src/autoembed/index.js
var import_cheerio_without_node_native = __toESM(require("cheerio-without-node-native"));

// src/autoembed/constants.js
var AUTOEMBED_API = "https://player.autoembed.app";
var HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  "Referer": "https://player.autoembed.app/"
};
var TMDB_API_KEY = "439c478a771f35c05022f9feabcca01c";

// src/autoembed/utils.js
function generateM3u8(_0) {
  return __async(this, arguments, function* (masterUrl, headers = {}) {
    try {
      console.log(`[M3U8] Parsing master m3u8: ${masterUrl}`);
      const resp = yield fetch(masterUrl, { headers });
      const text = (yield resp.text()).replace(/\r/g, "");
      const baseUri = masterUrl.substring(0, masterUrl.lastIndexOf("/")) + "/";
      const results = [];
      const regex = /#EXT-X-STREAM-INF:.*?RESOLUTION=(\d+x\d+).*?\n([^\n]+)/g;
      let match;
      while ((match = regex.exec(text)) !== null) {
        const height = parseInt(match[1].split("x")[1]);
        if (height < 720)
          continue;
        const res = height + "p";
        let url = match[2].trim();
        if (!url.startsWith("http")) {
          if (url.startsWith("/")) {
            const root = new URL(masterUrl).origin;
            url = root + url;
          } else {
            url = baseUri + url;
          }
        }
        results.push({
          quality: res,
          url
        });
      }
      return results;
    } catch (err) {
      console.warn(`[M3U8] Error parsing M3U8, returning empty.`, err);
      return [];
    }
  });
}

// src/autoembed/index.js
function getStreams(tmdbId, mediaType, season, episode) {
  return __async(this, null, function* () {
    console.log(`[AutoEmbed] Fetching streams for ${mediaType} ${tmdbId}`);
    try {
      const imdbId = yield getImdbId(tmdbId, mediaType);
      if (!imdbId) {
        console.warn(`[AutoEmbed] Could not resolve IMDB ID for TMDB ${tmdbId}`);
        return [];
      }
      console.log(`[AutoEmbed] Resolved IMDB ID: ${imdbId}`);
      const isMovie = mediaType !== "tv" && season == null;
      const url = isMovie ? `${AUTOEMBED_API}/embed/movie/${imdbId}` : `${AUTOEMBED_API}/embed/tv/${imdbId}/${season}/${episode}`;
      console.log(`[AutoEmbed] Fetching embed page: ${url}`);
      const resp = yield fetch(url, { headers: HEADERS });
      const text = (yield resp.text()).replace(/\r/g, "");
      const embedMatch = text.match(/var\s+embedUrlValue\s*=\s*"([^"]+)";/);
      if (!embedMatch || !embedMatch[1]) {
        console.log(`[AutoEmbed] No embedUrlValue found in page`);
        return [];
      }
      let embedUrl = embedMatch[1];
      if (!embedUrl.startsWith("http")) {
        embedUrl = embedUrl.startsWith("//") ? "https:" + embedUrl : "https://" + embedUrl;
      }
      console.log(`[AutoEmbed] Extracted embed URL: ${embedUrl}`);
      const streams = yield extractFromEmbed(embedUrl);
      console.log(`[AutoEmbed] Returning ${streams.length} streams`);
      const seen = /* @__PURE__ */ new Set();
      const uniqueStreams = [];
      for (const s of streams) {
        if (s.url && !seen.has(s.url)) {
          seen.add(s.url);
          uniqueStreams.push(s);
        }
      }
      const _sortedStreams = uniqueStreams.map((s) => __spreadProps(__spreadValues({}, s), { quality: getSortedQuality(s.quality) }));
      _sortedStreams.sort((a, b) => {
        const countA = (a.quality.match(/\u200B/g) || []).length;
        const countB = (b.quality.match(/\u200B/g) || []).length;
        return countA - countB;
      });
      return _sortedStreams;
    } catch (error) {
      console.error(`[AutoEmbed] Error: ${error.message}`);
      return [];
    }
  });
}
function getImdbId(tmdbId, mediaType) {
  return __async(this, null, function* () {
    try {
      const type = mediaType === "tv" ? "tv" : "movie";
      const url = `https://api.themoviedb.org/3/${type}/${tmdbId}/external_ids?api_key=${TMDB_API_KEY}`;
      const resp = yield fetch(url);
      const data = yield resp.json();
      return data.imdb_id || null;
    } catch (e) {
      return null;
    }
  });
}
function extractFromEmbed(embedUrl) {
  return __async(this, null, function* () {
    try {
      const resp = yield fetch(embedUrl, {
        headers: __spreadProps(__spreadValues({}, HEADERS), { "Referer": AUTOEMBED_API + "/" })
      });
      const html = yield resp.text();
      const streams = [];
      const origin = new URL(embedUrl).origin;
      const m3u8Matches = html.match(/(?:file|source|src|url|playlist)\s*[:=]\s*["']([^"']*\.m3u8[^"']*)/gi) || [];
      for (const match of m3u8Matches) {
        const urlMatch = match.match(/["']([^"']*\.m3u8[^"']*)/);
        if (urlMatch && urlMatch[1]) {
          const masterUrl = urlMatch[1];
          streams.push({
            name: "AutoEmbed",
            title: "Auto",
            url: masterUrl,
            quality: "Auto",
            type: "m3u8",
            headers: { "Referer": embedUrl, "Origin": origin, "User-Agent": HEADERS["User-Agent"] },
            provider: "autoembed"
          });
          try {
            const extraStreams = yield generateM3u8(masterUrl, {
              "Referer": embedUrl,
              "User-Agent": HEADERS["User-Agent"]
            });
            extraStreams.forEach((s) => {
              streams.push({
                name: "AutoEmbed",
                title: s.quality,
                url: s.url,
                quality: s.quality,
                type: "m3u8",
                headers: { "Referer": embedUrl, "Origin": origin, "User-Agent": HEADERS["User-Agent"] },
                provider: "autoembed"
              });
            });
          } catch (err) {
          }
        }
      }
      const mp4Matches = html.match(/(?:file|source|src|url)\s*[:=]\s*["']([^"']*\.mp4[^"']*)/gi) || [];
      for (const match of mp4Matches) {
        const urlMatch = match.match(/["']([^"']*\.mp4[^"']*)/);
        if (urlMatch && urlMatch[1]) {
          streams.push({
            name: "AutoEmbed",
            title: "Direct",
            url: urlMatch[1],
            quality: "Auto",
            type: "video",
            headers: { "Referer": embedUrl, "Origin": origin, "User-Agent": HEADERS["User-Agent"] },
            provider: "autoembed"
          });
        }
      }
      if (streams.length === 0) {
        const $ = import_cheerio_without_node_native.default.load(html);
        let nestedSrc = $("iframe").attr("src") || "";
        if (nestedSrc && !nestedSrc.includes("about:blank")) {
          if (!nestedSrc.startsWith("http")) {
            nestedSrc = nestedSrc.startsWith("//") ? "https:" + nestedSrc : new URL(nestedSrc, embedUrl).href;
          }
          console.log(`[AutoEmbed] Found nested iframe: ${nestedSrc}`);
          const nestedResp = yield fetch(nestedSrc, {
            headers: __spreadProps(__spreadValues({}, HEADERS), { "Referer": embedUrl })
          });
          const nestedHtml = yield nestedResp.text();
          const nestedOrigin = new URL(nestedSrc).origin;
          const nestedM3u8 = nestedHtml.match(/(?:file|source|src|url|playlist)\s*[:=]\s*["']([^"']*\.m3u8[^"']*)/i);
          if (nestedM3u8 && nestedM3u8[1]) {
            const masterUrl = nestedM3u8[1];
            streams.push({
              name: "AutoEmbed",
              title: "Auto",
              url: masterUrl,
              quality: "Auto",
              type: "m3u8",
              headers: { "Referer": nestedSrc, "Origin": nestedOrigin, "User-Agent": HEADERS["User-Agent"] },
              provider: "autoembed"
            });
            try {
              const extraStreams = yield generateM3u8(masterUrl, {
                "Referer": nestedSrc,
                "User-Agent": HEADERS["User-Agent"]
              });
              extraStreams.forEach((s) => {
                streams.push({
                  name: "AutoEmbed",
                  title: s.quality,
                  url: s.url,
                  quality: s.quality,
                  type: "m3u8",
                  headers: { "Referer": nestedSrc, "Origin": nestedOrigin, "User-Agent": HEADERS["User-Agent"] },
                  provider: "autoembed"
                });
              });
            } catch (err) {
            }
          }
          const nestedMp4 = nestedHtml.match(/(?:file|source|src|url)\s*[:=]\s*["']([^"']*\.mp4[^"']*)/i);
          if (nestedMp4 && nestedMp4[1]) {
            streams.push({
              name: "AutoEmbed",
              title: "Direct",
              url: nestedMp4[1],
              quality: "Auto",
              type: "video",
              headers: { "Referer": nestedSrc, "Origin": nestedOrigin, "User-Agent": HEADERS["User-Agent"] },
              provider: "autoembed"
            });
          }
        }
      }
      const _sortedStreams = streams.map((s) => __spreadProps(__spreadValues({}, s), { quality: getSortedQuality(s.quality) }));
      _sortedStreams.sort((a, b) => {
        const countA = (a.quality.match(/\u200B/g) || []).length;
        const countB = (b.quality.match(/\u200B/g) || []).length;
        return countA - countB;
      });
      return _sortedStreams;
    } catch (e) {
      console.error(`[AutoEmbed] Embed extraction error: ${e.message}`);
      return [];
    }
  });
}
function getSortedQuality(quality) {
  if (!quality)
    return "Auto";
  const q = quality.toLowerCase();
  if (q.includes("auto")) {
    return "Auto";
  }
  if (q.includes("2160") || q.includes("4k") || q.includes("uhd")) {
    return "\u200B" + quality;
  }
  if (q.includes("1080") || q.includes("fhd")) {
    return "\u200B\u200B" + quality;
  }
  if (q.includes("720") || q.includes("hd")) {
    return "\u200B\u200B\u200B" + quality;
  }
  if (q.includes("480") || q.includes("sd")) {
    return "\u200B\u200B\u200B\u200B" + quality;
  }
  if (q.includes("360")) {
    return "\u200B\u200B\u200B\u200B\u200B" + quality;
  }
  return "\u200B\u200B\u200B\u200B" + quality;
}
module.exports = { getStreams };
