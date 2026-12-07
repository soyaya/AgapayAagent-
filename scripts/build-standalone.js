// Builds dist/agapay-standalone.html: the whole app (UI + engine) in one file, no server needed.
// Requires esbuild (npm i -D esbuild, or set ESBUILD=/path/to/esbuild).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const winBin = path.join(root, 'node_modules/@esbuild/win32-x64/esbuild.exe'); // the .bin shim cannot be spawned directly on Windows
const esbuild = process.env.ESBUILD || (process.platform === 'win32' && fs.existsSync(winBin) ? winBin : path.join(root, 'node_modules/.bin/esbuild'));
const js = execFileSync(esbuild, [path.join(root, 'public/app.js'), '--bundle', '--format=iife', '--minify', '--target=es2020', '--charset=utf8'], { encoding: 'utf8', maxBuffer: 1e8 });
const css = fs.readFileSync(path.join(root, 'public/styles.css'), 'utf8');
const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agapay — Financial Operating System</title><style>${css}</style></head>
<body><div id="root"><div class="boot">Loading Agapay…</div></div>
<script>window.AGAPAY_STANDALONE = true;</script>
<script>${js.replace(/<\/script/gi, '<\\/script')}</script></body></html>`;
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
fs.writeFileSync(path.join(root, 'dist/agapay-standalone.html'), html);
console.log(`dist/agapay-standalone.html (${(html.length / 1024).toFixed(0)} KB)`);
