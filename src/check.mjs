import { runCheck } from './lib.mjs';

const report = await runCheck();
console.log(`Checked ${report.summary.total} sources at ${report.generatedAt}`);
for (const s of report.sources) {
  const icon = { pass: 'PASS', warn: 'WARN', fail: 'FAIL', needs_configuration: 'CONFIG' }[s.status] || s.status;
  console.log(`${icon.padEnd(6)} ${s.name} — ${s.reason}`);
}
console.log('\nWrote data/health.json, dist/report.json, dist/filtered-sources.json, dist/manifest.json');
