import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// app.js, chart.js and sw.js need a browser, so the other tests never load them.
// A syntax error there blanks the whole app; check every file parses.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = [...fs.readdirSync(path.join(root, 'js')).filter((f) => f.endsWith('.js')).map((f) => path.join(root, 'js', f)), path.join(root, 'sw.js')];

for (const f of files) {
  test(`parses: ${path.relative(root, f)}`, () => {
    assert.doesNotThrow(() => execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }));
  });
}
