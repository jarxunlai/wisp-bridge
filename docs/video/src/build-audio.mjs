// Concatenate per-line WAV clips with gaps -> narration-full.wav, subtitles.srt, timeline.json (start times), 分镜稿.md
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = path.dirname(fileURLToPath(import.meta.url)).split(path.sep).join('/');
const tl = JSON.parse(fs.readFileSync(`${dir}/timeline.json`, 'utf8'));
const s = JSON.parse(fs.readFileSync(`${dir}/script.json`, 'utf8'));
const gap = 0.35, sceneGap = 0.6;
const fmt = (x) => { const ms = Math.round(x * 1000), p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`; };
const parts = [], srt = []; let hdr = null, t = 0;
tl.forEach((l, i) => {
  const b = fs.readFileSync(`${dir}/${l.file}`);
  let o = 12; while (b.toString('ascii', o, o + 4) !== 'data') o += 8 + b.readUInt32LE(o + 4);
  hdr = hdr || b.subarray(0, o);
  const br = b.readUInt32LE(28);
  const data = b.subarray(o + 8, o + 8 + Math.min(b.readUInt32LE(o + 4), b.length - o - 8));
  l.sec = +(data.length / br).toFixed(3); l.start = +t.toFixed(3);
  srt.push(`${i + 1}\n${fmt(t)} --> ${fmt(t + l.sec)}\n${l.text.replace(/[，。]$/, '')}\n`);
  parts.push(data); t += l.sec;
  const g = i + 1 < tl.length && tl[i + 1].scene !== l.scene ? sceneGap : gap;
  parts.push(Buffer.alloc(Math.round(g * br / 2) * 2)); t += g;
});
const data = Buffer.concat(parts), h = Buffer.from(hdr);
const out = Buffer.concat([h, Buffer.from('data'), Buffer.alloc(4), data]);
out.writeUInt32LE(data.length, h.length + 4); out.writeUInt32LE(out.length - 8, 4);
fs.writeFileSync(`${dir}/narration-full.wav`, out);
fs.writeFileSync(`${dir}/../subtitles.srt`, srt.join('\n'));
fs.writeFileSync(`${dir}/timeline.json`, JSON.stringify(tl, null, 2));
let md = `# Wisp Bridge 科普短视频 · 分镜稿\n\n配音：nova（女声）｜旁白总长约 ${t.toFixed(0)} 秒｜画面 16:9\n\n`;
for (const sc of s.scenes) { const ls = tl.filter((x) => x.scene === sc.id), e = ls.at(-1);
  md += `## ${sc.id}（${ls[0].start.toFixed(1)}s – ${(e.start + e.sec).toFixed(1)}s）\n\n**画面：** ${sc.visual}\n\n**旁白：**\n${ls.map((x) => '- ' + x.text).join('\n')}\n\n`; }
fs.writeFileSync(`${dir}/../分镜稿.md`, md);
console.log('narration', t.toFixed(1), 's');
