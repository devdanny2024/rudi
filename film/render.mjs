// Renders the unveil frame by frame in headless Chrome and encodes it with a synthesized score.
// Usage: node render.mjs [--portrait] [--fps 30] [--from 0] [--to 30] [--out rudi-unveil.mp4]
import puppeteer from 'puppeteer-core';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > -1 ? process.argv[i + 1] : d; };
const PORTRAIT = process.argv.includes('--portrait');
const FPS = +arg('fps', 30), FROM = +arg('from', 0), TO = +arg('to', 30);
const OUT = path.resolve(dir, arg('out', PORTRAIT ? 'rudi-unveil-vertical.mp4' : 'rudi-unveil.mp4'));
const AUDIO = path.join(dir, 'score.wav');

/* ---------- score: a warm breathing pad, soft plucks on every action, a lock thunk ---------- */
const pl = (T, f, a = .08, k = 5) => `${a}*gte(t,${T})*exp(-${k}*(t-${T}))*(sin(2*PI*${f}*(t-${T}))+0.3*sin(2*PI*${2 * f}*(t-${T})))`;
const breath = `(0.62+0.38*(0.5-0.5*cos(2*PI*(t-1.4)/10.5)))`;
const env = `min(t/3,1)*max(0,min((30-t)/2.2,1))`;
const pad = `${env}*${breath}*(0.07*sin(2*PI*55*t)+0.05*sin(2*PI*82.41*t)+0.045*sin(2*PI*110*t+0.3*sin(2*PI*0.2*t))+0.03*sin(2*PI*164.81*t)+0.018*sin(2*PI*277.18*t+0.5*sin(2*PI*0.13*t)))`;
const swell = `0.5*min(max((t-27.2)/1.2,0),1)*max(0,min((30-t)/2,1))*(0.03*sin(2*PI*220*t)+0.025*sin(2*PI*329.63*t)+0.02*sin(2*PI*440*t)+0.012*sin(2*PI*554.37*t))`;
const events = [
  pl(5.8, 880, .07, 9), pl(7.0, 659.25, .06, 6), pl(7.08, 987.77, .04, 6),
  pl(9.0, 440, .06), pl(9.9, 554.37, .055), pl(10.8, 659.25, .05), pl(11.7, 739.99, .045), pl(12.6, 880, .04), pl(13.5, 1108.73, .035),
  pl(18.2, 659.25, .05, 6), pl(19.6, 1318.5, .03, 30),
  `0.32*gte(t,20.75)*exp(-14*(t-20.75))*sin(2*PI*68*(t-20.75))`, `0.06*gte(t,20.75)*exp(-60*(t-20.75))*(random(0)-0.5)`,
  pl(20.8, 880, .045, 4), pl(21.3, 659.25, .05, 6), pl(21.38, 1318.5, .03, 6),
  pl(28.4, 1760, .025, 2.5), pl(28.4, 880, .03, 2),
];
const expr = [pad, swell, ...events].join('+');
let r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `aevalsrc='${expr}':s=48000:d=30`,
  '-af', 'aecho=0.8:0.6:90|180:0.3|0.18,lowpass=f=9000,loudnorm=I=-18:TP=-1.5:LRA=11', '-ac', '2', AUDIO], { stdio: 'inherit' });
if (r.status) process.exit(r.status);

/* ---------- frames ---------- */
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--allow-file-access-from-files'],
});
const page = await browser.newPage();
page.on('pageerror', e => console.error('page error:', e.message));
await page.setViewport(PORTRAIT ? { width: 1080, height: 1920 } : { width: 1920, height: 1080 });
await page.goto(pathToFileURL(path.join(dir, 'index.html')).href + '?render' + (PORTRAIT ? '&portrait' : ''));
await page.waitForFunction('window.READY === true');

const enc = spawn('ffmpeg', ['-y', '-loglevel', 'error',
  '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
  '-ss', String(FROM), '-i', AUDIO,
  '-c:v', 'libx264', '-preset', 'slow', '-crf', '16', '-pix_fmt', 'yuv420p', '-tune', 'film',
  '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', OUT], { stdio: ['pipe', 'inherit', 'inherit'] });

const total = Math.round((TO - FROM) * FPS), t0 = Date.now();
for (let i = 0; i < total; i++) {
  const t = FROM + i / FPS;
  const b64 = await page.evaluate(t => { window.renderAt(t); return document.getElementById('out').toDataURL('image/jpeg', .94).slice(23); }, t);
  if (!enc.stdin.write(Buffer.from(b64, 'base64'))) await new Promise(res => enc.stdin.once('drain', res));
  if (i % 60 === 0) console.log(`frame ${i}/${total}  ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}
enc.stdin.end();
await new Promise(res => enc.on('close', res));
await browser.close();
console.log(`done: ${OUT} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
