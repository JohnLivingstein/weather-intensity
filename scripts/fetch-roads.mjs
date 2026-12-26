#!/usr/bin/env node
// Fetches Michigan road incidents and snowplow positions from MDOT's Mi Drive map
// and writes them as clean JSON (roads.json). MDOT's feeds send no CORS header, so
// a browser can't read them: a GitHub Actions job (.github/workflows/roads.yml)
// runs this every 10 minutes from November to April and publishes the file on the repository's `data` branch,
// where the app reads it from raw.githubusercontent.com.
//
//   node scripts/fetch-roads.mjs [out-file]   (default: roads.json)

import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const MIDRIVE = 'https://mdotjboss.state.mi.us/MiDrive';
const TZ = 'America/Detroit';

/** HTML to plain text: tags dropped, entities decoded, spaces squeezed. */
export function plain(html) {
  return String(html ?? '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
}

/** The "<strong>Label:</strong> value" pairs of a Mi Drive popup, keyed by label. */
export function fields(html) {
  const out = {};
  const re = /<strong>\s*([^<:]+?)\s*:\s*<\/strong>([\s\S]*?)(?=<strong>|$)/gi;
  let m;
  while ((m = re.exec(String(html ?? '')))) out[m[1].trim()] = plain(m[2]);
  return out;
}

/** UTC milliseconds of a wall-clock time in Michigan (Eastern time). */
export function easternToUtc(y, mo, d, h, mi) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  // Offset of Eastern time at that moment (−5 h or −4 h), read back through Intl.
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  }).formatToParts(guess).map((x) => [x.type, Number(x.value)]));
  const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return guess + (guess - shown);
}

/**
 * A Mi Drive time ("2:21 PM", or "12/14/2026, 2:38 PM") as UTC milliseconds.
 * A time with no date is today in Michigan, or yesterday if that would be in the future.
 */
export function parseTime(text, now = Date.now()) {
  const m = /(?:(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s*)?(\d{1,2}):(\d{2})\s*([AP]M)/i.exec(String(text ?? ''));
  if (!m) return null;
  let h = Number(m[4]) % 12;
  if (/p/i.test(m[6])) h += 12;
  const mi = Number(m[5]);
  if (m[3]) return easternToUtc(Number(m[3]), Number(m[1]), Number(m[2]), h, mi);
  const today = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: 'numeric', day: 'numeric' })
    .formatToParts(now).map((x) => [x.type, Number(x.value)]));
  let t = easternToUtc(today.year, today.month, today.day, h, mi);
  if (t > now + 15 * 60e3) t -= 24 * 3600e3;
  return t;
}

const round = (v, n = 5) => Math.round(v * 10 ** n) / 10 ** n;

/** One Mi Drive incident as { id, lat, lon, type, road, location, lanes, county, message, reportedAt }. */
export function parseIncident(x, now = Date.now()) {
  const f = fields(x.message);
  const reported = f.Reported ?? null;
  return {
    id: x.id, lat: round(x.latitude), lon: round(x.longitude),
    type: f['Event Type'] || plain(x.title).replace(/\s+on\s+.*$/i, '') || 'Incident',
    title: plain(x.title),
    location: f.Location || null,
    lanes: f['Lanes Blocked'] || null,
    county: f.County || null,
    message: f['Event Message'] ? f['Event Message'].slice(0, 240) : null,
    reportedAt: reported ? parseTime(reported, now) : null,
  };
}

/** One snowplow as { id, lat, lon, name, status, updatedAt }. */
export function parsePlow(x, now = Date.now()) {
  const msg = String(x.message ?? '');
  const status = plain(msg.split(/<br\s*\/?>|<div/i)[0]) || null;
  const f = fields(msg);
  return {
    id: x.id, lat: round(x.latitude), lon: round(x.longitude), name: plain(x.title) || null,
    status, updatedAt: f.Updated ? parseTime(f.Updated, now) : null,
  };
}

export async function fetchRoads({ fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  const get = async (path) => {
    const res = await fetchImpl(`${MIDRIVE}/${path}`, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    return res.json();
  };
  const [inc, plows] = await Promise.allSettled([get('incidents/AllForMap'), get('plows/AllForMap')]);
  if (inc.status === 'rejected' && plows.status === 'rejected') throw inc.reason;
  const ok = (r) => r.status === 'fulfilled' && Array.isArray(r.value);
  return {
    fetchedAt: now,
    source: 'MDOT Mi Drive (mdotjboss.state.mi.us/MiDrive)',
    incidents: ok(inc) ? inc.value.filter((x) => Number.isFinite(x.latitude) && Number.isFinite(x.longitude)).map((x) => parseIncident(x, now)) : null,
    plows: ok(plows) ? plows.value.filter((x) => Number.isFinite(x.latitude) && Number.isFinite(x.longitude)).map((x) => parsePlow(x, now)) : null,
    errors: [inc, plows].map((r, i) => (r.status === 'rejected' ? `${['incidents', 'plows'][i]}: ${r.reason?.message}` : null)).filter(Boolean),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const out = process.argv[2] || 'roads.json';
  const data = await fetchRoads();
  await writeFile(out, JSON.stringify(data));
  console.log(`${out}: ${data.incidents?.length ?? 'no'} incidents, ${data.plows?.length ?? 'no'} plows${data.errors.length ? ` (${data.errors.join('; ')})` : ''}`);
}
