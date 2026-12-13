import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const UA = 'NuvioProviderFilter/1.0 (+health-check)';

export async function loadSources() {
  return JSON.parse(await readFile(join(ROOT, 'sources.json'), 'utf8'));
}

export async function fetchJson(url, timeoutMs = 12000) {
  const started = Date.now();
  const res = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'follow',
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* handled by caller */ }
  return { status: res.status, ok: res.ok, json, text: text.slice(0, 500), ms: Date.now() - started, finalUrl: res.url };
}

export function baseOf(manifestUrl) {
  const u = new URL(manifestUrl);
  u.pathname = u.pathname.replace(/\/manifest\.json$/, '');
  const query = u.search;
  u.search = '';
  return { base: u.toString().replace(/\/$/, ''), query };
}

function resourceNames(manifest) {
  return (manifest.resources || []).map(r => typeof r === 'string' ? r : r.name).filter(Boolean);
}
function resourceTypes(manifest, name) {
  const r = (manifest.resources || []).find(r => (typeof r === 'string' ? r : r.name) === name);
  if (!r) return [];
  return (typeof r === 'object' && r.types) || manifest.types || [];
}
function idOk(manifest, id) {
  const prefixes = manifest.idPrefixes;
  if (!prefixes || !prefixes.length) return true;
  return prefixes.some(p => id.startsWith(p));
}

async function testResource(source, manifest, name, testIds) {
  const { base, query } = baseOf(source.manifestUrl);
  const types = resourceTypes(manifest, name);
  const attempts = [];
  const tryUrl = async (label, url, validate) => {
    try {
      const r = await fetchJson(url, 15000);
      const valid = r.ok && r.json && validate(r.json);
      attempts.push({ label, url, status: r.status, ms: r.ms, valid: !!valid,
        count: valid && Array.isArray(r.json[Object.keys(r.json).find(k => Array.isArray(r.json[k]))])
          ? r.json[Object.keys(r.json).find(k => Array.isArray(r.json[k]))].length : undefined });
      return !!valid;
    } catch (e) {
      attempts.push({ label, url, error: String(e.name || e), valid: false });
      return false;
    }
  };

  if (name === 'stream' || name === 'subtitles') {
    const key = name === 'stream' ? 'streams' : 'subtitles';
    let any = false, tested = false;
    for (const type of ['movie', 'series']) {
      if (!types.includes(type)) continue;
      const id = testIds[type];
      if (!idOk(manifest, id)) continue;
      tested = true;
      if (await tryUrl(`${name}/${type}`, `${base}/${name}/${type}/${encodeURIComponent(id)}.json${query}`,
        j => Array.isArray(j[key]) && j[key].length > 0)) any = true;
    }
    return { tested, passed: any, attempts };
  }
  if (name === 'catalog') {
    const cat = (manifest.catalogs || [])[0];
    if (!cat) return { tested: false, passed: false, attempts };
    const passed = await tryUrl('catalog', `${base}/catalog/${cat.type}/${encodeURIComponent(cat.id)}.json${query}`,
      j => Array.isArray(j.metas) && j.metas.length > 0);
    return { tested: true, passed, attempts };
  }
  if (name === 'meta') {
    const type = types.includes('movie') ? 'movie' : types[0];
    if (!type || !idOk(manifest, testIds.movie)) return { tested: false, passed: false, attempts };
    const passed = await tryUrl('meta', `${base}/meta/${type}/${encodeURIComponent(testIds.movie)}.json${query}`,
      j => !!(j.meta && j.meta.id));
    return { tested: true, passed, attempts };
  }
  return { tested: false, passed: false, attempts };
}

export async function checkSource(source, testIds) {
  const result = { name: source.name, category: source.category, manifestUrl: source.manifestUrl,
    configureUrl: source.configureUrl || null, checkedAt: new Date().toISOString(), tests: {} };
  let manifest;
  try {
    const r = await fetchJson(source.manifestUrl, 12000);
    result.manifestMs = r.ms;
    if (!r.ok || !r.json) {
      result.status = 'fail'; result.reason = `Manifest returned HTTP ${r.status} or invalid JSON`;
      return result;
    }
    manifest = r.json;
  } catch (e) {
    result.status = 'fail'; result.reason = `Manifest unreachable: ${e.name || e}`;
    return result;
  }

  const resources = resourceNames(manifest);
  if (!manifest.id || !manifest.name || !resources.length) {
    result.status = 'needs_configuration';
    result.reason = 'That URL is a configure/web page, not a ready addon manifest. Configure it and paste the generated manifest.json URL into sources.json.';
    return result;
  }
  result.manifest = { id: manifest.id, name: manifest.name, version: manifest.version || null,
    types: manifest.types || [], resources, idPrefixes: manifest.idPrefixes || null,
    catalogs: manifest.catalogs || [],
    configurationRequired: !!(manifest.behaviorHints && manifest.behaviorHints.configurationRequired) };

  let tested = 0, passed = 0;
  for (const name of ['stream', 'subtitles', 'catalog', 'meta']) {
    if (!resources.includes(name)) continue;
    const t = await testResource(source, manifest, name, testIds);
    result.tests[name] = t;
    if (t.tested) { tested++; if (t.passed) passed++; }
  }
  result.score = tested ? Math.round((passed / tested) * 100) : null;
  if (tested && passed === tested) { result.status = 'pass'; result.reason = 'All tested resources responded with valid data'; }
  else if (passed > 0) { result.status = 'warn'; result.reason = `${passed}/${tested} tested resources passed`; }
  else if (!tested) { result.status = 'warn'; result.reason = 'Manifest valid, but no resource could be tested with the sample IDs (check idPrefixes)'; }
  else if (result.manifest.configurationRequired) { result.status = 'needs_configuration'; result.reason = 'This addon must be configured first. Open its configure page, generate your manifest.json URL, and paste that URL into sources.json.'; }
  else { result.status = 'fail'; result.reason = 'Manifest valid, but tested resources returned no valid data (or empty results)'; }
  return result;
}

export async function checkPluginRepo(repo) {
  // Plugin repositories are validated structurally and each provider file is
  // checked for existence (HEAD request). Provider JS is never executed by
  // this tool: it runs on the user's device in Nuvio, so only add
  // repositories from sources you trust.
  const result = { name: repo.name || repo.manifestUrl, manifestUrl: repo.manifestUrl,
    checkedAt: new Date().toISOString(), kind: 'plugin-repository' };
  try {
    const r = await fetchJson(repo.manifestUrl, 12000);
    if (!r.ok || !r.json) { result.status = 'fail'; result.reason = `HTTP ${r.status} or invalid JSON`; return result; }
    const providers = r.json.scrapers || r.json.providers || r.json.plugins || [];
    result.repoName = r.json.name || null;
    result.version = r.json.version || null;
    result.providerCount = Array.isArray(providers) ? providers.length : 0;
    // Verify each provider file exists, 10 at a time.
    const checked = [];
    for (let i = 0; i < providers.length; i += 10) {
      await Promise.all(providers.slice(i, i + 10).map(async p => {
        const fileUrl = p.filename ? new URL(p.filename, repo.manifestUrl).toString() : null;
        let fileOk = false;
        if (fileUrl) {
          try {
            const head = await fetch(fileUrl, { method: 'HEAD', headers: { 'user-agent': UA },
              signal: AbortSignal.timeout(10000) });
            fileOk = head.ok;
          } catch { fileOk = false; }
        }
        checked.push({ id: p.id || null, name: p.name || p.id || null, fileUrl, fileOk });
      }));
    }
    result.providers = checked;
    result.filesOk = checked.filter(c => c.fileOk).length;
    result.status = result.providerCount && result.filesOk === result.providerCount ? 'pass'
      : result.filesOk > 0 ? 'warn' : 'fail';
    result.reason = `${result.filesOk}/${result.providerCount} provider files reachable (structure + file check only; code not executed)`;
    result.manifest = r.json;
  } catch (e) {
    result.status = 'fail'; result.reason = `Unreachable: ${e.name || e}`;
  }
  return result;
}

export async function runCheck() {
  const cfg = await loadSources();
  const testIds = cfg.testIds || { movie: 'tt15398776', series: 'tt0944947:1:1' };
  const results = [];
  for (const s of cfg.sources || []) results.push(await checkSource(s, testIds));
  const pluginRepos = [];
  for (const repo of cfg.pluginRepositories || []) pluginRepos.push(await checkPluginRepo(repo));

  const healthy = results.filter(r => r.status === 'pass' || r.status === 'warn');
  const report = { generatedAt: new Date().toISOString(),
    summary: { total: results.length, pass: results.filter(r => r.status === 'pass').length,
      warn: results.filter(r => r.status === 'warn').length,
      fail: results.filter(r => r.status === 'fail').length,
      needsConfiguration: results.filter(r => r.status === 'needs_configuration').length },
    sources: results, pluginRepositories: pluginRepos };

  await mkdir(join(ROOT, 'data'), { recursive: true });
  await mkdir(join(ROOT, 'dist'), { recursive: true });
  await writeFile(join(ROOT, 'data', 'health.json'), JSON.stringify(report, null, 2));
  await writeFile(join(ROOT, 'dist', 'report.json'), JSON.stringify(report, null, 2));
  await writeFile(join(ROOT, 'dist', 'filtered-sources.json'),
    JSON.stringify({ generatedAt: report.generatedAt, sources: healthy.map(h => ({
      name: h.name, category: h.category, manifestUrl: h.manifestUrl, status: h.status, score: h.score })) }, null, 2));
  await writeFile(join(ROOT, 'dist', 'manifest.json'), JSON.stringify(buildManifest(report), null, 2));
  // Filtered plugin repository: merge providers from repos that loaded.
  const mergedProviders = [];
  const seen = new Set();
  const usedIds = new Set();
  for (const repo of pluginRepos) {
    if (repo.status === 'fail' || !repo.manifest) continue;
    for (const p of (repo.manifest.scrapers || repo.manifest.providers || repo.manifest.plugins || [])) {
      const key = String(p.name || p.id || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const checked = (repo.providers || []).find(c => c.id === p.id && c.name === p.name);
      if (checked && !checked.fileOk) continue;
      const allowed = cfg.pluginLanguages;
      if (allowed?.length) {
        const langs = (p.contentLanguage || []).map(l => String(l).toLowerCase());
        if (!langs.some(l => allowed.includes(l))) continue;
      }
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      const entry = p.filename ? { ...p, filename: new URL(p.filename, repo.manifestUrl).toString() } : { ...p };
      if (entry.id && usedIds.has(entry.id)) entry.id = `${entry.id}-${mergedProviders.length + 1}`;
      if (entry.id) usedIds.add(entry.id);
      mergedProviders.push(entry);
    }
  }
  if (pluginRepos.length) {
    const pluginManifest = { name: 'Christ Filtered Providers (EN/FR)', version: '1.0.0', scrapers: mergedProviders };
    await writeFile(join(ROOT, 'manifest.json'), JSON.stringify(pluginManifest, null, 2));
    await writeFile(join(ROOT, 'dist', 'plugin-manifest.json'),
      JSON.stringify(pluginManifest, null, 2));
  }
  return report;
}

export function buildManifest(report) {
  const healthy = (report?.sources || []).filter(r => (r.status === 'pass' || r.status === 'warn') && r.manifest);
  const types = [...new Set(healthy.flatMap(h => h.manifest.types || []))].filter(t => ['movie', 'series', 'anime', 'tv', 'channel'].includes(t));
  const idPrefixes = [...new Set(healthy.flatMap(h => h.manifest.idPrefixes || []))];
  const catalogs = [];
  healthy.forEach((h, i) => {
    for (const c of h.manifest.catalogs || []) {
      catalogs.push({ type: c.type, id: `src${i}__${c.id}`, name: `${h.manifest.name}: ${c.name || c.id}`,
        extra: c.extra || [] });
    }
  });
  const has = name => healthy.some(h => h.manifest.resources.includes(name));
  const resources = [];
  for (const name of ['stream', 'subtitles', 'catalog', 'meta']) if (has(name)) resources.push(name);
  const stamp = (report?.generatedAt || new Date().toISOString()).slice(0, 10).replaceAll('-', '.');
  return {
    id: 'christ.nuvio.filtered.providers',
    version: `1.0.${stamp}`,
    name: 'Filtered Providers (auto-tested)',
    description: `One-link aggregator. Only providers that passed health checks are included. Last checked ${report?.generatedAt || 'unknown'}.`,
    types: types.length ? types : ['movie', 'series'],
    resources,
    idPrefixes: idPrefixes.length ? idPrefixes : ['tt'],
    catalogs,
    behaviorHints: { configurable: false },
  };
}

export async function loadHealth() {
  try { return JSON.parse(await readFile(join(ROOT, 'data', 'health.json'), 'utf8')); }
  catch { return null; }
}
