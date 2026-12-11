// Prints the worked examples used in METHODOLOGY.md as Markdown tables,
// computed by the real scoring engine (so the doc cannot drift from the code).
//   node scripts/examples.mjs
import { computeImpact, computeAnomaly, fmt } from '../js/scoring.js';
import { SCENARIOS } from '../tests/scenarios.mjs';

const pick = ['mildSunny', 'blizzard', 'freezingRainCalm', 'historicBlizzard', 'heavySnow', 'severeHail'];
for (const key of pick) {
  const s = SCENARIOS[key];
  const r = computeImpact(s.conditions);
  console.log(`\n#### ${s.title}\n`);
  console.log('| Factor | Input | Onset → reference | s | Weight | Points |');
  console.log('|---|---|---|---:|---:|---:|');
  for (const f of r.factors) {
    if (f.points === 0 && !['thermal', 'precip'].includes(f.key)) continue;
    console.log(`| ${f.label} | ${f.display} | ${f.scaleNote} | ${fmt(f.s, 3)} | ${f.weight} | **${fmt(f.points, 1)}** |`);
  }
  const zero = r.factors.filter((f) => f.points === 0 && !['thermal', 'precip'].includes(f.key)).map((f) => f.label.toLowerCase());
  if (zero.length) console.log(`| *All other factors* | ${zero.join(', ')} | below onset | 0 | | 0 |`);
  console.log(`| **Impact Score** | | | | | **${fmt(r.score, 1)} — ${r.band.label}** |`);
}

// Anomaly example: a warm, humid, windy December afternoon in mid-Michigan.
// Real 1996–2025 normals for 43.63 N, 83.56 W, Dec 10 ±7 days, 11 am–1 pm (n = 1350 each).
const climo = {
  feelsLikeF: { mean: 24.292, std: 11.635, n: 1350 }, dewPointF: { mean: 24.019, std: 10.635, n: 1350 },
  windMph: { mean: 11.144, std: 4.925, n: 1350 }, gustMph: { mean: 20.692, std: 8.009, n: 1350 },
  // rain and snow totals also keep [share dry, percentiles 25…99.5, most on record] (scored by rarity)
  precip12hIn: { mean: 0.036, std: 0.101, n: 1350, q: [0.6185, 0, 0, 0.02, 0.099, 0.229, 0.353, 0.516, 0.679, 0.992] },
  snow12hIn: { mean: 0.127, std: 0.421, n: 1350, q: [0.6985, 0, 0, 0.056, 0.25, 0.636, 1.578, 2.371, 2.91, 3.805] },
  skyPct: { mean: 78.674, std: 32.184, n: 1350 }, pressureChange3hMb: { mean: -0.374, std: 1.96, n: 1350 },
};
const now = { feelsLikeF: 58, dewPointF: 52, windMph: 24, gustMph: 45, precip12hIn: 0.6, snow12hIn: 0, skyPct: 100, pressureChange3hMb: -5.5 };
const a = computeAnomaly(now, climo);
console.log('\n#### Anomaly example\n');
console.log(String.raw`| Factor | Now | Normal (mean ± sd) | z | Weight | Points = 33.3 × w × \|z\| |`);
console.log('|---|---:|---:|---:|---:|---:|');
for (const f of a.factors) {
  console.log(`| ${f.label} | ${fmt(f.value, f.unit === 'in' ? 2 : 1)} ${f.unit} | ${fmt(f.mean, f.unit === 'in' ? 2 : 1)} ± ${fmt(f.std, f.unit === 'in' ? 2 : 1)} | ${fmt(f.z, 2)} | ${fmt(f.weight, 2)} | **${fmt(f.points, 1)}** |`);
}
console.log(`| **Anomaly Score** | | | | | **${fmt(a.score, 1)} — ${a.band.anomalyLabel}** |`);
