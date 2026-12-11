import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_VERSION, RELEASED } from '../js/version.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');

test('the version on screen matches the service worker cache version', () => {
  const m = /const VERSION = 'wi-shell-v(\d+)';/.exec(sw);
  assert.ok(m, 'sw.js has a VERSION like wi-shell-v<number>');
  assert.equal(Number(m[1]), APP_VERSION, 'run `npm run bump` instead of editing one of them by hand');
  assert.ok(Number.isInteger(APP_VERSION) && APP_VERSION > 0);
  assert.match(RELEASED, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(!Number.isNaN(Date.parse(RELEASED)));
});

test('every file the app loads is in the offline file list', () => {
  const list = /const SHELL = \[([\s\S]*?)\];/.exec(sw)[1];
  const shell = new Set([...list.matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const needed = [
    'index.html', 'css/app.css', 'manifest.webmanifest',
    ...fs.readdirSync(path.join(root, 'js')).filter((f) => f.endsWith('.js')).map((f) => `js/${f}`),
  ];
  for (const f of needed) assert.ok(shell.has(f), `${f} is missing from SHELL in sw.js`);
});
