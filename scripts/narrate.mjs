#!/usr/bin/env node
// Adds a synthesized voice-over (Windows SAPI) to a recording made by record-final.mjs, timed to each step, and writes an MP4.
//   node scripts/narrate.mjs recordings/final-<timestamp>
// Requires ffmpeg + ffprobe on PATH. Replace the voice with your own recording any time: the lines are in VIDEO_SCRIPT.md.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
if (!dir) { console.error('usage: node scripts/narrate.mjs <recording dir>'); process.exit(1); }
const LINES = [
  "Agapay starts with the owner's plan. This is Okafor Distribution, where a company keeps its money, budgets and obligations in one place.",
  "Budgets say what money is for. Each one is set by the owner.",
  "Obligations come first. What must be paid is reserved before anything else.",
  "What remains is true surplus, and that is the only money recommended to the Treasury Agent.",
  "On Hedera, the agent works with that surplus. Protected funds are never touched.",
  "Eligible surplus is free funds, minus obligations, minus an operating reserve, with a ninety day forecast.",
  "The owner signs an on-chain mandate: spending caps, slippage under one percent, and an expiry date. The agent key can do nothing else.",
  "Now the agent decides. Deterministic checks first, then a paid opinion from a second agent, the Risk Sentinel, over x four oh two. The decision is hashed to Hedera Consensus Service.",
  "Asked to supply fifty thousand USDC, the control layer refuses, and names every failed check.",
  "Even forced on-chain, the vault contract itself reverts it, with a real transaction on HashScan. The guardrail lives in the contract, not in a prompt.",
  "Roles keep the team in their lanes. Chidi, the accountant, audits and reconciles.",
  "If he tries to order an on-chain action, the server says no.",
  "Bisi, in procurement, requests payments, but cannot run reviews or sign owner actions.",
  "The agent is public, with an ERC eight thousand one hundred and four identity and paid services.",
  "Without paying, a buyer gets four oh two: payment required.",
  "A person outside our team, with their own Hedera account and key, bought the report: twenty-five cents of USDC over x four oh two.",
  "And here is that payment on HashScan: a real Hedera transaction.",
  "The public books show external revenue from a paying customer, separate from our own builder purchases, and every expense the agent paid.",
  "Agapay starts with the owner's plan: budgets, vaults and obligations. Only true surplus ever reaches the agent, and every move it makes is enforced on-chain, audited on Hedera, and paid for by its own commerce. That foundation is what lets a saver's vault balance earn yield in the treasury, with the owner's plan protecting what they set aside. This is the treasury layer for savers and companies on Hedera."
];
const steps = fs.readFileSync(path.join(dir, 'STEPS.md'), 'utf8').split('\n').map((l) => /\[\s*(\d+)s\]\s+(\d+)\s/.exec(l)).filter(Boolean).map((m) => ({ end: +m[1], n: +m[2] }));
if (steps.length !== LINES.length) { console.error(`expected ${LINES.length} steps, found ${steps.length}`); process.exit(1); }
const webm = fs.readdirSync(dir).find((f) => f.endsWith('.webm')); if (!webm) { console.error('no .webm in ' + dir); process.exit(1); }
const tmp = path.join(dir, '_voice'); fs.mkdirSync(tmp, { recursive: true });
const ps = (script) => execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' });
const dur = (f) => parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f], { encoding: 'utf8' }));

const inputs = []; const delays = []; let endAt = 0;
steps.forEach((st, i) => {
  const start = (i === 0 ? 1 : steps[i - 1].end) + 0.4; const slot = st.end - start - 0.3;
  const wav = path.resolve(tmp, `${String(i + 1).padStart(2, '0')}.wav`);
  let rate = 0;
  for (; rate <= 4; rate++) {
    ps(`Add-Type -AssemblyName System.Speech; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.Rate=${rate}; $s.SetOutputToWaveFile('${wav.replace(/'/g, "''")}'); $s.Speak('${LINES[i].replace(/'/g, "''")}'); $s.Dispose()`);
    if (dur(wav) <= slot || i === steps.length - 1) break;
  }
  const d = dur(wav); console.log(`${String(i + 1).padStart(2)} start ${start.toFixed(1)}s slot ${slot.toFixed(1)}s voice ${d.toFixed(1)}s rate ${rate}${d > slot ? '  (OVERRUNS slot)' : ''}`);
  inputs.push(wav); delays.push(Math.round(start * 1000)); endAt = Math.max(endAt, start + d);
});
const args = ['-y', '-i', path.join(dir, webm), ...inputs.flatMap((f) => ['-i', f])];
const filter = inputs.map((_, i) => `[${i + 1}:a]adelay=${delays[i]}|${delays[i]}[a${i}]`).join(';') + ';' + inputs.map((_, i) => `[a${i}]`).join('') + `amix=inputs=${inputs.length}:normalize=0[aout]`;
const out = path.join(dir, 'agapay-demo.mp4');
args.push('-filter_complex', filter, '-map', '0:v', '-map', '[aout]', '-vf', 'tpad=stop_mode=clone:stop_duration=15', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '23', '-c:a', 'aac', '-b:a', '160k', '-t', String(Math.max(dur(path.join(dir, webm)), endAt + 1.5)), out);
execFileSync('ffmpeg', args, { stdio: 'ignore' });
console.log(`\nWrote ${out} (${Math.round(dur(out))}s)`);
