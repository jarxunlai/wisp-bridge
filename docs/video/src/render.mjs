// Usage: node render.mjs stills [t1 t2 ...]  -> PNG stills at key times into preview/
//        node render.mjs video [fps]         -> frames piped to ffmpeg + narration-full.wav -> ../wisp-bridge-video.mp4
// Chromium: set CHROME_PATH, otherwise uses Playwright's cached chromium-1228.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';
import ffmpegPath from 'ffmpeg-static';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url)).split(path.sep).join('/');
const mode = process.argv[2] || 'stills';
const fps = +(process.argv[3] || 30);
const tl = JSON.parse(fs.readFileSync(`${dir}/timeline.json`, 'utf8'));
const exe = process.env.CHROME_PATH || `${process.env.LOCALAPPDATA}/ms-playwright/chromium-1228/chrome-win64/chrome.exe`;

const browser = await chromium.launch({ executablePath: exe, args: ['--allow-file-access-from-files', '--font-render-hinting=none'] });
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
await page.addInitScript((t) => { window.TIMELINE = t; }, tl);
await page.goto(pathToFileURL(dir + '/video.html').href);
await page.evaluate(() => window.ready);
const total = await page.evaluate(() => window.TOTAL);
console.log('total', total.toFixed(2), 's');

if (mode === 'stills') {
  fs.mkdirSync(`${dir}/preview`, { recursive: true });
  const times = (process.argv[3] ? process.argv.slice(3).map(Number) : null) ||
    [...new Set(tl.map((l) => l.scene))].flatMap((s) => { const ls = tl.filter((l) => l.scene === s); const e = ls.at(-1); return [ls[0].start + 1.5, e.start + e.sec - .2]; });
  for (const t of times) {
    await page.evaluate((x) => window.seek(x), t);
    await page.screenshot({ path: `${dir}/preview/t${t.toFixed(1).padStart(5, '0')}.png` });
  }
  console.log('stills', times.map((t) => t.toFixed(1)).join(' '));
} else {
  const out = path.resolve(dir, '..', 'wisp-bridge-video.mp4');
  const ff = spawn(ffmpegPath, ['-y', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'mjpeg', '-i', '-',
    '-i', `${dir}/narration-full.wav`,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(fps),
    '-c:a', 'aac', '-b:a', '160k', '-af', 'apad', '-t', total.toFixed(2), '-movflags', '+faststart', out], { stdio: ['pipe', 'inherit', 'pipe'] });
  let err = ''; ff.stderr.on('data', (d) => { err = (err + d).slice(-3000); });
  const n = Math.ceil(total * fps);
  for (let i = 0; i < n; i++) {
    await page.evaluate((x) => window.seek(x), i / fps);
    const buf = await page.screenshot({ type: 'jpeg', quality: 92 });
    if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
    if (i % (fps * 10) === 0) console.log(`frame ${i}/${n}`);
  }
  ff.stdin.end();
  const code = await new Promise((r) => ff.on('close', r));
  console.log('ffmpeg exit', code, code ? err : out);
}
await browser.close();
