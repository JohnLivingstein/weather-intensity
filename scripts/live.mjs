// Live check: fetch real data for a location and print both scores with the
// full factor breakdown. Uses exactly the same modules as the app.
//   node scripts/live.mjs                 (fallback location)
//   node scripts/live.mjs 42.33 -83.05    (any US point)
//   node scripts/live.mjs --json          (dump the report as JSON)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadSnapshot, makeGetJSON, FALLBACK_LOCATION } from '../js/data.js';
import { buildReport } from '../js/report.js';
import { fmt } from '../js/scoring.js';

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const asJson = process.argv.includes('--json');
const lat = args[0] ? Number(args[0]) : FALLBACK_LOCATION.lat;
const lon = args[1] ? Number(args[1]) : FALLBACK_LOCATION.lon;

// Minimal file-backed Storage so the climatology cache persists between runs.
const cacheFile = path.join(os.tmpdir(), 'weather-intensity-cache.json');
const store = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : {};
const storage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = v; fs.writeFileSync(cacheFile, JSON.stringify(store)); },
};

// api.weather.gov asks scripts to identify themselves; browsers send their own User-Agent.
const getJSON = makeGetJSON({ headers: { 'User-Agent': 'WeatherIntensityPWA/1.0 (live check)' } });

const t0 = Date.now();
const snap = await loadSnapshot({ lat, lon, getJSON, storage });
const report = buildReport(snap, Date.now());

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

const { impact, anomaly, hourly, location } = report;
const line = (s = '') => console.log(s);
line(`Weather Intensity — live check (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
line(`Location: ${location.label} (${lat}, ${lon}); NWS office ${location.office ?? '—'}; station ${location.station?.id ?? '—'}; ${new Date(report.generatedAt).toLocaleString('en-US', { timeZone: location.timeZone })} ${location.timeZone}`);
line();
line(`IMPACT  ${fmt(impact.score, 1)}  ${impact.band.label}${impact.floorApplied ? `  (raised from ${fmt(impact.raw, 1)} by ${impact.floor.alert.event})` : ''}`);
line(`ANOMALY ${anomaly.score == null ? '—' : fmt(anomaly.score, 1)}  ${anomaly.band ? anomaly.band.anomalyLabel : anomaly.error || ''}${anomaly.climoPeriod ? `  (vs ${anomaly.climoPeriod}, ${anomaly.climoYears} yrs${anomaly.climoFromCache ? ', cached' : ''})` : ''}`);
line();
line('Impact breakdown');
line('  factor                    wt   value                                   s      points  source');
for (const f of impact.factors) {
  const val = f.missing ? 'MISSING' : f.display;
  line(`  ${f.label.padEnd(24)} ${String(f.weight).padStart(3)}  ${String(val).slice(0, 38).padEnd(38)} ${f.missing ? '   —  ' : fmt(f.s, 3).padStart(6)}  ${fmt(f.points, 2).padStart(6)}  ${f.missing ? f.reason : f.source || ''}`);
}
line(`  ${'TOTAL'.padEnd(24)} 100  ${''.padEnd(38)} ${''.padStart(6)}  ${fmt(impact.raw, 2).padStart(6)}`);
line();
line(`Anomaly breakdown (this hour, ${anomaly.localHour}:00 local, date ±7 days)`);
line('  factor                    now        normal (mean ± sd)        z       wt    points  source');
for (const r of anomaly.factors) {
  if (r.missing) { line(`  ${r.label.padEnd(24)}  MISSING`); continue; }
  line(`  ${r.label.padEnd(24)} ${fmt(r.value, 2).padStart(7)}   ${(fmt(r.mean, 2) + ' ± ' + fmt(r.std, 2)).padEnd(22)} ${fmt(r.z, 2).padStart(6)}  ${fmt(r.weightUsed, 3)}  ${fmt(r.points, 2).padStart(6)}  ${r.source || ''}`);
}
line(`  No climatology (excluded): ${anomaly.noClimatology.map((n) => n.label).join(', ')}`);
line();
line(`Next 7 days (Impact): ${hourly.length} hours scored; daily peaks:`);
const byDay = {};
for (const h of hourly) if (!byDay[h.day] || h.score > byDay[h.day].score) byDay[h.day] = h;
line('  ' + Object.entries(byDay).map(([d, h]) => {
  const rg = report.days?.find((x) => x.day === d)?.range;
  return `${d.slice(5)} ${fmt(h.score, 0)}${rg ? ` ±${fmt(rg.pm, 0)}` : ''} at ${h.hour}:00`;
}).join(' · '));
line();
line(`Past ${report.history.length} days (peak / low):`);
line('  ' + report.history.slice(-7).map((d) => `${d.day.slice(5)} ${fmt(d.peak.score, 0)} at ${d.peak.hour}:00 / ${fmt(d.low.score, 0)}`).join(' · ') + '  (last 7 shown)');
line();
line('Alerts: ' + (report.alerts.length ? report.alerts.map((a) => `${a.event}${a.activeNow ? ' (in effect)' : ' (later)'}`).join('; ') : 'none'));
line('Sources: ' + report.sources.map((s) => `${s.name} ${s.ok ? 'OK' : 'FAILED (' + s.error + ')'}`).join(' | '));
