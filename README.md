# Nuvio Provider Filter

One link for Nuvio. Behind it, this tool tests every provider in
`sources.json` and only serves the ones that work. When a provider dies or
comes back, the list behind the same link updates — you never paste a new
link into Nuvio.

## What it does

- Fetches each addon's `manifest.json` and validates it.
- Tests real resources with sample titles (a movie and a series episode):
  `stream`, `subtitles`, `catalog`, and `meta`.
- Marks each source `pass`, `warn`, `fail`, or `needs_configuration`.
- Serves a single aggregator addon at `/manifest.json` that merges streams
  and subtitles from the healthy providers, proxies catalogues, and answers
  metadata requests from the first healthy metadata provider.
- Re-checks automatically every 6 hours (`CHECK_INTERVAL_HOURS`) and keeps
  serving the last good list if a check run fails.
- Merge Nuvio plugin repositories listed under `pluginRepositories` in
  `sources.json` into `dist/plugin-manifest.json`: dead repositories and
  missing provider files are filtered out, duplicates are removed by
  provider name, and provider filenames are rewritten to absolute URLs.
  Plugin code is never executed by this tool — it runs on your device in
  Nuvio, so only add repositories from sources you trust. If your Nuvio
  build does not accept absolute provider filenames in a merged manifest,
  add the surviving repositories individually instead; the report lists
  exactly which ones passed.

## Run it

Requires Node.js 18+.

```sh
npm run check   # test all providers once, write dist/report.json
npm start       # serve the one-link aggregator on PORT (default 8080)
```

Then add this ONE link in Nuvio under **Settings → Addons**:

```
http://localhost:8080/manifest.json
```

(Use your hosted address instead of localhost once deployed.)

## Host it so the link is permanent

The server is a single dependency-free Node file, so it runs anywhere Node
runs: a small VPS, Fly.io, Render, Railway, a home server, etc.

```sh
PORT=8080 ADMIN_TOKEN=choose-a-secret npm start
```

- Your permanent Nuvio link: `https://your-host.example/manifest.json`
- Force a re-check: `https://your-host.example/admin/recheck?token=choose-a-secret`
- Health/report: `https://your-host.example/health`

GitHub Pages alone is not enough for the aggregator, because merging streams
needs the server. GitHub can host the code and the static reports.

## Add or configure providers

Edit `sources.json`:

- Add any addon by pasting its `manifest.json` URL into `sources`.
- Some addons (AIOStreams, AIOMetadata, SubSource, SubDL, SubMaker) must be
  configured first. Open their `configureUrl`, pick your settings, generate
  your personal manifest link, and replace `manifestUrl` with it. That is
  also where you would add a debrid service — keep API keys in the generated
  URL on your own server, never in chat or in a public repo.
- Add plugin repositories under `pluginRepositories` as
  `{ "name": "...", "manifestUrl": "https://.../manifest.json" }`.

`pluginLanguages` in `sources.json` filters the merged plugin manifest by
provider language (currently `["en", "fr"]`): a provider must offer English
or French to be included, and untagged providers are excluded.

After editing, run `npm run check` or wait for the next automatic re-check.

## Files

- `sources.json` — seed provider list (edit this)
- `src/check.mjs` — one-off checker CLI
- `src/server.mjs` — one-link aggregator server with auto re-checks
- `src/lib.mjs` — testing and manifest-building logic
- `dist/report.json` — latest full test report
- `dist/filtered-sources.json` — only the providers that passed/warned
- `dist/manifest.json` — generated aggregator manifest snapshot
- `data/health.json` — server state (last good check)

## Notes

- A provider can pass here and still fail on your device (region, network,
  debrid account, or app version), and vice versa. The report shows exactly
  which test failed so you can judge.
- Stream results are capped at 200 and deduplicated by URL/info-hash.
- Only install addons and plugin repositories you trust, and only use them
  for content you have the right to access.
