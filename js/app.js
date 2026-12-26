// Weather Intensity — app controller: location, refresh, offline, rendering.
import { loadSnapshot, loadArchiveDay, makeGetJSON, FALLBACK_LOCATION, localParts } from './data.js';
import { buildReport, scoreDays, MINE_FIELDS, cleanMine, describeMine } from './report.js';
import { BANDS, bandRange, bandFor, dayBandFor, DAY_AVERAGE_SCALE, fmt, IMPACT_FACTORS, COMBINATIONS, alertExclusion, alertFloor } from './scoring.js';
import { explainImpactFactor, explainAnomalyFactor, explainDayAverage, sumLine, shownScore, fixed, MINUS } from './explain.js';
import { renderChart, renderRangeChart } from './chart.js';
import { APP_VERSION, RELEASED } from './version.js';
import { carSummary, carSentence, worthAnnouncing } from './car.js';

const LS_REPORT = 'wi-last-report-v1';
const LS_VERSION = 'wi-app-version';    // last version this phone ran, to announce updates
const STALE_AFTER_MS = 5 * 60e3;   // refresh again when reopened after this long
const HOUR = 3600e3;
const $ = (id) => document.getElementById(id);

const state = { report: null, loading: false, lastRefresh: 0, live: false };

/* ------------------------------------------------------------------ */
/* DOM helper (all API text goes in via textContent)                   */
/* ------------------------------------------------------------------ */
function h(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'style') n.style.cssText = v;
    else n.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    n.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return n;
}

const withUnit = (x, u) => `${String(x).replace(/^-/, MINUS)}${u === '°F' || u === '%' ? '' : ' '}${u}`;
const shown = (x) => Math.floor(x + 1e-9); // whole number that never crosses into the next band
/** Lower-case the first letter for use mid-sentence, but leave acronyms like "AQI" and "UV" alone. */
const lowerFirst = (str) => (/^[A-Z]{2}/.test(str) ? str : str.charAt(0).toLowerCase() + str.slice(1));

function timeFmt(t, tz, opts = { hour: 'numeric', minute: '2-digit' }) {
  try { return new Intl.DateTimeFormat([], { ...opts, timeZone: tz || undefined }).format(new Date(t)); } catch { return new Date(t).toLocaleTimeString(); }
}
function agoText(t) {
  const min = Math.round((Date.now() - t) / 60e3);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr} h ${min % 60} min ago`;
  return `${Math.floor(hr / 24)} days ago`;
}

/* ------------------------------------------------------------------ */
/* Location                                                            */
/* ------------------------------------------------------------------ */
function getPosition() {
  return new Promise((resolve) => {
    const fallback = (reason) => resolve({ ...FALLBACK_LOCATION, source: 'fallback', reason });
    if (!('geolocation' in navigator)) return fallback('this browser has no location access');
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy, source: 'gps' }),
      (err) => fallback(err.code === 1 ? 'location permission is off' : err.code === 3 ? 'location timed out' : 'location unavailable'),
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 2 * 60e3 },
    );
  });
}

/* ------------------------------------------------------------------ */
/* Refresh                                                             */
/* ------------------------------------------------------------------ */
async function refresh() {
  if (state.loading) return;
  state.loading = true;
  document.body.classList.add('loading');
  setStatus('Finding your location…');
  try {
    const pos = await getPosition();
    setStatus('Fetching weather…');
    let done = 0;
    const pastDays = pastDaysNeeded(pos.lat, pos.lon);
    if (pastDays > 3) setStatus('Fetching weather and filling in past days…');
    const snap = await loadSnapshot({
      lat: pos.lat, lon: pos.lon, getJSON: makeGetJSON(), storage: safeStorage(), bigCache, pastDays,
      onProgress: (step) => {
        if (step === 'climo-year') setStatus(`Building 30-year normals… ${++done}/30`);
      },
    });
    const usable = snap.grid || snap.obs || snap.om;
    if (!usable) throw new Error(Object.values(snap.errors)[0] || 'no weather source answered');
    snap.mine = readMine(pos.lat, pos.lon); // what you entered for your place counts in rebuilt days
    const report = buildReport(snap, Date.now());
    report.location.source = pos.source;
    report.location.accuracy = pos.accuracy ?? null;
    report.location.reason = pos.reason ?? null;
    state.report = report;
    state.live = true;
    state.lastRefresh = Date.now();
    if (pastDays > 3) markBackfill(pos.lat, pos.lon);
    if (pastDays >= redoDays(pos.lat, pos.lon)) localStorage.removeItem(redoKey(pos.lat, pos.lon));
    // History is saved separately (see mergeHistory), so the saved copy of the report leaves it out.
    try { localStorage.setItem(LS_REPORT, JSON.stringify({ ...report, history: [] })); } catch { /* full */ }
    render(report, { live: true });
  } catch (e) {
    const cached = state.report || loadCached();
    if (cached) {
      render(cached, { live: false, error: e.message });
    } else {
      setStatus(`Couldn't load weather: ${e.message}`);
      showBanner(navigator.onLine === false ? 'You are offline and there is no saved result yet.' : `Couldn't load weather: ${e.message}`);
    }
  } finally {
    state.loading = false;
    document.body.classList.remove('loading');
  }
}

/**
 * A small async key–value store in IndexedDB, for data too big for
 * localStorage (the ~1.3 MB of ensemble forecasts). Falls back to nothing.
 */
const bigCache = (() => {
  if (typeof indexedDB === 'undefined') return null;
  let dbp = null;
  const open = () => (dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('weather-intensity', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const tx = db.transaction('kv', mode);
      const req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => res(req.result);
      tx.onerror = () => rej(tx.error);
    });
  };
  return {
    get: (k) => run('readonly', (st) => st.get(k)).catch(() => null),
    set: (k, v) => run('readwrite', (st) => st.put(v, k)).catch(() => {}),
  };
})();

function safeStorage() {
  try { localStorage.setItem('wi-test', '1'); localStorage.removeItem('wi-test'); return localStorage; } catch { return null; }
}
function loadCached() {
  let r;
  try { r = JSON.parse(localStorage.getItem(LS_REPORT) || 'null'); } catch { return null; }
  // A saved report keeps whole band objects; take their names from today's BANDS,
  // so a renamed band (v32) doesn't show its old name while offline.
  for (const k of ['impact', 'anomaly']) if (r?.[k]?.score != null) r[k].band = bandFor(r[k].score);
  return r;
}

function setStatus(text) { $('status').textContent = text; }
function showBanner(text) {
  const b = $('banner');
  if (!text) { b.hidden = true; return; }
  b.textContent = text;
  b.hidden = false;
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */
function render(r, { live, error } = {}) {
  const tz = r.location.timeZone;
  const loc = r.location;
  $('place').textContent = loc.source === 'fallback' ? `${loc.label} (fallback)` : loc.label;
  const when = timeFmt(r.generatedAt, tz);
  setStatus(`${live ? `Updated ${when}` : `Saved result from ${when} · ${agoText(r.generatedAt)}`} · v${APP_VERSION}`);
  document.body.classList.toggle('stale', !live);

  const banners = [];
  if (updateNote()) banners.push(updateNote());
  if (!live) banners.push(`Offline — showing the last result, from ${timeFmt(r.generatedAt, tz, { weekday: 'short', hour: 'numeric', minute: '2-digit' })} (${agoText(r.generatedAt)}).${error ? ` (${error})` : ''}`);
  if (live && loc.source === 'fallback') banners.push(`Using the fallback location because ${loc.reason}. Turn on location for this site to score where you are.`);
  showBanner(banners.join(' '));

  renderImpact(r);
  renderAnomaly(r);
  renderAlerts(r);
  renderRoads(r);
  renderOutlook(r);
  renderHistory(r);
  renderData(r);
  if (carOpen) renderCar(r, { live });
}

/** Round a scale length up to a tidy number. */
function niceSpan(x) {
  const step = x <= 200 ? 10 : x <= 500 ? 50 : x <= 2000 ? 100 : 1000;
  return Math.ceil(x / step) * step;
}

/**
 * Open-ended linear bar: a straight 0→N scale with no end point. The visible
 * stretch always runs past the score (and past 100) and fades out with
 * "no limit →", so the bar reads as one that keeps growing, not a gauge with
 * a maximum. Bar length is exactly proportional to the score.
 */
function meter(host, score, bandKey) {
  host.textContent = '';
  host.className = `${host.className.replace(/\bband-\S+/g, '').trim()} band-${bandKey}`;
  const s = Math.max(0, score);
  const span = niceSpan(Math.max(100, s) * 1.3);  // score and 100 both land in the first ~77%
  const pct = (v) => (v / span) * 100;
  const LABEL_LIMIT = 79;                          // keep tick labels clear of "no limit →"
  host.setAttribute('data-span', String(span));
  host.append(h('span', { class: 'track' }, h('span', { class: 'fill', style: `width:${Math.max(0.8, pct(s))}%` })));

  // Ticks: band edges, then evenly spaced past 100 (as far as the solid part reaches).
  const ticks = span <= 500 ? [20, 40, 70, 100] : [100]; // band edges only while they're far enough apart to see
  const step = span <= 200 ? 50 : span <= 500 ? 100 : span <= 2000 ? 500 : 1000;
  for (let v = Math.ceil(101 / step) * step; pct(v) <= LABEL_LIMIT; v += step) ticks.push(v);
  for (const v of ticks) host.append(h('span', { class: 'tick', style: `left:calc(${pct(v)}% - 1px)` }));

  let last = -Infinity;
  for (const v of [0, ...ticks]) {
    const p = pct(v);
    if (p > LABEL_LIMIT || p - last < 8) continue;
    host.append(h('span', { class: v === 0 ? 'tick-label start' : 'tick-label', style: `left:${p}%` }, String(v)));
    last = p;
  }
  host.append(h('span', { class: 'tick-label end more', style: 'left:100%' }, 'no limit →'));
}

function setBand(elId, band, label) {
  const e = $(elId);
  e.className = `band-label band-${band.key}`;
  e.querySelector('.txt').textContent = label;
}

function renderImpact(r) {
  const imp = r.impact;
  const iv = $('impact-value');
  iv.textContent = String(shown(imp.score));
  iv.dataset.digits = String(Math.min(5, iv.textContent.length));
  setBand('impact-label', imp.band, imp.band.label);
  meter($('impact-meter'), imp.score, imp.band.key);
  const fn = $('impact-floor');
  if (imp.floorApplied) {
    fn.hidden = false;
    fn.textContent = `${imp.floor.alert.event}: minimum ${imp.floor.floor} + ¼ of the weather's ${fmt(imp.raw, 1)}`;
  } else {
    fn.hidden = true;
  }

  const d = $('impact-detail');
  d.textContent = '';
  appendBreakdown(d, {
    factors: imp.factors, raw: imp.raw, score: imp.score,
    floor: imp.floor ? { floor: imp.floor.floor, event: imp.floor.alert.event, lifted: imp.floor.lifted } : null,
    scope: 'now',
  });
}

/**
 * The worked calculation: the total in a few lines, then every factor with
 * "Show the math" (single factors, storm reports nearby, worse-together
 * bonuses), then the 0-point and missing ones folded away. Used for the score
 * now, forecast days and past days. `floor` is { floor, event, lifted } or null.
 */
function appendBreakdown(container, { factors, raw, score = null, floor, heading = 'How the score is worked out', scope = 'now' }) {
  container.dataset.mathScope = scope;
  const singles = factors.filter((f) => !f.combo && !f.extra);
  const reported = factors.find((f) => f.key === 'stormReports');
  const roadsF = factors.find((f) => f.key === 'roads');
  const bonuses = factors.filter((f) => f.combo && !f.missing && f.points > 0).sort((a, b) => b.points - a.points);
  const scored = singles.filter((f) => !f.missing && f.points > 0).sort((a, b) => b.points - a.points);
  const zero = singles.filter((f) => !f.missing && f.points === 0);
  const missing = singles.filter((f) => f.missing);
  const adding = [...scored, ...(reported?.points > 0 ? [reported] : []), ...(roadsF?.points > 0 ? [roadsF] : []), ...bonuses];
  const maxPts = Math.max(1, ...adding.map((f) => f.points));
  const lifted = floor ? floor.lifted ?? floor.floor : 0; // days saved before version 20 kept only the minimum
  const total = score ?? Math.max(raw, lifted);
  const band = bandFor(total);
  const bi = BANDS.findIndex((b) => b.key === band.key);
  const extras = [
    reported?.points > 0 ? 'storm reports nearby' : null,
    roadsF?.points > 0 ? 'slick roads nearby' : null,
    bonuses.length ? `${bonuses.length} worse-together bonus${bonuses.length > 1 ? 'es' : ''}` : null,
  ].filter(Boolean);

  const eq = h('dl', { class: 'calc' },
    h('dt', {}, 'Add up the factors'),
    h('dd', {}, h('span', { class: 'eqn' }, sumLine(adding.map((f) => f.points), raw)),
      h('span', { class: 'calc-sub' }, scored.length || extras.length
        ? `${scored.length} of ${singles.length} factors add points${extras.length ? `, plus ${extras.join(' and ')}` : ''}; the rest add 0.`
        : 'No factor is past the point where it starts to count.')),
    h('dt', {}, 'Alert minimum'),
    h('dd', {}, floor
      ? [h('span', { class: 'eqn' }, floor.lifted != null ? `${floor.floor} + ${fixed(raw, 2)} ÷ 4 = ${fixed(floor.lifted, 2)}` : `at least ${floor.floor}`),
        h('span', { class: 'calc-sub' }, `${floor.event}: minimum ${floor.floor}${floor.lifted != null ? ', plus a quarter of the weather on top' : ''}. `
          + (/–level /.test(floor.event) ? 'The weather meets that alert\'s criteria, so it counts as that alert whether or not one was issued. ' : '')
          + (total > raw + 1e-9 ? `That beats the weather alone (${fixed(raw, 2)}), so it is the score.` : `The weather alone (${fixed(raw, 2)}) is higher, so the weather is the score.`))]
      : 'No alert in effect and no weather at an alert level, so the weather total is the score.'),
    h('dt', {}, 'Shown as'),
    h('dd', {}, h('span', { class: 'eqn' }, `${shownScore(total)}`), h('span', { class: 'calc-sub inl' }, ', rounded down so it never crosses into the next band')),
    h('dt', {}, 'Band'),
    h('dd', {}, `${band.label} (${bandRange(bi)})`),
  );
  container.append(h('div', { class: 'calc-head' }, h('h3', {}, heading), expandAllButton()), eq);
  container.append(h('p', { class: 'note formula' }, `Each factor: s = (now − starts counting) ÷ (severe − starts counting), never below 0, with no top limit. Points = weight × s. The ${singles.length} weights add up to 100. A worse-together bonus = its weight × the two factors' s multiplied.`));

  container.append(h('h3', {}, `Adding points (${scored.length})`));
  const ul = h('ul', { class: 'rows' });
  for (const f of scored) ul.append(impactRow(f, maxPts, scope));
  if (!scored.length) ul.append(h('li', { class: 'row empty' }, 'Nothing right now.'));
  container.append(ul);

  // What actually happened nearby (NWS storm reports), when they were looked up.
  if (reported) {
    container.append(h('h3', { class: 'combo-head' }, 'What actually happened nearby'));
    if (reported.points > 0) container.append(h('ul', { class: 'rows' }, impactRow(reported, maxPts, scope)));
    else container.append(h('div', { class: 'zero-list' }, 'No storm reports within 15 miles (tornadoes, hail, wind, flooding). Rain and snow totals do not add points: the accumulation factors measure them.'));
  }
  // Slick roads nearby (score now only), when road data was looked up.
  if (roadsF) {
    if (!reported) container.append(h('h3', { class: 'combo-head' }, 'What actually happened nearby'));
    container.append(h('ul', { class: 'rows' }, impactRow(roadsF, maxPts, scope)));
  }
  // Combination bonuses: extra points when two hazards happen together.
  container.append(h('h3', { class: 'combo-head' }, 'Worse together'));
  if (bonuses.length) container.append(h('ul', { class: 'rows' }, bonuses.map((f) => impactRow(f, maxPts, scope))));
  else container.append(h('div', { class: 'zero-list' }, 'No combination bonus right now. Bonuses need two hazards at once: gusts + snow, gusts + ice, gusts + thunder, or heavy rain + thunder.'));

  if (zero.length) {
    const zl = h('ul', { class: 'rows' });
    for (const f of zero) zl.append(impactRow(f, maxPts, scope));
    container.append(group(`${scope}:zero`, `${zero.length} factors adding 0 points`, zero.map((f) => f.label).join(', '), zl));
  }
  if (missing.length) {
    const ml = h('ul', { class: 'rows' });
    for (const f of missing) ml.append(impactRow(f, maxPts, scope));
    container.append(group(`${scope}:missing`, `${missing.length} missing`, 'Counted as 0 until data returns', ml));
  }
  container.append(h('p', { class: 'note' }, 'Numbers are rounded for display. The app works with full precision, so a last digit can differ by 1.'));
  syncExpandAll(container);
}

/** One row: name, value and points, with the worked math inside. */
function impactRow(f, maxPts, scope = 'now') {
  const x = explainImpactFactor(f);
  const of = f.combo ? ` of ${f.weight} if both severe` : f.extra ? ` (${fmt(f.s, 2)} units)` : ` of ${f.weight} at severe`;
  const head = [
    h('span', { class: 'row-top' }, h('span', { class: 'row-name' }, f.label),
      f.missing
        ? h('span', { class: 'row-pts' }, 'missing')
        : h('span', { class: 'row-pts' }, `${f.combo || f.extra ? '+' : ''}${fixed(f.points, 2)}`, h('small', {}, of))),
    h('span', { class: 'row-val' }, f.missing ? 'No data' : f.display),
    f.points > 0 ? h('span', { class: 'row-bar' }, h('span', { style: `width:${(f.points / maxPts) * 100}%` })) : null,
    h('span', { class: 'open-hint' }),
  ];
  const body = [];
  if (x.scale) body.push(sScale(x.scale));
  if (x.steps.length) body.push(stepsList(x.steps));
  body.push(h('p', { class: 'verdict' }, x.verdict));
  if (f.missing && f.reason) body.push(h('p', { class: 'row-src' }, f.reason));
  if (f.source) body.push(h('p', { class: 'row-src' }, `Source: ${f.source}`));
  return h('li', { class: `row${f.combo ? ' combo' : ''}${f.missing ? ' missing' : ''}${f.points > 0 ? '' : ' quiet'}` }, mathDetails(`${scope}:${f.key}`, head, body));
}

function renderAnomaly(r) {
  const an = r.anomaly;
  const d = $('anomaly-detail');
  d.textContent = '';
  d.dataset.mathScope = 'anomaly';
  if (an.score == null) {
    $('anomaly-value').textContent = '–';
    setBand('anomaly-label', { key: 'none' }, 'Unavailable');
    $('anomaly-sub').textContent = an.error ? `No 30-year normals: ${an.error}` : 'No 30-year normals';
    $('anomaly-meter').textContent = '';
    d.append(h('p', { class: 'note' }, an.error || 'Climatology could not be loaded.'));
    return;
  }
  $('anomaly-value').textContent = String(shown(an.score));
  setBand('anomaly-label', an.band, an.band.anomalyLabel);
  $('anomaly-sub').textContent = `vs ${an.climoPeriod} at ${an.localHour}:00`;
  meter($('anomaly-meter'), an.score, an.band.key);

  const rows = [...an.factors].filter((x) => !x.missing).sort((a, b) => (b.points || 0) - (a.points || 0));
  const gone = an.factors.filter((x) => x.missing);
  const maxPts = Math.max(1, ...rows.map((x) => x.points || 0));
  const bi = BANDS.findIndex((b) => b.key === an.band.key);
  const coverage = an.weightCoverage ?? 1;

  const eq = h('dl', { class: 'calc' },
    h('dt', {}, 'Add up the factors'),
    h('dd', {}, h('span', { class: 'eqn' }, sumLine(rows.map((x) => x.points), an.score)),
      h('span', { class: 'calc-sub' }, 'Each factor: 33.33 × weight × how many standard deviations it is from normal.')),
    h('dt', {}, 'Shown as'),
    h('dd', {}, h('span', { class: 'eqn' }, `${shownScore(an.score)}`), h('span', { class: 'calc-sub inl' }, ', rounded down')),
    h('dt', {}, 'Band'),
    h('dd', {}, `${an.band.anomalyLabel} (${bandRange(bi)})`),
    h('dt', {}, 'Normal means'),
    h('dd', {}, `${an.climoYears} years (${an.climoPeriod}) at this spot, this date ±7 days, ${an.localHour}:00 ±1 hour`),
  );
  d.append(h('div', { class: 'calc-head' }, h('h3', {}, 'How the score is worked out'), expandAllButton()), eq);
  d.append(h('p', { class: 'note formula' }, 'z = (now − normal) ÷ σ, where σ is the typical spread in the 30-year record. Points = 33.33 × weight × |z|, so conditions averaging 3σ from normal score 100.'));

  d.append(h('h3', {}, 'Distance from normal'));
  const ul = h('ul', { class: 'rows' });
  for (const f of rows) {
    const x = explainAnomalyFactor(f, coverage);
    const dir = Math.abs(f.z) < 0.05 ? 'right at normal' : `${fmt(Math.abs(f.z), 1)}σ ${f.z > 0 ? 'above' : 'below'} normal`;
    const dec = f.unit === 'in' ? 2 : f.unit === 'mb' ? 1 : 0;
    const head = [
      h('span', { class: 'row-top' }, h('span', { class: 'row-name' }, f.label), h('span', { class: 'row-pts' }, fixed(f.points, 2))),
      h('span', { class: 'row-val' }, `Now ${withUnit(fmt(f.value, dec), f.unit)} · normal ${withUnit(fmt(f.mean, dec), f.unit)} · ${dir}`),
      h('span', { class: 'row-bar' }, h('span', { style: `width:${(f.points / maxPts) * 100}%` })),
      h('span', { class: 'open-hint' }),
    ];
    const body = [zScale(x.scale), stepsList(x.steps), h('p', { class: 'verdict' }, x.verdict)];
    if (f.source) body.push(h('p', { class: 'row-src' }, `Now from: ${f.source}`));
    ul.append(h('li', { class: 'row' }, mathDetails(`anomaly:${f.key}`, head, body)));
  }
  for (const f of gone) {
    ul.append(h('li', { class: 'row missing quiet' }, mathDetails(`anomaly:${f.key}`, [
      h('span', { class: 'row-top' }, h('span', { class: 'row-name' }, f.label), h('span', { class: 'row-pts' }, 'missing')),
      h('span', { class: 'open-hint' }),
    ], [h('p', { class: 'verdict' }, explainAnomalyFactor(f, coverage).verdict)])));
  }
  d.append(ul);
  d.append(h('p', { class: 'note' },
    `Not included (no 30-year record): ${an.noClimatology.map((x) => x.label.toLowerCase()).join(', ')}. `,
    'Numbers are rounded for display; a last digit can differ by 1.'));
  syncExpandAll(d);
}

/* ------------------------------------------------------------------ */
/* "Show the math" pieces                                              */
/* ------------------------------------------------------------------ */
const openMath = new Set(); // which panels are open; kept when the screen refreshes

function mathDetails(key, summaryKids, bodyKids) {
  const det = h('details', { class: 'math', 'data-k': key },
    h('summary', {}, ...summaryKids),
    h('div', { class: 'math-body' }, ...bodyKids));
  if (openMath.has(key)) det.open = true;
  det.addEventListener('toggle', () => {
    if (det.open) openMath.add(key); else openMath.delete(key);
    syncExpandAll(det.closest('[data-math-scope]'));
  });
  return det;
}

/** A collapsible group of rows (the 0-point and missing factors). */
function group(key, title, sub, list) {
  return mathDetails(key, [
    h('span', { class: 'row-top' }, h('span', { class: 'row-name' }, title), h('span', { class: 'open-hint grp' })),
    h('span', { class: 'row-val' }, sub),
  ], [list]);
}

function stepsList(steps) {
  const dl = h('dl', { class: 'steps' });
  for (const s of steps) dl.append(h('dt', {}, s.label), h('dd', { class: s.math ? 'eqn' : null }, s.text));
  return dl;
}

/** Where "s" sits between "starts counting" (0) and severe (1); the line keeps going past 1. */
function sScale({ s, start, severe }) {
  const span = Math.max(1.25, s * 1.15);
  const p = (v) => (v / span) * 100;
  const sevLeft = p(1);
  return h('div', { class: 'scale', 'aria-hidden': 'true' },
    h('span', { class: 'sc-track' }, h('span', { class: 'sc-fill', style: `width:${p(s)}%` })),
    h('span', { class: 'sc-tick', style: `left:${sevLeft}%` }),
    h('span', { class: 'sc-dot', style: `left:${p(s)}%` }),
    h('span', { class: 'sc-lab start' }, `0 at ${start}`),
    h('span', { class: `sc-lab${sevLeft < 45 ? ' above' : ''}${sevLeft > 80 ? ' end' : ''}`, style: `left:${sevLeft}%` }, `1 at ${severe}`),
  );
}

/** Where "now" sits against the 30-year normal, in standard deviations. */
function zScale({ z, normal }) {
  const lim = Math.max(3, Math.ceil(Math.abs(z) + 0.25));
  const p = (v) => ((v + lim) / (2 * lim)) * 100;
  const step = lim <= 4 ? 1 : lim <= 8 ? 2 : Math.ceil(lim / 4);
  const host = h('div', { class: 'scale zs', 'aria-hidden': 'true' },
    h('span', { class: 'sc-track' }),
    h('span', { class: 'zs-band two', style: `left:${p(-2)}%;width:${p(2) - p(-2)}%` }),
    h('span', { class: 'zs-band one', style: `left:${p(-1)}%;width:${p(1) - p(-1)}%` }),
    h('span', { class: 'sc-tick mid', style: `left:${p(0)}%` }),
    h('span', { class: 'sc-dot', style: `left:${p(Math.max(-lim, Math.min(lim, z)))}%` }),
    h('span', { class: 'sc-lab above mid', style: `left:${p(0)}%` }, `normal ${normal}`),
  );
  for (let v = -Math.floor(lim / step) * step; v <= lim; v += step) {
    if (v === 0) continue;
    const edge = p(v) < 6 ? ' start' : p(v) > 94 ? ' end' : '';
    host.append(h('span', { class: `sc-lab${edge}`, style: edge === ' start' ? 'left:0' : `left:${p(v)}%` }, `${v > 0 ? '+' : MINUS}${Math.abs(v)}σ`));
  }
  return host;
}

function expandAllButton() {
  const b = h('button', { class: 'expand-all', type: 'button' }, 'Open all');
  b.addEventListener('click', () => {
    const panel = b.closest('[data-math-scope]');
    const all = [...panel.querySelectorAll('details.math')];
    const open = !all.every((x) => x.open);
    for (const x of all) x.open = open; // each fires 'toggle', which remembers it
    syncExpandAll(panel);
  });
  return b;
}

function syncExpandAll(panel) {
  if (!panel) return;
  const b = panel.querySelector('.expand-all');
  if (!b) return;
  const all = [...panel.querySelectorAll('details.math')];
  b.textContent = all.length && all.every((x) => x.open) ? 'Close all' : 'Open all';
}

function renderAlerts(r) {
  const box = $('alerts');
  box.textContent = '';
  const list = (r.alerts || []).filter(Boolean);
  if (!list.length) { box.hidden = true; return; }
  box.hidden = false;
  box.append(h('h2', {}, 'NWS alerts'));
  const tz = r.location.timeZone;
  for (const a of list) {
    const level = /warning/i.test(a.event) ? 'severe' : /watch/i.test(a.event) ? 'rough' : /advisory/i.test(a.event) ? 'noticeable' : 'calm';
    const span = `${a.onset ? timeFmt(a.onset, tz, { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : 'now'} – ${a.ends ? timeFmt(a.ends, tz, { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : 'until further notice'}`;
    const why = alertExclusion(a);
    const floor = alertFloor(a).floor;
    box.append(h('div', { class: `alert band-${a.severity === 'Extreme' ? 'extreme' : level}${why ? ' alert-ignored' : ''}` },
      h('div', { class: 'alert-event' }, a.event, a.activeNow ? ' · in effect' : ' · later'),
      h('div', { class: 'alert-time' }, span),
      h('div', { class: 'alert-effect' }, why ? `Doesn't affect the score: it's ${why}.` : floor ? `While in effect, the score is at least ${floor}, plus a quarter of the weather's points.${a.maxHailSizeIn ? ` Expects hail up to ${a.maxHailSizeIn} in, scored by the Hail factor.` : ''}` : 'Information only (no minimum score).')));
  }
}

/** Roads nearby: road sensors, crashes (weather or traffic) and plows, for the score now. */
function renderRoads(r) {
  const box = $('roads');
  box.textContent = '';
  const rd = r.roads;
  if (!rd) { box.hidden = true; return; }
  box.hidden = false;
  const tz = r.location.timeZone;
  const band = { slick: 'severe', 'wintry-crashes': 'rough', treated: 'noticeable', wet: 'calm', traffic: 'calm', clear: 'calm', unknown: 'calm' }[rd.verdict.key] || 'calm';
  const pts = r.impact.factors.find((f) => f.key === 'roads')?.points ?? 0;
  box.append(h('h2', {}, 'Roads nearby'),
    h('div', { class: `road-verdict band-${band}` }, rd.verdict.text),
    h('p', { class: 'muted' }, pts > 0 ? `Adds ${fixed(pts, 1)} points to the score now (Slick roads nearby).` : 'Adds nothing to the score right now.'));
  const mi = (x) => `${Math.round(x.distanceMi)} mi ${x.dir || ''}`.trim();
  if (rd.stations) {
    box.append(h('div', { class: 'road-sub' }, 'Road sensors (pavement)'));
    box.append(h('ul', { class: 'road-list' }, rd.stations.length
      ? rd.stations.map((s) => h('li', {},
        h('strong', {}, s.surface),
        s.pavementF != null ? h('span', {}, `pavement ${Math.round(s.pavementF)} °F`) : null,
        h('span', { class: 'road-where' }, `${s.name} · ${mi(s)} · ${agoText(s.t)}`)))
      : h('li', { class: 'road-where' }, 'No road sensor within 60 mi reported in the last 3 hours.')));
  }
  if (rd.incidents) {
    const crashTag = rd.verdict.key === 'traffic' ? 'traffic' : 'weather?';
    box.append(h('div', { class: 'road-sub' }, 'MDOT incidents within 25 mi'));
    box.append(h('ul', { class: 'road-list' }, rd.incidents.length
      ? rd.incidents.map((x) => h('li', {},
        h('strong', {}, x.type || 'Incident'),
        x.crash ? h('span', { class: 'road-tag' }, crashTag) : null,
        h('span', {}, x.location || x.title || ''),
        h('span', { class: 'road-where' }, `${mi(x)}${x.reportedAt ? ` · reported ${timeFmt(x.reportedAt, tz)}` : ''}${x.lanes ? ` · ${x.lanes} blocked` : ''}`)))
      : h('li', { class: 'road-where' }, 'None.')));
  }
  if (rd.plows) {
    box.append(h('div', { class: 'road-sub' }, 'MDOT plows within 25 mi'));
    box.append(h('p', { class: 'muted' }, rd.plows.count
      ? `${rd.plows.count} out (${rd.plows.plowing} plowing, the rest salting).${rd.plows.nearest[0] ? ` Nearest: ${rd.plows.nearest[0].status || 'out'}, ${mi(rd.plows.nearest[0])}.` : ''} Shown as evidence only; plows add no points.`
      : 'None out nearby.'));
  }
  if (rd.midriveAt) box.append(h('p', { class: 'note' }, `MDOT Mi Drive copy from ${timeFmt(rd.midriveAt, tz)} (refreshed about every 10 minutes from November to April).`));
}

let lastChartItems = null;
let chartApi = null;
function drawChart(items) {
  chartApi = renderChart($('chart'), $('chart-tip'), items);
}

function renderOutlook(r) {
  const tz = r.location.timeZone;
  const dayKey = (t) => { const p = localParts(t, tz); return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`; };
  const nowItem = {
    longLabel: 'Now', isNow: true, t: r.generatedAt, day: dayKey(r.generatedAt), dayLabel: 'Today', hourLabel: 'Now',
    score: r.impact.score, bandKey: r.impact.band.key, bandLabel: r.impact.band.label,
    floor: r.impact.floorApplied ? { event: r.impact.floor.alert.event } : null,
    top: r.impact.factors.filter((f) => f.points > 0.05).sort((a, b) => b.points - a.points).slice(0, 3),
  };
  const items = [nowItem, ...r.hourly.map((x) => {
    const band = BANDS.find((b) => b.key === x.band) || BANDS[0];
    return {
      longLabel: timeFmt(x.t, tz, { weekday: 'short', hour: 'numeric' }), isNow: false, t: x.t,
      day: dayKey(x.t), dayLabel: timeFmt(x.t, tz, { weekday: 'short' }),
      hourLabel: timeFmt(x.t, tz, { hour: 'numeric' }).replace(/\s?([AP])M/i, (_, a) => a.toLowerCase()),
      score: x.score, bandKey: band.key, bandLabel: band.label, floor: x.floor, top: x.top || [], missing: x.missing || [], estimated: x.estimated || [],
      lo: x.lo, hi: x.hi,
    };
  })];
  lastChartItems = items;
  drawChart(items);
  if (fsOpen && fsMode === 'outlook') renderFullscreen();

  const peakIdx = items.reduce((a, d, i) => (i > 0 && d.score > items[a].score ? i : a), 1);
  const peak = items[peakIdx];
  const hours = r.hourly.length;
  $('outlook-title').textContent = hours >= 48 ? `Next ${Math.round(hours / 24)} days` : `Next ${hours} hours`;
  $('outlook-peak').textContent = peak ? `Peak ${shown(peak.score)} (${peak.bandLabel}) ${peak.longLabel}` : '';

  renderDays(items, r);
  renderOutlookNote(items, tz);

  const tb = $('outlook-table').querySelector('tbody');
  tb.textContent = '';
  for (const it of items) {
    tb.append(h('tr', {}, h('td', {}, it.longLabel), h('td', {}, fmt(it.score, 1)), h('td', {}, it.bandLabel),
      h('td', {}, it.top[0] ? `${it.top[0].label} ${fmt(it.top[0].points, 1)}` : '—')));
  }
}

let openDay = null; // day key whose panel is open
/** One tile per day showing that day's peak. Tapping a tile opens the day's breakdown and marks its peak on the chart. */
/** Split outlook items into calendar days: { day, label, peak, first, last } (indexes into items). */
function groupDays(items) {
  const groups = [];
  items.forEach((d, i) => {
    const g = groups[groups.length - 1];
    if (!g || g.day !== d.day) groups.push({ day: d.day, label: i === 0 ? 'Today' : d.dayLabel, peak: i, first: i, last: i });
    else { g.last = i; if (d.score > items[g.peak].score) g.peak = i; }
  });
  return groups;
}

/**
 * A day's average: its hourly scores added up and divided by how many there
 * are. Today's counts the hours already past (scored like history), now, and
 * the forecast rest of the day; the last day counts the hours the outlook reaches.
 */
function outlookDayAverage(g, items, r, tz) {
  const scores = items.slice(g.first, g.last + 1).map((d) => d.score);
  let parts = '';
  if (g.first === 0) {
    const past = (r.todaySoFar || []).map((x) => x.s);
    scores.unshift(...past);
    const fc = g.last - g.first;
    parts = `${past.length ? `${past.length} already past, ` : ''}now${fc ? ` and ${fc} forecast` : ''}`;
  } else if (g.last === items.length - 1 && g.last - g.first + 1 < 23) {
    parts = `the outlook ends at ${timeFmt(items[g.last].t + HOUR, tz, { hour: 'numeric' })}`;
  }
  return explainDayAverage(scores, { parts });
}

function renderDays(items, r) {
  const box = $('days');
  box.textContent = '';
  const groups = groupDays(items);
  for (const g of groups) {
    const p = items[g.peak];
    const avg = outlookDayAverage(g, items, r, r.location.timeZone);
    const btn = h('button', {
      type: 'button', class: `day band-${p.bandKey}`, 'aria-expanded': String(openDay === g.day), 'aria-controls': 'day-detail',
      'aria-label': `${g.label}: peak ${shown(p.score)}, ${p.bandLabel}, ${p.longLabel}${avg ? `; day average ${shown(avg.avg)}, ${avg.band.dayLabel}` : ''}. Show why.`,
    }, h('span', { class: 'swatch' }), h('span', { class: 'day-name' }, g.label), h('span', { class: 'day-peak' }, String(shown(p.score))),
      dayPlusMinus(g, r) ? h('span', { class: 'day-pm' }, `±${dayPlusMinus(g, r)}`) : null,
      avg ? h('span', { class: `day-avg band-${avg.band.key}`, title: `Day average: ${avg.band.dayLabel}` }, h('span', { class: 'avg-dot' }), `${avg.avg >= 100 ? '' : 'avg '}${shown(avg.avg)}`) : null); // three digits: no room for the word
    btn.addEventListener('click', () => {
      openDay = openDay === g.day ? null : g.day;
      box.querySelectorAll('.day').forEach((b) => b.setAttribute('aria-expanded', 'false'));
      btn.setAttribute('aria-expanded', String(openDay === g.day));
      renderDayDetail(openDay ? g : null, items, r);
      if (openDay && chartApi) chartApi.show(g.peak);
    });
    box.append(btn);
  }
  // Keep an open panel in step after a refresh (or close it if that day has passed).
  renderDayDetail(groups.find((g) => g.day === openDay) || null, items, r);
}

/** "±N" for a forecast day's peak (none when its worst hour is right now, which is observed). */
function dayPlusMinus(g, r) {
  if (g.peak === 0) return null;
  const pm = (r.days || []).find((d) => d.day === g.day)?.range?.pm;
  return pm != null && pm >= 0.5 ? Math.round(pm) : null;
}

/** The "why" panel for one day: its worst hour, factor by factor, and how its hours split across bands. */
function renderDayDetail(g, items, r) {
  const panel = $('day-detail');
  panel.textContent = '';
  if (!g) { panel.hidden = true; openDay = null; return; }
  const tz = r.location.timeZone;
  const p = items[g.peak];
  const isNow = g.peak === 0;
  const detail = isNow
    ? { factors: r.impact.factors, raw: r.impact.raw, score: r.impact.score, floor: r.impact.floor ? { floor: r.impact.floor.floor, event: r.impact.floor.alert.event, lifted: r.impact.floor.lifted } : null }
    : (r.days || []).find((d) => d.day === g.day);

  const when = isNow ? 'right now' : `at ${timeFmt(p.t, tz, { hour: 'numeric' })}`;
  const close = h('button', { type: 'button', class: 'day-close', 'aria-label': 'Close' }, '×');
  close.addEventListener('click', () => {
    openDay = null;
    $('days').querySelectorAll('.day').forEach((b) => b.setAttribute('aria-expanded', 'false'));
    renderDayDetail(null, items, r);
    if (chartApi) chartApi.hide();
  });
  panel.append(h('div', { class: 'day-head' },
    h('div', {}, h('div', { class: 'day-title' }, `${g.label === 'Today' ? 'Today' : timeFmt(p.t, tz, { weekday: 'long' })}: ${shown(p.score)} `,
      h('span', { class: `band-label band-${p.bandKey}` }, h('span', { class: 'swatch' }), h('span', { class: 'txt' }, p.bandLabel))),
    h('div', { class: 'muted' }, `The day's score is its worst hour, ${when}.`)),
    close));

  // How the day's hours split across bands, e.g. "Rough 2 h · Noticeable 5 h · Calm 17 h".
  const counts = new Map();
  for (let i = g.first; i <= g.last; i++) counts.set(items[i].bandKey, (counts.get(items[i].bandKey) || 0) + 1);
  const split = BANDS.filter((b) => counts.has(b.key)).reverse().map((b) => `${b.label} ${counts.get(b.key)} h`).join(' · ');
  const low = Math.min(...items.slice(g.first, g.last + 1).map((d) => d.score));
  panel.append(h('p', { class: 'day-split' }, `${split}. Lowest ${shown(low)}.`));
  const avg = outlookDayAverage(g, items, r, tz);
  if (avg) panel.append(dayAverageLine(avg));
  const dayInfo = (r.days || []).find((d) => d.day === g.day);
  if (!isNow && dayInfo?.range) {
    const rg = dayInfo.range;
    const why = dayInfo.driver
      ? ` They disagree most about ${lowerFirst(dayInfo.driver.label)}: ${fmt(dayInfo.driver.lo, 0)}–${fmt(dayInfo.driver.hi, 0)} points.`
      : '';
    const how = rg.byGrid === false ? 'counted equally' : 'finer-grid models count more';
    const runs = rg.models > 1 ? `${rg.members} forecast runs from ${rg.models} models (${how})` : `${rg.members} forecast runs`;
    panel.append(h('p', { class: 'day-range' },
      h('strong', {}, `Likely ${shown(rg.lo)}–${shown(rg.hi)} (±${Math.round(rg.pm)}). `),
      `That's the middle 80% of ${runs}, laid around this score.${why}`));
    if (dayInfo.models?.length > 1) {
      panel.append(h('p', { class: 'day-models' }, h('strong', {}, 'What each model says: '),
        dayInfo.models.map((m) => `${m.label} ${shown(m.median)}`).join(' · '),
        h('span', { class: 'muted' }, ' (each model\'s typical worst hour that day)')));
      if (dayInfo.models.every((m) => m.share != null)) {
        const shares = [...dayInfo.models].sort((a, b) => b.share - a.share).map((m) => `${m.label} ${m.km} km ${Math.round(m.share * 100)}%`).join(' · ');
        panel.append(h('p', { class: 'day-models muted' }, rg.byGrid === false
          ? `No finer-grid model reaches this day, so the models that do count equally, as before: ${shares}.`
          : `How much each counts, by grid detail: ${shares}.`));
      }
      if (dayInfo.leftOut?.length) {
        panel.append(h('p', { class: 'day-models muted' }, `Left out: ${dayInfo.leftOut.map((m) => `${m.label} (${m.km} km)`).join(', ')}. `
          + `${dayInfo.leftOut.length > 1 ? 'Their forecasts end' : 'Its forecast ends'} before this day does, and a worst hour from part of a day would read too low.`));
      }
    }
  }

  if (detail && detail.factors) {
    appendBreakdown(panel, { ...detail, heading: `Why ${shown(p.score)} ${when}`, scope: `day:${g.day}` });
  } else {
    // Saved results from before version 7 only kept the top three factors.
    panel.append(h('h3', {}, `Biggest factors ${when}`));
    panel.append(h('ul', { class: 'rows' }, p.top.map((f) => h('li', { class: 'row' },
      h('div', { class: 'row-top' }, h('span', { class: 'row-name' }, f.label), h('span', { class: 'row-pts' }, fmt(f.points, 1)))))));
  }
  panel.hidden = false;
}

/* ------------------------------------------------------------------ */
/* Full-screen chart (the 7-day outlook or the past days), with pinch zoom */
/* ------------------------------------------------------------------ */
let fsOpen = false;
let fsMode = 'outlook'; // 'outlook' | 'history'
let fsChip = 'all';     // the chip last tapped
let fsApi = null;
let fsOpener = null;    // the expand button that opened it (focus returns there)
let fsData = null;      // { items, kind: 'hours'|'days', draw(slice) → chart API, describe(view) }
let fsView = null;      // { start, end }: the slice of fsData.items on screen (pinch changes it)
let fsViewStart = 0;    // start of the slice currently drawn (to map the selection)

/** Factor key → its label (single factors and combination bonuses). */
const FACTOR_LABELS = { ...Object.fromEntries([...IMPACT_FACTORS, ...COMBINATIONS].map((f) => [f.key, f.label])), stormReports: 'Reported storms nearby', roads: 'Slick roads nearby' };

function fsChips(list) {
  const zoom = $('fs-zoom');
  zoom.textContent = '';
  for (const c of list) {
    const b = h('button', { type: 'button', class: `fs-chip band-${c.bandKey}`, 'aria-pressed': String(fsChip === c.key), disabled: c.disabled || null },
      h('span', { class: 'swatch' }), h('span', { class: 'fs-chip-name' }, c.label), c.sub ? h('span', { class: 'fs-chip-sub' }, c.sub) : null);
    b.addEventListener('click', () => { fsChip = c.key; renderFullscreen(); });
    zoom.append(b);
  }
  zoom.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

/** Draw the current view; keep the picked hour/day if it is still on screen. */
function fsDrawView({ focus = null, keep = true } = {}) {
  const prev = keep && fsApi && fsApi.current() >= 0 ? fsViewStart + fsApi.current() : null;
  const { start, end } = fsView;
  fsViewStart = start;
  fsApi = fsData.draw(fsData.items.slice(start, end));
  const target = focus ?? prev;
  if (target != null && target >= start && target < end) fsApi.show(target - start);
  const { title, sub } = fsData.describe(fsView);
  $('fs-title').textContent = title;
  $('fs-sub').textContent = sub;
}

function fsSet(data, start, end, focus = null) {
  fsData = data;
  fsView = { start, end };
  fsDrawView({ focus, keep: false });
}

function renderFullscreen() {
  if (!fsOpen || !state.report) return;
  if (fsMode === 'history') renderFsHistory(); else renderFsOutlook();
}

const zoomedNote = (from, to) => `Showing ${from} – ${to} · pinch out for more`;

function renderFsOutlook() {
  const items = lastChartItems;
  const r = state.report;
  if (!items) return;
  const tz = r.location.timeZone;
  const groups = groupDays(items);
  if (fsChip !== 'all' && !groups.some((g) => g.day === fsChip)) fsChip = 'all';
  const weekPeak = items.reduce((a, d, i) => (d.score > items[a].score ? i : a), 0);
  fsChips([
    { key: 'all', label: '7 days', sub: String(shown(items[weekPeak].score)), bandKey: items[weekPeak].bandKey },
    ...groups.map((g) => {
      const p = items[g.peak];
      const pm = dayPlusMinus(g, r);
      return { key: g.day, label: g.label, sub: `${shown(p.score)}${pm ? ` ±${pm}` : ''}`, bandKey: p.bandKey };
    }),
  ]);
  const hint = 'Drag to read any hour · pinch to zoom · tap a day above.';
  const data = {
    items, kind: 'hours',
    draw: (slice) => renderChart($('fs-chart'), $('fs-readout'), slice, { fixedTip: true, placeholder: hint }),
    describe: ({ start, end }) => {
      const g = groups.find((x) => x.first === start && x.last + 1 === end);
      if (start === 0 && end === items.length) {
        return { title: 'Next 7 days', sub: `Peak ${shown(items[weekPeak].score)} (${items[weekPeak].bandLabel}) ${items[weekPeak].longLabel}` };
      }
      if (g) {
        const p = items[g.peak];
        const rg = g.peak !== 0 ? (r.days || []).find((d) => d.day === g.day)?.range : null;
        return {
          title: g.label === 'Today' ? 'Today' : timeFmt(p.t, tz, { weekday: 'long', month: 'short', day: 'numeric' }),
          sub: `Peak ${shown(p.score)} (${p.bandLabel}) ${g.peak === 0 ? 'right now' : `at ${timeFmt(p.t, tz, { hour: 'numeric' })}`}${rg ? ` · likely ${shown(rg.lo)}–${shown(rg.hi)}` : ''}`,
        };
      }
      return { title: 'Next 7 days', sub: zoomedNote(items[start].longLabel, items[end - 1].longLabel) };
    },
  };
  if (fsChip === 'all') { fsSet(data, 0, items.length); return; }
  const g = groups.find((x) => x.day === fsChip);
  fsSet(data, g.first, g.last + 1, g.peak);
}

function renderFsHistory() {
  const r = state.report;
  const tz = r.location.timeZone;
  const all = historyAll;
  if (!all.length) { closeFullscreen(); return; }
  const recent = all.slice(-30);
  const hasHours = (d) => (d.entry.hourly || []).length > 0 || !!d.entry.hourlyS;
  if (!['all', '30'].includes(fsChip) && !all.some((d) => d.day === fsChip && hasHours(d))) fsChip = '30';
  const worstOf = (list) => list.reduce((a, b) => (b.peak > a.peak ? b : a), list[0]);
  const worstAll = worstOf(all), worst30 = worstOf(recent);
  fsChips([
    { key: 'all', label: `All ${all.length} days`, sub: String(shown(worstAll.peak)), bandKey: worstAll.bandKey },
    { key: '30', label: '30 days', sub: String(shown(worst30.peak)), bandKey: worst30.bandKey },
    ...recent.map((d) => ({ key: d.day, label: d.label, sub: String(shown(d.peak)), bandKey: d.bandKey, disabled: !hasHours(d) })),
  ]);

  if (fsChip === 'all' || fsChip === '30') {
    const data = {
      items: all, kind: 'days',
      draw: (slice) => renderRangeChart($('fs-chart'), $('fs-readout'), slice, {
        fixedTip: true, placeholder: 'Drag to read any day · pinch to zoom · tap a day above to see its hours.',
      }),
      describe: ({ start, end }) => {
        const view = all.slice(start, end);
        const w = worstOf(view);
        const title = end - start === all.length ? `All ${all.length} saved days` : start === all.length - 30 && end === all.length ? 'Past 30 days' : `${end - start} days`;
        const sub = end - start === all.length || (start === all.length - 30 && end === all.length)
          ? `Worst ${shown(w.peak)} (${w.bandLabel}) ${w.longLabel}`
          : zoomedNote(all[start].longLabel, all[end - 1].longLabel);
        return { title, sub };
      },
    };
    if (fsChip === 'all') fsSet(data, 0, all.length);
    else fsSet(data, Math.max(0, all.length - 30), all.length);
    return;
  }
  const d = all.find((x) => x.day === fsChip);
  const items = hourlyItems(d, tz);
  const peakIdx = items.reduce((a, it, i) => (it.score > items[a].score ? i : a), 0);
  const e = d.entry;
  fsSet({
    items, kind: 'hours',
    draw: (slice) => renderChart($('fs-chart'), $('fs-readout'), slice, { fixedTip: true, placeholder: 'Drag to read any hour · pinch to zoom.' }),
    describe: ({ start, end }) => ({
      title: timeFmt(Date.parse(`${e.day}T12:00:00Z`), 'UTC', { weekday: 'long', month: 'short', day: 'numeric' }),
      sub: start === 0 && end === items.length
        ? `Peak ${shown(e.peak.score)} (${d.bandLabel}) at ${d.peakAt}${d.avg != null ? ` · day average ${shown(d.avg)} (${dayBandFor(d.avg).dayLabel})` : ''} · low ${shown(e.low.score)} at ${d.lowAt}`
        : zoomedNote(items[start].hourLabel, items[end - 1].hourLabel),
    }),
  }, 0, items.length, peakIdx);
}

/* ---- Pinch to zoom: two fingers stretch or squeeze the time axis and pan it; one finger still reads values. ---- */
const fsPointers = new Map(); // pointerId → clientX
let fsPinch = null;            // { d0, span0, anchor }
let fsPinchFrame = 0;

function chartX(clientX) {
  const rect = $('fs-chart').getBoundingClientRect();
  return ((clientX - rect.left) / rect.width) * fsApi.plot.W;
}

function fsZoomAround(anchor, frac, span) {
  const n = fsData.items.length;
  const min = Math.min(n, fsData.kind === 'days' ? 5 : 6);
  span = Math.max(min, Math.min(n, span));
  let start = anchor - frac * span;
  start = Math.max(0, Math.min(n - span, start));
  const s0 = Math.round(start), e0 = Math.min(n, s0 + Math.round(span));
  if (s0 === fsView.start && e0 === fsView.end) return;
  fsView = { start: s0, end: e0 };
  cancelAnimationFrame(fsPinchFrame);
  fsPinchFrame = requestAnimationFrame(() => fsDrawView({ keep: !fsPinch }));
}

function wirePinch() {
  const host = $('fs-chart');
  const xs = () => [...fsPointers.values()];
  const startPinch = () => {
    const [a, b] = xs();
    const span = fsView.end - fsView.start;
    const mid = chartX((a + b) / 2);
    const frac = Math.max(0, Math.min(1, (mid - fsApi.plot.l) / fsApi.plot.w));
    fsPinch = { d0: Math.max(30, Math.abs(a - b)), span0: span, anchor: fsView.start + frac * span };
    fsApi.hide();
  };
  host.addEventListener('pointerdown', (e) => {
    fsPointers.set(e.pointerId, e.clientX);
    if (fsPointers.size === 2 && fsData) { startPinch(); e.stopPropagation(); }
  }, true);
  host.addEventListener('pointermove', (e) => {
    if (!fsPointers.has(e.pointerId)) return;
    fsPointers.set(e.pointerId, e.clientX);
    if (!fsPinch || fsPointers.size < 2) return;
    e.stopPropagation(); // the chart underneath must not move its crosshair while pinching
    const [a, b] = xs();
    const span = fsPinch.span0 * (fsPinch.d0 / Math.max(30, Math.abs(a - b)));
    const frac = Math.max(0, Math.min(1, (chartX((a + b) / 2) - fsApi.plot.l) / fsApi.plot.w));
    fsZoomAround(fsPinch.anchor, frac, span);
  }, true);
  const end = (e) => {
    fsPointers.delete(e.pointerId);
    if (fsPointers.size < 2 && fsPinch) { fsPinch = null; if (fsPointers.size === 1) e.stopPropagation(); }
  };
  host.addEventListener('pointerup', end, true);
  host.addEventListener('pointercancel', end, true);
  // Trackpad pinch (and Ctrl + mouse wheel) on computers.
  host.addEventListener('wheel', (e) => {
    if (!e.ctrlKey || !fsData) return;
    e.preventDefault();
    const span = fsView.end - fsView.start;
    const frac = Math.max(0, Math.min(1, (chartX(e.clientX) - fsApi.plot.l) / fsApi.plot.w));
    fsZoomAround(fsView.start + frac * span, frac, span * Math.exp(e.deltaY * 0.01));
  }, { passive: false });
}

/**
 * Redraw the full-screen chart at its real size when that size changes
 * (rotation, Android hiding its bars), keeping what you had picked.
 * Without this the browser would just stretch the old drawing.
 */
const fsResize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
  if (!fsOpen || !fsApi || !fsData) return;
  const host = $('fs-chart');
  const w = Math.max(280, host.clientWidth), hgt = host.clientHeight;
  if (Math.abs(w - fsApi.size.w) < 2 && Math.abs(hgt - fsApi.size.h) < 2) return;
  fsDrawView({ keep: true });
}) : null;

function openFullscreen(mode, opener) {
  if (fsOpen) return;
  if (mode === 'outlook' ? !lastChartItems : !historyAll.length) return;
  fsOpen = true;
  fsMode = mode;
  fsChip = mode === 'history' ? '30' : 'all';
  fsOpener = opener || null;
  const fs = $('fs');
  fs.hidden = false;
  document.body.classList.add('fs-open');
  const legend = $('fs-legend');
  legend.textContent = '';
  BANDS.forEach((b, i) => legend.append(h('li', { class: `band-${b.key}` }, h('span', { class: 'swatch' }), `${b.label} ${bandRange(i)}`)));
  history.pushState({ wiFullscreen: true }, '');
  // Hide the phone's browser bars where the browser allows it (Android); iPhone keeps the overlay.
  if (fs.requestFullscreen && !document.fullscreenElement) fs.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
  renderFullscreen();
  if (mode === 'history') $('fs-zoom').scrollLeft = $('fs-zoom').scrollWidth; // most recent days in view
  fsResize?.observe($('fs-chart'));
  $('fs-close').focus();
}

function closeFullscreen({ fromHistory = false } = {}) {
  if (!fsOpen) return;
  fsOpen = false;
  fsPointers.clear();
  fsPinch = null;
  fsResize?.unobserve($('fs-chart'));
  $('fs').hidden = true;
  document.body.classList.remove('fs-open');
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (!fromHistory && history.state?.wiFullscreen) history.back();
  fsOpener?.focus();
}

/** Say which factors the forecast doesn't reach later in the week (they count as 0 there). */
function renderOutlookNote(items, tz) {
  const note = $('outlook-note');
  const last = items.length - 1;
  const parts = [];
  for (const f of IMPACT_FACTORS) {
    // An estimated hour (visibility from the precipitation rate) is not a forecast
    // either, so it doesn't end the run: the note names where the forecast stops.
    const gap = (it) => it.missing?.includes(f.key) || it.estimated?.includes(f.key);
    if (!gap(items[last])) continue;
    let i = last; // start of the run of hours, ending the week, where this factor has no forecast
    while (i > 1 && gap(items[i - 1])) i--;
    if (!items.slice(i).some((it) => it.missing?.includes(f.key))) continue;
    parts.push({ i, text: `${lowerFirst(f.label.replace(/ \(.*\)$/, ''))} after ${timeFmt(items[i].t, tz, { weekday: 'short', hour: 'numeric' })}` });
  }
  parts.sort((a, b) => a.i - b.i);
  note.textContent = parts.length ? `Not forecast this far ahead, so counted as 0: ${parts.map((p) => p.text).join('; ')}.`
    + (parts.some((p) => /^visibility/.test(p.text)) ? ' Visibility is estimated from the rate whenever rain or snow is falling.' : '') : '';
  note.hidden = !parts.length;
}

/* ------------------------------------------------------------------ */
/* History: every day's peak and low, kept on the phone                */
/* ------------------------------------------------------------------ */
// The newest 60 days keep every detail (each factor at the peak, each hour's top factors).
// Older days keep a compact record (peak, low, hours per band, top 3 factors, hourly scores),
// about 0.4 KB a day, so years of days fit on the phone.
const HISTORY_FULL_DAYS = 60;
let historyAll = [];          // every saved day, oldest → newest, as chart items
let historyMergedFor = null;  // the report historyAll was built from
let historyApi = null;
let historyDays = [];         // the card's last 30 days
let historyOpen = null;

const historyKey = (lat, lon) => `wi-history-v1:${lat.toFixed(1)},${lon.toFixed(1)}`;
const backfillKey = (lat, lon) => `wi-history-backfill:${lat.toFixed(1)},${lon.toFixed(1)}`;
const round1 = (x) => Math.round(x * 10) / 10;

function readSavedHistory(lat, lon) {
  try { return JSON.parse(localStorage.getItem(historyKey(lat, lon)) || '{}'); } catch { return {}; }
}

function localDayKey(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * How many past days the next refresh should fetch: 92 (the most the free
 * service offers) when the saved history has a gap in that window, else 3.
 * A backfill isn't retried within 12 hours, in case some day can't be filled.
 */
const HISTORY_REV = 19; // 2: station measurements + past alerts; 3: weather-only alert floors; 4: storm reports; 5: unknown-precip fix; 6: hail, tornado minimums, weather on top of alerts; 7: gauge totals capped as snow; 8: small hail not snow; 9: alert-level weather, polygons, ice, blowing snow, totals; 10: hail once, damage-threat minimums, 5-mile tornado/hail reports; 11: snow/ice from the last 12 h, smoke, estimated visibility; 12: measured air quality (AirNow); 13: wind scored on speed²; 14: past hail counts only when confirmed; 15: wind by speed below the warning level, wind-driven rain; 16: light wind counts from 10 mph gusts, 5 mph wind; 17: blizzard level needs snow falling for 3 hours in a row; 18: rain/snow mix split by temperature; 19: measured snow totals correct the model's snowfall
const historyRevKey = (lat, lon) => `wi-history-rev:${lat.toFixed(1)},${lon.toFixed(1)}`;

function pastDaysNeeded(lat, lon) {
  return Math.max(historyDaysNeeded(lat, lon), Math.min(92, redoDays(lat, lon)));
}
function historyDaysNeeded(lat, lon) {
  // Days saved before the current way of rebuilding history get rebuilt once (the last 92 days).
  if (Number(localStorage.getItem(historyRevKey(lat, lon)) || 1) < HISTORY_REV) return 92;
  const saved = readSavedHistory(lat, lon);
  let gap = false;
  for (let i = 1; i <= 90 && !gap; i++) if (!saved[localDayKey(Date.now() - i * 86400e3)]) gap = true;
  if (!gap) return 3;
  const last = Number(localStorage.getItem(backfillKey(lat, lon)) || 0);
  return Date.now() - last < 12 * HOUR ? 3 : 92;
}

/* What you entered for your place, by day: { 'YYYY-MM-DD': { hour, hailIn, gustMph, … } } (see MINE_FIELDS). */
const mineKey = (lat, lon) => `wi-mine-v1:${lat.toFixed(1)},${lon.toFixed(1)}`;
function readMine(lat, lon) {
  try { return JSON.parse(localStorage.getItem(mineKey(lat, lon)) || '{}'); } catch { return {}; }
}
function writeMine(lat, lon, day, entry) {
  const all = readMine(lat, lon);
  if (entry) all[day] = entry; else delete all[day];
  localStorage.setItem(mineKey(lat, lon), JSON.stringify(all));
}
// After an entry changes a recent day, the next refresh rebuilds history back this many days.
const redoKey = (lat, lon) => `wi-history-redo:${lat.toFixed(1)},${lon.toFixed(1)}`;
const redoDays = (lat, lon) => Number(localStorage.getItem(redoKey(lat, lon)) || 0);
function markBackfill(lat, lon) {
  try {
    localStorage.setItem(backfillKey(lat, lon), String(Date.now()));
    localStorage.setItem(historyRevKey(lat, lon), String(HISTORY_REV));
  } catch { /* ignore */ }
}

function slimDay(d) {
  if (d.slim) return d;
  const top = (d.peak.factors || []).filter((f) => !f.missing && f.points > 0.05).sort((a, b) => b.points - a.points).slice(0, 3)
    .map((f) => [f.key, round1(f.points)]);
  return {
    day: d.day, hours: d.hours, counts: d.counts, slim: true,
    peak: { t: d.peak.t, score: round1(d.peak.score), raw: d.peak.raw != null ? round1(d.peak.raw) : undefined, band: d.peak.band, top, floor: d.peak.floor || undefined },
    low: { t: d.low.t, score: round1(d.low.score), band: d.low.band },
    avg: d.avg != null ? round1(d.avg) : undefined,
    alerts: d.alerts?.length ? d.alerts : undefined,
    reports: d.reports?.length ? d.reports : undefined,
    mine: d.mine || undefined,
    hourlyS: d.hourly?.length
      ? { t0: d.hourly[0].t, s: d.hourly.map((x) => x.s), ...(d.hourly.some((x) => x.f) ? { f: d.hourly.map((x) => x.f || null) } : {}) }
      : d.hourlyS,
  };
}

/** Merge freshly rebuilt days into the ones saved on this phone. Nothing is ever dropped. */
function mergeHistory(r) {
  const key = historyKey(r.location.lat, r.location.lon);
  const saved = readSavedHistory(r.location.lat, r.location.lon);
  for (const d of r.history || []) saved[d.day] = d;
  const days = Object.keys(saved).sort();
  for (const k of days.slice(0, Math.max(0, days.length - HISTORY_FULL_DAYS))) saved[k] = slimDay(saved[k]);
  try {
    localStorage.setItem(key, JSON.stringify(saved));
  } catch {
    // Storage full: keep full detail for only the last 14 days and try again.
    for (const k of days.slice(0, -14)) saved[k] = slimDay(saved[k]);
    try { localStorage.setItem(key, JSON.stringify(saved)); } catch { /* still full: show without saving */ }
  }
  return days.map((k) => saved[k]);
}

/** A saved day → an item for the range charts. */
function historyItem(e, tz) {
  const band = BANDS.find((b) => b.key === e.peak.band) || BANDS[0];
  const at = (d, opts) => timeFmt(Date.parse(`${d}T12:00:00Z`), 'UTC', opts);
  const top = e.peak.factors
    ? e.peak.factors.filter((f) => !f.missing && f.points > 0.05).sort((a, b) => b.points - a.points).slice(0, 3)
    : (e.peak.top || []).map(([k, pts]) => ({ key: k, label: FACTOR_LABELS[k] || k, points: pts }));
  const avg = explainDayAverage(entryScores(e))?.avg ?? e.avg ?? null;
  return {
    entry: e, day: e.day, label: at(e.day, { month: 'short', day: 'numeric' }), monthLabel: at(e.day, { month: 'short' }),
    // the year shows when it isn't this year (old looked-up days, last December in January)
    longLabel: at(e.day, { weekday: 'short', month: 'short', day: 'numeric', ...(e.day.slice(0, 4) !== String(new Date().getFullYear()) ? { year: 'numeric' } : {}) }),
    peak: e.peak.score, low: e.low.score, bandKey: band.key, bandLabel: band.label,
    avg, dayBandKey: avg != null ? dayBandFor(avg).key : null, dayBandLabel: avg != null ? dayBandFor(avg).dayLabel : null,
    peakAt: timeFmt(e.peak.t, tz, { hour: 'numeric' }), lowAt: timeFmt(e.low.t, tz, { hour: 'numeric' }), top,
  };
}

/** A saved day's hours → items for the hourly chart (full days have top factors; compact days only scores). */
function hourlyItems(d, tz) {
  const e = d.entry;
  const hrs = e.hourly?.length
    ? e.hourly.map((x) => ({ t: x.t, s: x.s, b: x.b, top: x.top || [] }))
    : (e.hourlyS?.s || []).map((v, i) => ({ t: e.hourlyS.t0 + i * HOUR, s: v, b: bandFor(v).key, top: [], f: e.hourlyS.f?.[i] || null }));
  return hrs.map((x) => {
    const band = BANDS.find((b) => b.key === x.b) || BANDS[0];
    return {
      t: x.t, day: e.day, dayLabel: d.label, isNow: false, score: x.s, bandKey: band.key, bandLabel: band.label,
      floor: x.f ? { event: x.f } : null,
      longLabel: timeFmt(x.t, tz, { weekday: 'short', hour: 'numeric' }),
      hourLabel: timeFmt(x.t, tz, { hour: 'numeric' }).replace(/\s?([AP])M/i, (_, a) => a.toLowerCase()),
      top: x.top.map(([k, pts]) => ({ key: k, label: FACTOR_LABELS[k] || k, points: pts })),
    };
  });
}

function renderHistory(r) {
  const tz = r.location.timeZone;
  if (historyMergedFor !== r) { historyAll = mergeHistory(r).map((e) => historyItem(e, tz)); historyMergedFor = r; }
  const card = $('history');
  card.hidden = false;
  updateLookupRange(r);
  if (!historyAll.length) { $('history-chart').textContent = ''; return; }
  historyDays = historyAll.slice(-30);
  const worst = historyDays.reduce((a, b) => (b.peak > a.peak ? b : a), historyDays[0]);
  $('history-title').textContent = `Past ${historyDays.length} days`;
  $('history-sub').textContent = `Worst ${shown(worst.peak)} (${worst.bandLabel}) ${worst.longLabel} · ${historyAll.length} days saved`;
  historyApi = renderRangeChart($('history-chart'), $('history-tip'), historyDays, {
    onSelect: (i) => { historyOpen = historyDays[i].day; renderHistoryDetail(historyDays[i], tz); },
  });
  if (fsOpen && fsMode === 'history') renderFullscreen();
  const openIdx = historyDays.findIndex((d) => d.day === historyOpen);
  if (openIdx >= 0) { historyApi.select(openIdx); renderHistoryDetail(historyDays[openIdx], tz); }
  else $('history-detail').hidden = true;

  const tb = $('history-table').querySelector('tbody');
  tb.textContent = '';
  for (const d of [...historyAll].reverse()) {
    tb.append(h('tr', {}, h('td', {}, d.longLabel),
      h('td', {}, `${fmt(d.peak, 1)} ${d.bandLabel}, ${d.peakAt}`),
      h('td', {}, d.avg != null ? `${fmt(d.avg, 1)} ${dayBandFor(d.avg).dayLabel}` : '—'),
      h('td', {}, `${fmt(d.low, 1)}, ${d.lowAt}`)));
  }
}

function renderHistoryDetail(d, tz) {
  renderDayRecord($('history-detail'), d, tz, {
    onClose: () => {
      historyOpen = null;
      if (historyApi) historyApi.hide();
      $('history-chart').querySelectorAll('.hbar.active').forEach((b) => b.classList.remove('active'));
    },
  });
}

/** "Day average 12 (Calm): the 24 hourly scores add up to …" with the average's band colour. */
function dayAverageLine(avg) {
  return h('p', { class: `day-avg-line band-${avg.band.key}` }, h('span', { class: 'swatch' }), avg.text);
}

/** A saved day's hourly scores (full or compact record). */
function entryScores(e) {
  return e.hourly?.length ? e.hourly.map((x) => x.s) : e.hourlyS?.s || [];
}

/**
 * One past day in a panel: title with its peak and low, hours per band, an
 * hourly bar chart, and why it peaked (full breakdown, or top factors for
 * compact days). Used for history and for looked-up days.
 */
function renderDayRecord(panel, d, tz, { note = '', onClose = () => {} } = {}) {
  panel.textContent = '';
  const e = d.entry;
  const close = h('button', { type: 'button', class: 'day-close', 'aria-label': 'Close' }, '×');
  close.addEventListener('click', () => { panel.hidden = true; onClose(); });
  const lowBand = BANDS.find((b) => b.key === e.low.band) || BANDS[0];
  panel.append(h('div', { class: 'day-head' },
    h('div', {},
      h('div', { class: 'day-title' }, `${d.longLabel}: ${shown(e.peak.score)} `,
        h('span', { class: `band-label band-${d.bandKey}` }, h('span', { class: 'swatch' }), h('span', { class: 'txt' }, d.bandLabel))),
      h('div', { class: 'muted' }, `Peak ${shown(e.peak.score)} at ${d.peakAt}${d.avg != null ? ` · day average ${shown(d.avg)} (${dayBandFor(d.avg).dayLabel})` : ''} · low ${shown(e.low.score)} (${lowBand.label}) at ${d.lowAt}`)),
    close));
  const split = BANDS.filter((b) => e.counts?.[b.key]).reverse().map((b) => `${b.label} ${e.counts[b.key]} h`).join(' · ');
  if (split) panel.append(h('p', { class: 'day-split' }, `${split}.`));
  const avg = explainDayAverage(entryScores(e));
  if (avg) panel.append(dayAverageLine(avg));
  if (e.alerts?.length) {
    const span = (a) => `${timeFmt(Date.parse(a.onset), tz, { hour: 'numeric', minute: '2-digit' })}–${timeFmt(Date.parse(a.ends), tz, { hour: 'numeric', minute: '2-digit' })}`;
    panel.append(h('p', { class: 'day-alerts' }, h('strong', {}, 'NWS alerts that day: '),
      e.alerts.map((a) => `${a.event} ${span(a)}${alertExclusion(a) ? ' (doesn\'t affect the score)' : ''}`).join(' · ')));
  }
  if (e.reports?.length) {
    const what = (rp) => `${rp.typetext.toLowerCase().replace('tstm', 'thunderstorm').replace('wnd', 'wind').replace('gst', 'gust').replace('dmg', 'damage')}`
      + `${rp.magnitude != null ? ` ${rp.magnitude}` : ''}${rp.ef != null ? ` (EF${rp.ef})` : ''}`;
    panel.append(h('p', { class: 'day-alerts' }, h('strong', {}, 'Storm reports within 15 mi: '),
      e.reports.map((rp) => `${timeFmt(rp.t, tz, { hour: 'numeric', minute: '2-digit' })} ${what(rp)}, ${fmt(rp.distanceMi, 0)} mi ${rp.dir}`).join(' · ')));
  }
  if (e.peak.floor) panel.append(h('p', { class: 'day-alerts' }, e.peak.floor.lifted != null
    ? `The peak was raised to ${fmt(e.peak.floor.lifted, 1)} by the ${e.peak.floor.event}: minimum ${e.peak.floor.floor} + ¼ of the weather's ${fmt(e.peak.raw, 1)}.`
    : `The peak was raised to ${e.peak.floor.floor} by the ${e.peak.floor.event} (weather alone: ${fmt(e.peak.raw, 1)}).`));
  if (note) panel.append(h('p', { class: 'lookup-note' }, note));

  // Hour by hour (tap a bar for its score and top factors).
  const items = hourlyItems(d, tz);
  if (items.length) {
    const host = h('div', { class: 'chart day-hours', 'aria-label': `Impact Score hour by hour on ${d.longLabel}` });
    const tip = h('div', { class: 'chart-tip', role: 'tooltip', hidden: true });
    panel.append(host, tip);
    panel.hidden = false; // must be laid out before the chart measures itself
    renderChart(host, tip, items);
  }
  if (e.peak.factors) {
    appendBreakdown(panel, { factors: e.peak.factors, raw: e.peak.raw ?? e.peak.score, score: e.peak.score, floor: e.peak.floor || null, heading: `Why ${shown(e.peak.score)} at ${d.peakAt}`, scope: `past:${d.longLabel}` });
  } else {
    panel.append(h('h3', {}, `Biggest factors at ${d.peakAt}`));
    panel.append(h('ul', { class: 'rows' }, d.top.map((f) => h('li', { class: 'row' },
      h('div', { class: 'row-top' }, h('span', { class: 'row-name' }, f.label), h('span', { class: 'row-pts' }, fmt(f.points, 1)))))));
    panel.append(h('p', { class: 'note' }, `Days older than the newest ${HISTORY_FULL_DAYS} keep only their top factors, to leave room for years of history.`));
  }
  const mine = mineSection(d, tz, panel);
  if (mine) panel.append(mine);
  panel.hidden = false;
}

/* ------------------------------------------------------------------ */
/* At your place: what you saw on a past day                           */
/* ------------------------------------------------------------------ */
const hourName = (hr) => timeFmt(Date.UTC(2000, 0, 1, hr), 'UTC', { hour: 'numeric' });

function todayKeyIn(tz) {
  const p = localParts(Date.now(), tz);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}
function daysAgo(day, tz) {
  const [y, m, d] = todayKeyIn(tz).split('-').map(Number), [y2, m2, d2] = day.split('-').map(Number);
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(y2, m2 - 1, d2)) / 86400e3);
}

/**
 * The "At your place" part of a past day's panel: what you entered (if any)
 * and a small form to add, change or remove it. Saving rescores the day.
 */
function mineSection(d, tz, panel) {
  const r = state.report;
  if (!r || !d.day || d.day >= todayKeyIn(tz)) return null;
  const { lat, lon } = r.location;
  const saved = readMine(lat, lon)[d.day] || null;
  const counted = d.entry.mine;
  const box = h('section', { class: 'mine' }, h('h3', {}, 'At your place'));
  if (saved) {
    box.append(h('p', {}, h('strong', {}, 'You entered: '), `${describeMine(saved)}, ${hourName(saved.hour)}–${hourName((saved.hour + 1) % 24)}. `,
      counted ? 'The score uses it: for that hour, each thing you entered replaces what the station, the model, warnings and hail reports said about it.'
        : 'It isn\'t in this score yet; it will be once the day is rescored (that needs a connection).'));
  } else {
    box.append(h('p', { class: 'muted' }, 'Saw something the station and storm reports missed, like bigger hail or a stronger gust? Enter it and the day is rescored with it.'));
  }
  const status = h('p', { class: 'mine-status', role: 'status' });
  const open = h('button', { type: 'button', class: 'text-btn' }, saved ? 'Change' : 'Add what happened at your place');
  const remove = saved ? h('button', { type: 'button', class: 'text-btn subtle' }, 'Remove') : null;

  const defHour = saved?.hour ?? localParts(d.entry.peak.t, tz).h;
  const hourSel = h('select', { name: 'hour' }, Array.from({ length: 24 }, (_, i) => {
    const o = h('option', { value: String(i) }, `${hourName(i)}–${hourName((i + 1) % 24)}`);
    if (i === defHour) o.selected = true;
    return o;
  }));
  const inputs = {};
  const rows = MINE_FIELDS.map((f) => {
    inputs[f.key] = h('input', { type: 'number', inputmode: 'decimal', min: '0', max: String(f.max), step: 'any', name: f.key, placeholder: '—' });
    if (saved?.[f.key] != null) inputs[f.key].value = String(saved[f.key]);
    return h('label', { class: 'mine-row' }, h('span', { class: 'mine-label' }, f.label), h('span', { class: 'mine-in' }, inputs[f.key], h('span', { class: 'unit' }, f.unit)));
  });
  const form = h('form', { class: 'mine-form', hidden: true },
    h('label', { class: 'mine-row' }, h('span', { class: 'mine-label' }, 'When (the worst hour)'), hourSel),
    ...rows,
    h('p', { class: 'note' }, 'Leave a box empty to keep what the station, the archive, warnings and reports say. 0 counts: 0 in of hail means none fell here.'),
    h('div', { class: 'mine-actions' },
      h('button', { type: 'submit', class: 'text-btn' }, 'Save and rescore'),
      h('button', { type: 'button', class: 'text-btn subtle', 'data-cancel': '1' }, 'Cancel')));
  open.addEventListener('click', () => { form.hidden = false; open.hidden = true; if (remove) remove.hidden = true; });
  form.querySelector('[data-cancel]').addEventListener('click', () => { form.hidden = true; open.hidden = false; if (remove) remove.hidden = false; status.textContent = ''; });
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const raw = { hour: hourSel.value };
    for (const f of MINE_FIELDS) {
      const v = inputs[f.key].value.trim();
      if (v !== '' && !(Number(v) >= 0 && Number(v) <= f.max)) { status.textContent = `${f.label} must be between 0 and ${f.max} ${f.unit}.`; return; }
      raw[f.key] = v;
    }
    const entry = cleanMine(raw);
    if (!entry) { status.textContent = 'Fill in at least one box (0 counts).'; return; }
    writeMine(lat, lon, d.day, entry);
    await rescoreDay(d.day, panel, status, form);
  });
  if (remove) remove.addEventListener('click', async () => {
    writeMine(lat, lon, d.day, null);
    await rescoreDay(d.day, panel, status, box);
  });
  box.append(h('div', { class: 'mine-actions' }, open, remove), form, status);
  return box;
}

/**
 * Score a past day again after its entry changed, then show it where it was
 * open. Recent days (up to 92 days back) are rebuilt by a refresh, as history
 * is; older ones come from the archive, as a looked-up day does.
 */
async function rescoreDay(day, panel, status, busyEl) {
  const r = state.report;
  const { lat, lon, timeZone: tz } = r.location;
  busyEl.querySelectorAll('button, input, select').forEach((x) => { x.disabled = true; });
  status.textContent = 'Rescoring this day with what you entered…';
  try {
    saveLookup(r, day, null);
    const ago = daysAgo(day, tz);
    if (ago <= 92) {
      localStorage.setItem(redoKey(lat, lon), String(Math.max(ago + 1, redoDays(lat, lon))));
      while (state.loading) await new Promise((res) => setTimeout(res, 300));
      await refresh();
      if (redoDays(lat, lon)) throw new Error(navigator.onLine === false ? 'you are offline' : 'the weather services didn\'t answer');
    } else {
      const entry = await scoreArchiveDay(day);
      if (!entry) throw new Error('the archive has no data for that day');
      saveLookup(state.report, day, entry);
      if (historyAll.some((x) => x.day === day)) {
        mergeHistory({ location: state.report.location, history: [entry] });
        historyMergedFor = null;
        renderHistory(state.report);
      }
    }
    if (panel.id === 'lookup-result') await lookUpDay(day); // the history panel redraws itself
  } catch (err) {
    busyEl.querySelectorAll('button, input, select').forEach((x) => { x.disabled = false; });
    status.textContent = `Saved on this phone, but the day couldn't be rescored yet (${err.message}). Try again when you're online.`;
  }
}

/* ------------------------------------------------------------------ */
/* Look up a day                                                       */
/* ------------------------------------------------------------------ */
const LOOKUP_CACHE_MAX = 40;
const lookupKey = (lat, lon) => `wi-lookup-v20:${lat.toFixed(1)},${lon.toFixed(1)}`; // v13: measured air quality (AirNow); v14: wind on speed²; v15: confirmed hail; v16: wind by speed below the warning level, wind-driven rain; v17: light-wind onsets; v18: 3-hour blizzard rule; v19: rain/snow mix split; v20: measured snow totals

function lookupMessage(text) {
  const panel = $('lookup-result');
  panel.textContent = '';
  const close = h('button', { type: 'button', class: 'day-close', 'aria-label': 'Close' }, '×');
  close.addEventListener('click', () => { panel.hidden = true; });
  panel.append(h('div', { class: 'day-head' }, h('p', { class: 'lookup-msg' }, text), close));
  panel.hidden = false;
}

/**
 * Look up one date:
 *  - today and the next 7 days → that day in the 7-day outlook (its "why" panel);
 *  - a day saved on this phone → its saved record;
 *  - any other past date (1940 → about 5 days ago) → rebuilt from the ERA5
 *    weather archive and scored with the same formula (no visibility; air
 *    quality only from about 2022). Looked-up days are cached, not added to history.
 */
async function lookUpDay(day) {
  const r = state.report;
  if (!r || !day) return;
  const tz = r.location.timeZone;
  const today = localParts(Date.now(), tz);
  const todayKey = `${today.y}-${String(today.m).padStart(2, '0')}-${String(today.d).padStart(2, '0')}`;

  const items = lastChartItems || [];
  const g = items.length ? groupDays(items).find((x) => x.day === day) : null;
  if (g) {
    $('lookup-result').hidden = true;
    openDay = g.day;
    renderDays(items, r);
    $('day-detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (chartApi) chartApi.show(g.peak);
    return;
  }
  if (day > todayKey) { lookupMessage('Forecasts only reach 7 days ahead. Pick a date up to a week from today, or any past date.'); return; }
  if (day < '1940-01-01') { lookupMessage('The weather archive starts on January 1, 1940.'); return; }

  const saved = historyAll.find((x) => x.day === day);
  if (saved) {
    renderDayRecord($('lookup-result'), saved, tz, { note: 'Saved on this phone.' });
    return;
  }

  const show = (entry) => {
    renderDayRecord($('lookup-result'), historyItem(entry, tz), tz, { note: entry.note || 'Rebuilt from the ERA5 weather archive.' });
  };
  const cache = readLookups(r);
  if (cache[day]) { show(cache[day]); return; }

  lookupMessage(`Looking up ${timeFmt(Date.parse(`${day}T12:00:00Z`), 'UTC', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}…`);
  try {
    const entry = await scoreArchiveDay(day);
    if (!entry) {
      lookupMessage('No archive data for that day yet. The archive runs about 5 days behind; recent days appear in your history instead.');
      return;
    }
    saveLookup(r, day, entry);
    show(entry);
  } catch (err) {
    lookupMessage(navigator.onLine === false ? 'You are offline. Looking up a day that isn\'t saved needs a connection.' : `Couldn't look that day up: ${err.message}`);
  }
}

function readLookups(r) {
  try { return JSON.parse(localStorage.getItem(lookupKey(r.location.lat, r.location.lon)) || '{}'); } catch { return {}; }
}
/** Keep a looked-up day (or drop it, with entry null), at most LOOKUP_CACHE_MAX days. */
function saveLookup(r, day, entry) {
  const cache = readLookups(r);
  if (entry) cache[day] = entry; else delete cache[day];
  const keys = Object.keys(cache);
  for (const k of keys.slice(0, Math.max(0, keys.length - LOOKUP_CACHE_MAX))) delete cache[k];
  try { localStorage.setItem(lookupKey(r.location.lat, r.location.lon), JSON.stringify(cache)); } catch { /* full: still show it */ }
}

/**
 * One past day from the ERA5 archive, station records, past alerts and storm
 * reports, scored with the same formula and with what you entered for it.
 * Null when the archive has no data for the day yet.
 */
async function scoreArchiveDay(day) {
  const r = state.report;
  const tz = r.location.timeZone;
  const stationId = r.location.nearestStation || r.location.station?.id || null;
  const snap = await loadArchiveDay({ lat: r.location.lat, lon: r.location.lon, day, stationId, state: r.location.state, aqPrefixes: r.location.aqPrefixes || [], getJSON: makeGetJSON() });
  snap.mine = readMine(r.location.lat, r.location.lon);
  const reason = (key) => (key === 'visibility' ? 'The weather archive has no visibility.'
    : key === 'airQuality' ? 'No air-quality record for that date (AirNow monitors from late 2018; the air-quality model from about 2022).'
      : key === 'uv' ? 'No UV record for that date (records start around 2022).'
      : 'No record for this hour.');
  const entry = scoreDays(snap, snap.timeZone || tz, snap.om.times[0], snap.om.times[snap.om.times.length - 1] + HOUR, { reason })
    .find((x) => x.day === day);
  if (!entry) return null;
  for (const f of entry.peak.factors) if (f.source) f.source = f.source.replaceAll('Open-Meteo model', 'ERA5 weather archive');
  const parts = [];
  parts.push(entry.measuredHours
    ? `Measured at station ${stationId} for ${entry.measuredHours} of ${entry.hours} hours; the ERA5 weather archive fills in the rest.`
    : `No station measurements${snap.errors.pastObs ? ` (${snap.errors.pastObs})` : ' for that date'}; rebuilt from the ERA5 weather archive (a model of past weather, which can miss small storms).`);
  parts.push(snap.pastAlerts ? 'NWS alerts and storm reports from the Iowa Environmental Mesonet archive (records from the mid-2000s).' : `Past NWS alerts unavailable${snap.errors.pastAlerts ? ` (${snap.errors.pastAlerts})` : ''}.`);
  if (!snap.stormReports) parts.push(`Storm reports unavailable${snap.errors.stormReports ? ` (${snap.errors.stormReports})` : ''}.`);
  const aqDay = snap.aqDaily?.get(day);
  if (aqDay) parts.push(`Air quality measured by AirNow monitors: the day's AQI was ${aqDay.aqi} at ${aqDay.site}, ${Math.round(aqDay.distanceMi)} mi (${aqDay.pollutant}).`);
  else {
    const why = snap.aqDaily ? 'No AirNow monitor reported within 50 mi that day' : 'No AirNow record for that date (they start in late 2018)';
    parts.push(snap.errors.aq ? `${why}, and no air-quality model record either.` : `${why}, so air quality is the model's, which can badly undersell wildfire smoke.`);
  }
  entry.note = parts.join(' ');
  return entry;
}

function wireLookup() {
  const input = $('lookup-date');
  $('lookup').addEventListener('submit', (e) => { e.preventDefault(); lookUpDay(input.value); });
}

/** The date picker's range: the archive's first day to the end of the 7-day outlook. */
function updateLookupRange(r) {
  const p = localParts(Date.now() + 7 * 86400e3, r.location.timeZone);
  $('lookup-date').max = `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

/** Every saved day as a spreadsheet file (shared on phones, downloaded on computers). */
async function exportHistoryCsv() {
  const r = state.report;
  if (!r || !historyAll.length) return;
  const tz = r.location.timeZone;
  const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const timeOf = (t) => timeFmt(t, tz, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const rows = [['date', 'peak', 'peak_band', 'peak_time', 'day_average', 'day_average_band', 'low', 'low_band', 'low_time',
    ...BANDS.map((b) => `hours_${b.key}`), 'top_factors_at_peak'].join(',')];
  for (const d of historyAll) {
    const e = d.entry;
    const lowBand = BANDS.find((b) => b.key === e.low.band)?.label || '';
    rows.push([e.day, fmt(e.peak.score, 1), d.bandLabel, timeOf(e.peak.t),
      d.avg != null ? fmt(d.avg, 1) : '', d.avg != null ? dayBandFor(d.avg).dayLabel : '', fmt(e.low.score, 1), lowBand, timeOf(e.low.t),
      ...BANDS.map((b) => e.counts?.[b.key] || 0),
      q(d.top.map((f) => `${f.label} ${fmt(f.points, 1)}`).join('; '))].join(','));
  }
  const name = `weather-intensity-history-${historyAll[0].day}-to-${historyAll[historyAll.length - 1].day}.csv`;
  const file = new File([rows.join('\n') + '\n'], name, { type: 'text/csv' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'Weather Intensity history' }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = h('a', { href: URL.createObjectURL(file), download: name });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

function renderData(r) {
  const ul = $('sources');
  ul.textContent = '';
  for (const s of r.sources) {
    ul.append(h('li', { class: s.ok ? 'ok' : 'fail' }, h('span', { class: 'dot' }),
      h('span', {}, s.name, s.key === 'obs' && s.ok && r.location.station ? ` (${r.location.station.id})` : '',
        s.ok ? '' : h('span', { class: 'err' }, ` — failed: ${s.error}`))));
  }
  const miss = $('missing');
  miss.textContent = '';
  const m = r.impact.factors.filter((f) => f.missing && !f.combo);
  if (m.length) {
    miss.append(h('p', {}, h('strong', {}, 'Missing right now: '), m.map((f) => f.label).join(', '), '. These count as 0 until data returns.'));
  } else {
    miss.append(h('p', {}, `All ${r.impact.factors.length} Impact factors have data.`));
  }
  const loc = r.location;
  miss.append(h('p', { class: 'muted' },
    `Location: ${loc.lat.toFixed(4)}, ${loc.lon.toFixed(4)} · ${loc.source === 'gps' ? `GPS ±${Math.round(loc.accuracy || 0)} m` : 'fallback point'}`,
    loc.office ? ` · NWS ${loc.office}` : ''));
}

/* ------------------------------------------------------------------ */
/* Interaction                                                         */
/* ------------------------------------------------------------------ */
function wireToggle(btnId, panelId) {
  const btn = $(btnId), panel = $(panelId);
  btn.addEventListener('click', () => {
    const open = btn.getAttribute('aria-expanded') !== 'true';
    btn.setAttribute('aria-expanded', String(open));
    panel.hidden = !open;
    btn.querySelector('.tap-hint').textContent = open ? 'Hide the math' : 'Show the math';
  });
}

function wirePullToRefresh() {
  const ptr = $('ptr');
  const text = ptr.querySelector('.ptr-text');
  const THRESHOLD = 70;
  let startY = null, dist = 0;
  window.addEventListener('touchstart', (e) => {
    if (window.scrollY > 0 || state.loading || fsOpen || e.touches.length !== 1) { startY = null; return; }
    startY = e.touches[0].clientY; dist = 0;
    ptr.classList.add('dragging');
  }, { passive: true });
  window.addEventListener('touchmove', (e) => {
    if (startY == null) return;
    dist = Math.max(0, (e.touches[0].clientY - startY) * 0.5);
    if (dist > 0 && window.scrollY <= 0) {
      ptr.style.transform = `translateY(${Math.min(dist, 110)}px)`;
      ptr.classList.toggle('ready', dist >= THRESHOLD);
      text.textContent = dist >= THRESHOLD ? 'Release to refresh' : 'Pull to refresh';
    }
  }, { passive: true });
  const end = () => {
    if (startY == null) return;
    ptr.classList.remove('dragging', 'ready');
    if (dist >= THRESHOLD) {
      text.textContent = 'Refreshing…';
      ptr.style.transform = 'translateY(64px)';
      refresh().finally(() => { ptr.style.transform = ''; text.textContent = 'Pull to refresh'; });
    } else {
      ptr.style.transform = '';
    }
    startY = null; dist = 0;
  };
  window.addEventListener('touchend', end);
  window.addEventListener('touchcancel', end);
}

function renderLegend() {
  const ul = $('legend');
  ul.textContent = '';
  BANDS.forEach((b, i) => ul.append(h('li', { class: `band-${b.key}` }, h('span', { class: 'swatch' }), `${b.label} ${bandRange(i)}`)));
  // Day averages have their own scale (the band names at half the hourly numbers): its key
  // sits under the 7-day tiles (the dot beside "avg") and under the history bars.
  const half = (v) => String(v / DAY_AVERAGE_SCALE);
  for (const id of ['day-legend', 'history-day-legend']) {
    const dl = $(id);
    dl.textContent = '';
    BANDS.forEach((b, i) => {
      const next = BANDS[i + 1];
      dl.append(h('li', { class: `band-${b.key}` }, h('span', { class: 'swatch' }), `${b.label} day ${next ? `${half(b.min)}–${half(next.min)}` : `${half(b.min)}+`}`));
    });
    if (id === 'history-day-legend') dl.append(h('li', {}, h('span', { class: 'peak-key' }), 'Peak hour (on the hourly scale)'));
  }
}

/* ------------------------------------------------------------------ */
/* App version                                                         */
/* ------------------------------------------------------------------ */
let updateNoteText = '';
let updateNoteUntil = 0;
/** "Updated to version N" for the first 20 s after a new version first runs on this phone. */
function updateNote() {
  return Date.now() < updateNoteUntil ? updateNoteText : '';
}

function initVersion() {
  const released = new Date(`${RELEASED}T12:00:00Z`).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
  $('app-version').textContent = `Version ${APP_VERSION} · released ${released}`;
  let previous = null;
  try { previous = localStorage.getItem(LS_VERSION); localStorage.setItem(LS_VERSION, String(APP_VERSION)); } catch { /* private mode */ }
  if (previous && Number(previous) !== APP_VERSION) {
    updateNoteText = `App updated to version ${APP_VERSION} (was ${previous}).`;
    updateNoteUntil = Date.now() + 20e3;
  }
}

function wireFullscreen() {
  $('outlook-expand').addEventListener('click', (e) => openFullscreen('outlook', e.currentTarget));
  $('history-expand').addEventListener('click', (e) => openFullscreen('history', e.currentTarget));
  $('history-export').addEventListener('click', exportHistoryCsv);
  wireLookup();
  wirePinch();
  $('fs-close').addEventListener('click', () => closeFullscreen());
  window.addEventListener('popstate', () => closeFullscreen({ fromHistory: true })); // phone back button
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && fsOpen) closeFullscreen(); });
  document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && fsOpen) closeFullscreen(); });
  // Rotating the phone re-lays out the chart for the new shape.
  // Rotation resizes the chart area; the ResizeObserver in the full-screen code redraws it.
}

/* ------------------------------------------------------------------ */
/* Car mode: a big, glanceable screen for a phone on the dashboard     */
/* ------------------------------------------------------------------ */
const LS_CAR_VOICE = 'wi-car-voice';
const CAR_REFRESH_MS = 5 * 60e3;
let carOpen = false;
let carTimer = 0;
let carWake = null;
let carLast = null;      // the last summary shown, to announce changes
let carLastTry = 0;      // last refresh car mode started (also when it failed)
let carOpener = null;

function carVoiceOn() {
  try { return localStorage.getItem(LS_CAR_VOICE) !== 'off'; } catch { return true; }
}

function speak(text) {
  if (!('speechSynthesis' in window)) return;
  try {
    speechSynthesis.cancel();
    speechSynthesis.speak(new SpeechSynthesisUtterance(text));
  } catch { /* no voice available */ }
}

const carTime = (tz) => (t) => timeFmt(t, tz, { hour: 'numeric', minute: '2-digit' }).replace(':00', '');

/** Ask the phone to keep the screen on while car mode is open; say how to otherwise. */
async function keepScreenOn() {
  if (!carOpen || document.visibilityState !== 'visible') return;
  try {
    if (!carWake || carWake.released) carWake = await navigator.wakeLock.request('screen');
    $('car-awake').hidden = true;
  } catch {
    $('car-awake').hidden = false;
  }
}

function renderCar(r, { live = true, announce = true } = {}) {
  const s = carSummary(r);
  const tz = r.location.timeZone;
  const car = $('car');
  car.className = `car band-${s.band.key}`;
  $('car-place').textContent = r.location.source === 'fallback' ? `${r.location.label} (fallback location)` : r.location.label;
  const age = Date.now() - r.generatedAt;
  const tooOld = age > 15 * 60e3;
  const upd = $('car-updated');
  upd.textContent = tooOld ? `Not updated since ${timeFmt(r.generatedAt, tz)} (${agoText(r.generatedAt)})`
    : !live ? `Can't update right now · last update ${timeFmt(r.generatedAt, tz)}`
      : `Updated ${timeFmt(r.generatedAt, tz)}`;
  upd.classList.toggle('old', tooOld || !live);

  const v = $('car-value');
  v.textContent = String(shown(s.score));
  v.dataset.digits = String(Math.min(4, v.textContent.length));
  $('car-band').textContent = s.band.label;
  $('car-why').textContent = s.raisedBy
    ? `Raised by the ${s.raisedBy}`
    : s.mostly.length && s.score >= 1 ? `Mostly ${s.mostly.map(lowerFirst).join(' and ')}` : 'Nothing much going on';

  const al = $('car-alert');
  if (s.alert) {
    al.hidden = false;
    al.className = `car-alert band-${s.alert.band}`;
    al.textContent = '';
    al.append(h('span', { class: 'car-alert-event' }, s.alert.event),
      h('span', { class: 'car-alert-until' }, s.alert.ends ? `until ${timeFmt(Date.parse(s.alert.ends), tz, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : 'until further notice'));
  } else {
    al.hidden = true;
  }

  // Next hours: big numbers over bars on the same 0–100+ scale as the app.
  const next = $('car-next');
  next.textContent = '';
  const top = Math.max(100, ...s.next.map((x) => x.score));
  const hourLabel = (t) => timeFmt(t, tz, { hour: 'numeric' }).replace(/\s?([AP])M/i, (_, x) => x.toLowerCase());
  for (const x of s.next) {
    next.append(h('div', { class: `car-hr band-${x.band}` },
      h('span', { class: 'n' }, String(shown(x.score))),
      h('span', { class: 'b', style: `height:${Math.max(3, (x.score / top) * 100)}%` }),
      h('span', { class: 'l' }, hourLabel(x.t))));
  }
  next.setAttribute('aria-label', `Next hours: ${s.next.map((x) => `${hourLabel(x.t)} ${shown(x.score)}`).join(', ')}`);
  $('car-peak').textContent = s.peak ? `Peak ${shown(s.peak.score)} at ${hourLabel(s.peak.t)}` : '';

  const on = carVoiceOn();
  $('car-voice').textContent = `Spoken alerts: ${on ? 'on' : 'off'}`;
  $('car-voice').setAttribute('aria-pressed', String(on));
  if (announce && on && worthAnnouncing(carLast, s)) speak(carSentence(s, carTime(tz)));
  carLast = s;
}

function openCar({ speakNow = true } = {}) {
  if (carOpen) return;
  carOpen = true;
  carOpener = document.activeElement;
  carLast = null;
  const car = $('car');
  car.hidden = false;
  document.body.classList.add('car-open');
  history.pushState({ wiCar: true }, '');
  if (car.requestFullscreen && !document.fullscreenElement) car.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
  if (state.report) {
    renderCar(state.report, { live: state.live, announce: false });
    if (speakNow && carVoiceOn()) speak(carSentence(carLast, carTime(state.report.location.timeZone)));
  }
  keepScreenOn();
  clearInterval(carTimer);
  carTimer = setInterval(() => {
    if (document.visibilityState !== 'visible' || state.loading) return;
    if (Date.now() - Math.max(state.lastRefresh, carLastTry) > CAR_REFRESH_MS) { carLastTry = Date.now(); refresh(); }
    else if (state.report) renderCar(state.report, { live: state.live, announce: false }); // keeps "updated" current
  }, 30e3);
  if (Date.now() - state.lastRefresh > 60e3 && !state.loading) { carLastTry = Date.now(); refresh(); }
  $('car-close').focus();
}

function closeCar({ fromHistory = false } = {}) {
  if (!carOpen) return;
  carOpen = false;
  clearInterval(carTimer);
  $('car').hidden = true;
  document.body.classList.remove('car-open');
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  try { carWake?.release(); } catch { /* already released */ }
  carWake = null;
  try { speechSynthesis.cancel(); } catch { /* no speech */ }
  if (!fromHistory && history.state?.wiCar) history.back();
  carOpener?.focus?.();
}

function wireCar() {
  $('car-open').addEventListener('click', () => openCar());
  $('car-close').addEventListener('click', () => closeCar());
  $('car-say').addEventListener('click', () => {
    if (carLast && state.report) speak(carSentence(carLast, carTime(state.report.location.timeZone)));
  });
  $('car-voice').addEventListener('click', () => {
    const on = !carVoiceOn();
    try { localStorage.setItem(LS_CAR_VOICE, on ? 'on' : 'off'); } catch { /* not saved */ }
    if (!on) { try { speechSynthesis.cancel(); } catch { /* no speech */ } }
    if (state.report) renderCar(state.report, { live: state.live, announce: false });
  });
  window.addEventListener('popstate', () => closeCar({ fromHistory: true }));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && carOpen) closeCar(); });
  document.addEventListener('visibilitychange', () => { if (carOpen) keepScreenOn(); });
}

function init() {
  initVersion();
  // The ensemble cache moved to IndexedDB; free the old localStorage copy.
  try { Object.keys(localStorage).filter((k) => k.startsWith('wi-ens-v1:')).forEach((k) => localStorage.removeItem(k)); } catch { /* ignore */ }
  // Ask the browser to keep this app's saved data (history) instead of clearing it when space runs low.
  navigator.storage?.persist?.().catch(() => {});
  renderLegend();
  wireFullscreen();
  wireCar();
  wireToggle('impact-toggle', 'impact-detail');
  wireToggle('anomaly-toggle', 'anomaly-detail');
  wirePullToRefresh();
  $('refresh').addEventListener('click', () => refresh());
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('#chart') && !e.target.closest('#days') && !e.target.closest('#day-detail') && chartApi) chartApi.hide();
    if (!e.target.closest('#history-chart') && historyApi) historyApi.hide();
  });
  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (lastChartItems) drawChart(lastChartItems);
      if (historyDays.length && state.report && !fsOpen) renderHistory(state.report);
    }, 150);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - state.lastRefresh > STALE_AFTER_MS) refresh();
  });
  window.addEventListener('online', () => refresh());

  // Open instantly: draw the last saved result, then refresh.
  const cached = loadCached();
  if (cached && cached.version === 1) {
    state.report = cached;
    render(cached, { live: false });
    showBanner([updateNote(), navigator.onLine === false ? `Offline — showing the last result, from ${agoText(cached.generatedAt)}.` : ''].filter(Boolean).join(' '));
    setStatus(`Updating… (showing ${agoText(cached.generatedAt)})`);
  }
  refresh();
  // The Android home-screen shortcut opens straight into car mode.
  if (location.hash === '#car') {
    history.replaceState(null, '', location.pathname + location.search);
    openCar({ speakNow: false });
  }

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    // When a new version of the app takes over this page, reload once so the
    // update shows on this open rather than the next. Skipped on the very
    // first install, when there was no older version to replace.
    const hadController = !!navigator.serviceWorker.controller;
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloading) return;
      reloading = true;
      location.reload();
    });
    navigator.serviceWorker.register('sw.js')
      .then((reg) => { swRegistration = reg; })
      .catch(() => { /* app still works online */ });
  }
}

// Home-screen apps resumed from the background don't reload, so ask for a
// newer version whenever the app comes back into view (at most every 5 min).
let swRegistration = null;
let lastUpdateCheck = Date.now();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !swRegistration) return;
  if (Date.now() - lastUpdateCheck < 5 * 60e3) return;
  lastUpdateCheck = Date.now();
  swRegistration.update().catch(() => { /* offline: try next time */ });
});

init();

// Exposed for debugging in the browser console.
window.__wi = { state, refresh, render, localParts };
