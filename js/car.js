// Weather Intensity — car mode: what a driver needs at a glance, and the
// sentence read aloud. Pure functions (no DOM, no speech); app.js draws and
// speaks what these return.

import { alertFloor, alertExclusion, bandFor } from './scoring.js';

const HOUR = 3600e3;
const shown = (x) => Math.floor(x + 1e-9);

/** The alert in effect that sets the highest minimum; ignores alerts that don't affect the score. */
export function drivingAlert(alerts) {
  let best = null;
  for (const a of alerts || []) {
    if (!a.activeNow || alertExclusion(a)) continue;
    const floor = alertFloor(a).floor;
    if (floor > 0 && (!best || floor > best.floor)) best = { event: a.event, ends: a.ends || null, floor, band: bandFor(floor).key };
  }
  return best;
}

/**
 * Everything car mode shows: the score now and its band, the alert in
 * effect, the next `hours` hours with their peak, and the biggest factors.
 */
export function carSummary(r, { hours = 6, now = Date.now() } = {}) {
  const imp = r.impact;
  const next = (r.hourly || []).filter((x) => x.t > now - HOUR).slice(0, hours)
    .map((x) => ({ t: x.t, score: x.score, band: x.band }));
  const peak = next.reduce((a, b) => (!a || b.score > a.score ? b : a), null);
  const mostly = imp.factors.filter((f) => !f.missing && f.points >= 1).sort((a, b) => b.points - a.points)
    .slice(0, 2).map((f) => f.label);
  return {
    score: imp.score, band: imp.band, raw: imp.raw,
    raisedBy: imp.floorApplied ? imp.floor?.alert?.event || null : null,
    alert: drivingAlert(r.alerts), next, peak, mostly,
  };
}

/**
 * One to three short sentences to read aloud. timeText(ms) formats a time for
 * speech, e.g. "9:15 PM".
 */
export function carSentence(s, timeText) {
  const parts = [`Weather intensity ${shown(s.score)}, ${s.band.label}.`];
  if (s.alert) parts.push(`${s.alert.event}${s.alert.ends ? ` until ${timeText(Date.parse(s.alert.ends))}` : ''}.`);
  if (s.peak && shown(s.peak.score) >= shown(s.score) + 10) {
    parts.push(`Rising to ${shown(s.peak.score)}, ${bandFor(s.peak.score).label}, by ${timeText(s.peak.t)}.`);
  } else if (s.mostly.length && shown(s.score) >= 20) {
    parts.push(`Mostly ${s.mostly[0].toLowerCase()}.`);
  }
  return parts.join(' ');
}

/** Worth saying out loud: the band changed, or a different alert took effect. */
export function worthAnnouncing(prev, s) {
  if (!prev) return false;
  if (prev.band.key !== s.band.key) return true;
  return !!s.alert && (!prev.alert || prev.alert.event !== s.alert.event);
}
