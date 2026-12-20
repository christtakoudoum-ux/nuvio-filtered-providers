/**
 * vidfast - Built from src/vidfast/
 * Generated: 2026-07-11T13:16:03.031Z
 */
var __defProp = Object.defineProperty;
var __defProps = Object.defineProperties;
var __getOwnPropDescs = Object.getOwnPropertyDescriptors;
var __getOwnPropSymbols = Object.getOwnPropertySymbols;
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

// src/vidfast/constants.js
var VIDFAST_API = "https://vidfast.pro";
var DECRYPT_API = "https://enc-dec.app/api";
var HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  "Referer": "https://vidfast.pro/",
  "X-Requested-With": "XMLHttpRequest"
};

// src/vidfast/utils.js
function generateM3u8(_0) {
  return __async(this, arguments, function* (masterUrl, headers = {}) {
    try {
      console.log(`[VidFast] Parsing master m3u8: ${masterUrl}`);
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
      console.warn(`[VidFast] Error parsing M3U8, returning empty.`, err);
      return [];
    }
  });
}

// src/vidfast/index.js
function getStreams(tmdbId, mediaType, season, episode) {
  return __async(this, null, function* () {
    console.log(`[VidFast] Fetching streams for ${mediaType} ${tmdbId}`);
    try {
      const isMovie = mediaType !== "tv" && season == null;
      const pageUrl = isMovie ? `${VIDFAST_API}/movie/${tmdbId}/` : `${VIDFAST_API}/tv/${tmdbId}/${season}/${episode}/`;
      console.log(`[VidFast] Loading page: ${pageUrl}`);
      const pageResp = yield fetch(pageUrl, { headers: HEADERS });
      const pageHtml = yield pageResp.text();
      const encodedMatch = pageHtml.match(/\\"en\\":\\"(.*?)\\"/);
      if (!encodedMatch || !encodedMatch[1]) {
        console.log(`[VidFast] No encoded token found in page`);
        return [];
      }
      const encodedText = encodedMatch[1];
      const decApiUrl = `${DECRYPT_API}/enc-vidfast?text=${encodedText}&version=1`;
      const decConfigResp = yield fetch(decApiUrl);
      const decConfigJson = yield decConfigResp.json();
      const decConfig = decConfigJson.result;
      if (!decConfig || !decConfig.servers || !decConfig.stream || !decConfig.token) {
        console.log(`[VidFast] Incomplete decryption config`);
        return [];
      }
      const serversUrl = decConfig.servers;
      const streamBaseUrl = decConfig.stream;
      const csrfToken = decConfig.token;
      const authedHeaders = __spreadProps(__spreadValues({}, HEADERS), {
        "X-CSRF-Token": csrfToken
      });
      const serversEncResp = yield fetch(serversUrl, {
        method: "POST",
        headers: authedHeaders
      });
      const serversEncrypted = yield serversEncResp.text();
      const serversDecResp = yield fetch(`${DECRYPT_API}/dec-vidfast`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": HEADERS["User-Agent"] },
        body: JSON.stringify({ text: serversEncrypted, version: "1" })
      });
      const serversDecJson = yield serversDecResp.json();
      const serversList = serversDecJson.result;
      if (!Array.isArray(serversList) || serversList.length === 0) {
        console.log(`[VidFast] No servers in decrypted response`);
        return [];
      }
      console.log(`[VidFast] Found ${serversList.length} server(s)`);
      const streamPromises = serversList.map(
        (server) => fetchServerStream(server, streamBaseUrl, authedHeaders).catch(() => [])
      );
      const results = yield Promise.all(streamPromises);
      const streams = [];
      for (const result of results) {
        if (result.length > 0) {
          streams.push(...result);
        }
      }
      console.log(`[VidFast] Returning ${streams.length} streams`);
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
      console.error(`[VidFast] Error: ${error.message}`);
      return [];
    }
  });
}
function fetchServerStream(server, streamBaseUrl, authedHeaders) {
  return __async(this, null, function* () {
    try {
      const serverHash = server.data;
      if (!serverHash)
        return [];
      const serverName = server.name || "Default";
      const serverDesc = server.description || "";
      const finalStreamUrl = `${streamBaseUrl}/${serverHash}`;
      const streamEncResp = yield fetch(finalStreamUrl, {
        method: "POST",
        headers: authedHeaders
      });
      const streamEncrypted = yield streamEncResp.text();
      if (!streamEncrypted || streamEncrypted.trim() === "")
        return [];
      const streamDecResp = yield fetch(`${DECRYPT_API}/dec-vidfast`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": HEADERS["User-Agent"] },
        body: JSON.stringify({ text: streamEncrypted, version: "1" })
      });
      const streamDecJson = yield streamDecResp.json();
      const streamData = streamDecJson.result;
      if (!streamData || !streamData.url)
        return [];
      const fileUrl = streamData.url;
      const is4k = streamData["4kAvailable"] === true || serverDesc && serverDesc.toLowerCase().includes("4k");
      const quality = is4k ? "2160p" : "1080p";
      const isM3u8 = fileUrl.includes(".m3u8");
      const streams = [{
        name: `Vidfast [${serverName}]`,
        title: isM3u8 ? "Auto" : serverDesc || quality,
        url: fileUrl,
        quality: isM3u8 ? "Auto" : quality,
        type: isM3u8 ? "m3u8" : fileUrl.includes(".mp4") || fileUrl.includes(".mkv") ? "video" : null,
        headers: authedHeaders,
        provider: "vidfast"
      }];
      if (isM3u8) {
        try {
          const extraStreams = yield generateM3u8(fileUrl, authedHeaders);
          extraStreams.forEach((s) => {
            streams.push({
              name: `Vidfast [${serverName}]`,
              title: s.quality,
              url: s.url,
              quality: s.quality,
              type: "m3u8",
              headers: authedHeaders,
              provider: "vidfast"
            });
          });
        } catch (e) {
        }
      }
      console.log(`[VidFast] ${serverName}: found stream (${isM3u8 ? "Adaptive" : quality})`);
      const _sortedStreams = streams.map((s) => __spreadProps(__spreadValues({}, s), { quality: getSortedQuality(s.quality) }));
      _sortedStreams.sort((a, b) => {
        const countA = (a.quality.match(/\u200B/g) || []).length;
        const countB = (b.quality.match(/\u200B/g) || []).length;
        return countA - countB;
      });
      return _sortedStreams;
    } catch (e) {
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
