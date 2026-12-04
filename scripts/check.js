// Syntax-checks every JS file (catches the kind of broken build a bad edit produces).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const dirs = ['src', 'server', 'public', 'scripts', 'test'];
const files = [];
const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (p.endsWith('.js')) files.push(p); } };
dirs.forEach(walk);
let bad = 0;
for (const f of files) { try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); } catch (e) { bad++; console.error(`✗ ${f}\n${e.stderr}`); } }
console.log(`syntax check: ${files.length - bad}/${files.length} files OK`);
process.exit(bad ? 1 : 0);
