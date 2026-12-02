// Generate one Nova WAV clip per subtitle line; retry clips whose pace is an outlier.
import fs from 'node:fs';
import path from 'node:path';

const dir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const script = JSON.parse(fs.readFileSync(path.join(dir, 'script.json'), 'utf8'));
const out = path.join(dir, 'audio');
fs.mkdirSync(out, { recursive: true });

function wavSeconds(buf) {
  const byteRate = buf.readUInt32LE(28);
  let o = 12;
  while (o < buf.length - 8) {
    const id = buf.toString('ascii', o, o + 4), sz = buf.readUInt32LE(o + 4);
    if (id === 'data') return Math.min(sz, buf.length - o - 8) / byteRate;
    o += 8 + sz;
  }
  throw new Error('no data chunk');
}

const speakLen = (t) => t.replace(/[，。？！、,.?!\s]/g, '').length;
const timeline = [];
for (const scene of script.scenes) {
  for (const [i, text] of scene.lines.entries()) {
    const file = `${scene.id}-${i + 1}.wav`;
    const n = speakLen(text);
    const maxSec = n / 3.6 + 0.8, minSec = n / 7.5;
    let best = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const res = await fetch('http://127.0.0.1:3425/v1/audio/speech', {
        method: 'POST',
        headers: { Authorization: 'Bearer magpie', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'zz-api/gpt-4o-mini-tts', voice: script.voice, response_format: 'wav', input: text, instructions: script.instructions }),
      });
      if (!res.ok) { console.error(file, 'HTTP', res.status, await res.text()); continue; }
      const buf = Buffer.from(await res.arrayBuffer());
      const sec = wavSeconds(buf);
      const ok = sec <= maxSec && sec >= minSec;
      console.log(`${file} try${attempt} ${sec.toFixed(2)}s (${n} chars, ${(n / sec).toFixed(1)} c/s)${ok ? '' : ' OUTLIER'}`);
      if (!best || Math.abs(n / sec - 5) < Math.abs(n / best.sec - 5)) best = { buf, sec };
      if (ok) break;
    }
    fs.writeFileSync(path.join(out, file), best.buf);
    timeline.push({ scene: scene.id, line: i, text, file: `audio/${file}`, sec: +best.sec.toFixed(3) });
  }
}
fs.writeFileSync(path.join(dir, 'timeline.json'), JSON.stringify(timeline, null, 2));
console.log('TOTAL', timeline.reduce((a, b) => a + b.sec, 0).toFixed(1), 's');
