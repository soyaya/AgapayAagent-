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
  'Agapay is an autonomous treasury agent on Hedera. It can only act inside an on-chain mandate that the owner signed.',
  'Before any DeFi move it reserves every upcoming obligation and an operating reserve. Only true surplus can be deployed.',
  'This is the signed mandate: spending caps, slippage under one percent, and an expiry date.',
  'Now the agent decides. Deterministic checks first, then a paid opinion from a second agent, the Risk Sentinel, over x four oh two. The decision is hashed to Hedera Consensus Service.',
  'Asked to supply fifty thousand USDC, the control layer refuses, and names every failed check.',
  'Forced on-chain anyway, the vault contract itself reverts it, with a real transaction on HashScan. The guardrail lives in the contract, not in a prompt.',
  'Chidi, the accountant, can audit and reconcile.',
  'But the server refuses when he tries to order an on-chain action.',
  'Bisi, in procurement, cannot run reviews or sign owner actions.',
  'The agent is public, with an ERC eight thousand one hundred and four identity and paid services.',
  'Without paying, a buyer gets four oh two: payment required.',
  'The buyer pays twenty-five cents of USDC over x four oh two, and receives the report.',
  'That payment is a real Hedera transaction on HashScan.',
  'The public books keep our own purchases as builder revenue, never as external revenue.',
  'The same engine already ran our simulated Nigerian business. That part existed before this hackathon and is not on-chain.',
  'What is real: swaps, an obligation payment, contract reverts, HCS anchors and x four oh two payments. Not claimed: outside revenue so far, Bonzo yield, because its testnet pool is permissioned, or an independent oracle: our testnet price feed is derived from the pool.',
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
