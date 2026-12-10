// Raise the app version for a new release: updates APP_VERSION and RELEASED in
// js/version.js and the cache name in sw.js together, so installed copies
// download the release and the screen shows the new number.
//   npm run bump        → next number, today's date
//   npm run bump -- 12  → set version 12
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const versionFile = path.join(root, 'js', 'version.js');
const swFile = path.join(root, 'sw.js');

let v = fs.readFileSync(versionFile, 'utf8');
const current = Number(/APP_VERSION = (\d+);/.exec(v)?.[1]);
if (!Number.isInteger(current)) throw new Error('APP_VERSION not found in js/version.js');
const next = process.argv[2] ? Number(process.argv[2]) : current + 1;
if (!Number.isInteger(next) || next <= current) throw new Error(`new version must be a whole number above ${current}`);

const d = new Date();
const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
v = v.replace(/APP_VERSION = \d+;/, `APP_VERSION = ${next};`).replace(/RELEASED = '[^']*';/, `RELEASED = '${today}';`);
fs.writeFileSync(versionFile, v);

const sw = fs.readFileSync(swFile, 'utf8');
if (!/const VERSION = 'wi-shell-v\d+';/.test(sw)) throw new Error('VERSION not found in sw.js');
fs.writeFileSync(swFile, sw.replace(/const VERSION = 'wi-shell-v\d+';/, `const VERSION = 'wi-shell-v${next}';`));

console.log(`Version ${current} → ${next} (released ${today})`);
