import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runCheck, loadHealth, buildManifest, fetchJson, baseOf, ROOT } from './lib.mjs';

const PORT = process.env.PORT || 8080;
const CHECK_EVERY_HOURS = Number(process.env.CHECK_INTERVAL_HOURS || 6);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';

let report = await loadHealth();
if (!report) { console.log('No health data yet, running first check…'); report = await runCheck(); }
setInterval(async () => {
  try { report = await runCheck(); console.log('Re-checked providers', report.generatedAt, report.summary); }
  catch (e) { console.error('Re-check failed, keeping last good list', e); }
}, CHECK_EVERY_HOURS * 3600 * 1000).unref?.();

const healthy = () => (report?.sources || []).filter(r => (r.status === 'pass' || r.status === 'warn') && r.manifest);

function send(res, status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'cache-control': 'public, max-age=300',
  });
  res.end(text);
}

async function mergeResource(name, type, id, key) {
  const jobs = healthy()
    .filter(h => h.manifest.resources.includes(name))
    .map(async h => {
      const { base, query } = baseOf(h.manifestUrl);
      try {
        const r = await fetchJson(`${base}/${name}/${type}/${encodeURIComponent(id)}.json${query}`, 15000);
        const items = r.ok && r.json && Array.isArray(r.json[key]) ? r.json[key] : [];
        return items.map(item => name === 'stream'
          ? { ...item, name: item.name ? `[${h.manifest.name}] ${item.name}` : h.manifest.name }
          : item);
      } catch { return []; }
    });
  const all = (await Promise.all(jobs)).flat();
  const seen = new Set();
  return all.filter(item => {
    const k = item.url || (item.infoHash ? `${item.infoHash}:${item.fileIdx ?? ''}` : JSON.stringify(item).slice(0, 200));
    if (seen.has(k)) return false;
    seen.add(k); return true;
  }).slice(0, 200);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const path = decodeURIComponent(url.pathname);

    if (path === '/' || path === '/health') {
      return send(res, 200, { ok: true, generatedAt: report?.generatedAt, summary: report?.summary,
        providers: healthy().map(h => ({ name: h.name, status: h.status, score: h.score })) });
    }
    if (path === '/manifest.json') return send(res, 200, buildManifest(report));
    if (path === '/plugins/manifest.json') {
      try { return send(res, 200, JSON.parse(await readFile(join(ROOT, 'dist', 'plugin-manifest.json'), 'utf8'))); }
      catch { return send(res, 404, { error: 'plugin manifest not generated yet; run npm run check' }); }
    }
    if (path === '/admin/recheck') {
      if (!ADMIN_TOKEN || url.searchParams.get('token') !== ADMIN_TOKEN) return send(res, 403, { error: 'forbidden' });
      report = await runCheck();
      return send(res, 200, { ok: true, summary: report.summary, generatedAt: report.generatedAt });
    }

    let m = path.match(/^\/(stream|subtitles)\/([^/]+)\/(.+)\.json$/);
    if (m) {
      const [, name, type, id] = m;
      const key = name === 'stream' ? 'streams' : 'subtitles';
      return send(res, 200, { [key]: await mergeResource(name, type, id, key) });
    }

    m = path.match(/^\/catalog\/([^/]+)\/src(\d+)__(.+?)(?:\/(.+))?\.json$/);
    if (m) {
      const [, type, idx, catalogId, extra] = m;
      const source = healthy()[Number(idx)];
      if (!source) return send(res, 200, { metas: [] });
      const { base, query } = baseOf(source.manifestUrl);
      const upstream = `${base}/catalog/${type}/${encodeURIComponent(catalogId)}${extra ? '/' + extra : ''}.json${query}`;
      const r = await fetchJson(upstream, 15000).catch(() => null);
      return send(res, 200, r?.json?.metas ? r.json : { metas: [] });
    }

    m = path.match(/^\/meta\/([^/]+)\/(.+)\.json$/);
    if (m) {
      const [, type, id] = m;
      for (const h of healthy().filter(h => h.manifest.resources.includes('meta'))) {
        const { base, query } = baseOf(h.manifestUrl);
        const r = await fetchJson(`${base}/meta/${type}/${encodeURIComponent(id)}.json${query}`, 12000).catch(() => null);
        if (r?.json?.meta) return send(res, 200, r.json);
      }
      return send(res, 200, { meta: null });
    }

    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, 500, { error: String(e) });
  }
});

server.listen(PORT, () => {
  console.log(`Filtered Providers addon listening on http://localhost:${PORT}`);
  console.log(`Add this ONE link in Nuvio (Settings > Addons): http://localhost:${PORT}/manifest.json`);
  console.log(`Providers re-checked every ${CHECK_EVERY_HOURS}h; the link never changes.`);
});
