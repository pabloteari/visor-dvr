'use strict';
// Timelapse: um vídeo curto feito de quadros tirados ao longo do intervalo gravado.
// Baixar o dia inteiro seria dezenas de GB; aqui cada quadro vem de um trecho de 2 s da gravação
// (~300 KB, ~0,2 s com 3 em paralelo). O DVR já escreve data, hora e nome da câmera na imagem.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { FFMPEG } = require('./ffmpeg');
const { fromSec } = require('./dahua');
const { rotFilter } = require('./streams');

const PARALLEL = 3;
const MAX_FRAMES = 3600;

// Junta trechos gravados que se encostam (o DVR divide a gravação em arquivos de até 30 min).
function mergeSegments(segs, start, end, gap = 2) {
  const out = [];
  for (const s of [...segs].sort((a, b) => a.start - b.start)) {
    const a = Math.max(s.start, start);
    const b = Math.min(s.end, end);
    if (b - a < 1) continue;
    const last = out[out.length - 1];
    if (last && a - last.end <= gap) last.end = Math.max(last.end, b);
    else out.push({ start: a, end: b });
  }
  return out;
}

// Instantes dos quadros, espalhados por igual só no tempo gravado (buracos não gastam quadros).
// Nunca mais de um quadro por segundo de gravação.
function frameTimes(segs, wanted) {
  const total = segs.reduce((t, s) => t + (s.end - s.start), 0);
  const n = Math.min(wanted, Math.floor(total), MAX_FRAMES);
  if (n < 1) return [];
  const stepT = total / n;
  const out = [];
  let i = 0;
  let acc = 0;
  for (let k = 0; k < n; k++) {
    const pos = (k + 0.5) * stepT;
    while (i < segs.length - 1 && pos >= acc + (segs[i].end - segs[i].start)) { acc += segs[i].end - segs[i].start; i++; }
    // Até 3 s antes do fim do trecho: o download de 2 s precisa de gravação depois do instante.
    const s = segs[i];
    out.push(Math.floor(Math.max(s.start, Math.min(s.start + (pos - acc), s.end - 3))));
  }
  return [...new Set(out)];
}

// Um quadro JPEG (1280x720, girado se a câmera estiver de lado) perto do instante t.
function grab(client, channel, t, rot, signal) {
  return new Promise((resolve, reject) => {
    const vf = `scale=1280:720,setsar=1${rotFilter(rot) ? `,${rotFilter(rot)}` : ''}`;
    client.openClip(channel, t, t + 2).then((res) => {
      if (signal.aborted) { res.destroy(); reject(new Error('cancelado')); return; }
      const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'dhav', '-i', 'pipe:0',
        '-vf', vf, '-frames:v', '1', '-q:v', '3', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1'],
      { stdio: ['pipe', 'pipe', 'ignore'] });
      const out = [];
      const timer = setTimeout(() => p.kill('SIGKILL'), 20000);
      const abort = () => p.kill('SIGKILL');
      signal.addEventListener('abort', abort, { once: true });
      p.stdout.on('data', (d) => out.push(d));
      p.stdin.on('error', () => {});
      res.on('error', () => p.stdin.end());
      res.pipe(p.stdin);
      p.on('error', reject);
      p.on('exit', () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        res.destroy();
        const jpg = Buffer.concat(out);
        if (jpg.length > 1000) resolve(jpg);
        else reject(new Error(signal.aborted ? 'cancelado' : 'sem imagem nesse instante'));
      });
    }, reject);
  });
}

// segments: trechos gravados do canal (já filtrados para "só movimento", se for o caso).
// waitIdle(): espera enquanto a gravação toca acelerada (o DVR fica no limite).
async function buildTimelapse({ client, channel, segments, start, end, frames, fps, out, rot = 0, onProgress, signal, waitIdle }) {
  const times = frameTimes(mergeSegments(segments, start, end), frames);
  if (!times.length) throw new Error('não há gravação nesse intervalo');
  const total = times.length;

  // Codificador: recebe os JPEG em ordem pela entrada padrão.
  const enc = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-nostdin',
    '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'mjpeg', '-i', 'pipe:0',
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22',
    '-pix_fmt', 'yuv420p', '-r', String(fps), '-movflags', '+faststart', '-y', out],
  { stdio: ['pipe', 'ignore', 'pipe'] });
  let encErr = '';
  enc.stderr.on('data', (d) => { encErr = (encErr + d).slice(-2000); });
  enc.stdin.on('error', () => {});
  const encDone = new Promise((resolve) => enc.on('exit', (code) => resolve(code)));
  const killEnc = () => enc.kill('SIGKILL');
  signal.addEventListener('abort', killEnc, { once: true });

  // Os quadros chegam fora de ordem (3 em paralelo): guarda e escreve na ordem.
  const ready = new Map();
  let written = 0;
  let nextWrite = 0;
  let done = 0;
  let failed = 0;
  const t0 = Date.now();
  const flush = async () => {
    while (ready.has(nextWrite)) {
      const jpg = ready.get(nextWrite);
      ready.delete(nextWrite++);
      if (!jpg) continue;
      written++;
      if (!enc.stdin.write(jpg)) await new Promise((r) => enc.stdin.once('drain', r));
    }
  };
  let flushing = Promise.resolve();
  let nextGrab = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    while (nextGrab < total && !signal.aborted) {
      const i = nextGrab++;
      if (waitIdle) await waitIdle();
      let jpg = null;
      for (let attempt = 0; attempt < 2 && !jpg && !signal.aborted; attempt++) {
        jpg = await grab(client, channel, times[i], rot, signal).catch(() => null);
      }
      if (!jpg) failed++;
      ready.set(i, jpg);
      done++;
      flushing = flushing.then(flush);
      const elapsed = (Date.now() - t0) / 1000;
      onProgress?.({ done, total, failed, eta: done ? Math.round((elapsed / done) * (total - done)) : null });
    }
  }));
  await flushing;
  signal.removeEventListener('abort', killEnc);
  if (signal.aborted) {
    killEnc();
    await encDone;
    fs.rmSync(out, { force: true });
    throw new Error('cancelado');
  }
  enc.stdin.end();
  const code = await encDone;
  if (code !== 0 || !written) {
    fs.rmSync(out, { force: true });
    throw new Error(written ? 'ffmpeg falhou: ' + (encErr.trim().split('\n').pop() || `código ${code}`)
      : 'nenhum quadro veio do DVR');
  }
  return { file: out, frames: written, failed, seconds: written / fps, from: times[0], to: times[times.length - 1] };
}

const stampOf = (s) => fromSec(s).replace(/:/g, '-').replace(' ', '_');
function outPath(dir, safe, start, end, motionOnly) {
  const base = `Timelapse${motionOnly ? '-movimento' : ''}_${safe}_${stampOf(start)}_a_${fromSec(end).slice(11).replace(/:/g, '-')}`;
  let p = path.join(dir, `${base}.mp4`);
  for (let n = 2; fs.existsSync(p); n++) p = path.join(dir, `${base}_${n}.mp4`);
  return p;
}

module.exports = { buildTimelapse, frameTimes, mergeSegments, outPath, MAX_FRAMES };
