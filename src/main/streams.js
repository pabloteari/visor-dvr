'use strict';
// Servidor HTTP local (só 127.0.0.1) que entrega cada câmera como MPEG-TS H.264
// para o player (mpegts.js). O ffmpeg é iniciado quando o player conecta e
// encerrado quando ele desconecta, então não sobra processo rodando.

const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { FFMPEG, rtspInput, redact } = require('./ffmpeg');

// O DVR grava em 960x1080 (formato "1080N"), que é exibido esticado em 16:9.
const SIZES = { grid: '960:540', single: '1280:720' };
const SPEEDS = [1, 2, 4, 8, 16];
// O Chromium abre no máximo 6 conexões por endereço:porta. Com várias portas, cabem grades maiores
// e a troca de horário não fica esperando as conexões antigas fecharem.
const PORTS = 3;

const slot = (s) => `${s.view || 'main'}:${s.channel}`;

// Giro da imagem (câmera montada de lado). Graus no sentido horário.
const ROT = { 90: 'transpose=1', 180: 'hflip,vflip', 270: 'transpose=2' };
const rotFilter = (deg) => ROT[deg] || '';
const withRot = (vf, deg) => (rotFilter(deg) ? `${vf},${rotFilter(deg)}` : vf);

// Gravação em pedaços: o DVR demora para começar a mandar um trecho longo (0,4 s para 30 s,
// ~5 s para 1 h, 14 s para 6 h). Pedimos pedaços curtos, que crescem, e abrimos o próximo uns
// segundos antes de o atual acabar. Tamanhos em segundos de gravação.
const PIECES = [30, 60, 120, 300];
const PREFETCH = 8; // segundos (de relógio) antes do fim do pedaço atual

class ClipFeeder {
  // sink: entrada do ffmpeg. sub: 0 = principal, 1 = versão leve (se o DVR gravou).
  constructor({ client, channel, start, speed, sink, sub = 0, limit = 6 * 3600, onFail }) {
    Object.assign(this, { client, channel, speed, sink, sub, onFail });
    this.from = start;
    this.end = start + limit;
    this.k = 0;
    this.stopped = false;
    this.cur = null;
    this.next = null;
    this.misses = 0;
  }

  piece(from) {
    const len = PIECES[Math.min(this.k++, PIECES.length - 1)] * Math.max(1, Math.min(this.speed, 4));
    const to = Math.min(from + len, this.end);
    return this.client.openClip(this.channel, from, to, { sub: this.sub }).then(
      (res) => ({ res, from, to, total: Number(res.headers['content-length']) || 0 }),
      (e) => ({ error: e, from, to }),
    );
  }

  async start() {
    let p = this.piece(this.from);
    while (!this.stopped) {
      const cur = await p;
      if (this.stopped) { cur.res?.destroy(); return; }
      if (cur.error) {
        // Trecho sem gravação (buraco) ou fora do que o DVR tem: tenta o seguinte, até 10 vezes.
        if (++this.misses > 10 || cur.to >= this.end) { this.finish(cur.error); return; }
        p = this.piece(cur.to);
        continue;
      }
      this.misses = 0;
      this.cur = cur;
      this.next = null;
      await this.pump(cur);
      if (this.stopped) return;
      if (cur.to >= this.end) { this.finish(); return; }
      p = this.next || this.piece(cur.to);
    }
  }

  // Passa o pedaço para o ffmpeg respeitando o ritmo dele; perto do fim, já pede o próximo.
  pump(cur) {
    return new Promise((resolve) => {
      let got = 0;
      const wallLeft = () => (cur.total ? (1 - got / cur.total) : 0.5) * (cur.to - cur.from) / this.speed;
      cur.res.on('data', (chunk) => {
        got += chunk.length;
        if (!this.next && cur.to < this.end && wallLeft() < PREFETCH) this.next = this.piece(cur.to);
        if (!this.sink.write(chunk)) {
          cur.res.pause();
          this.sink.once('drain', () => cur.res.resume());
        }
      });
      cur.res.on('end', resolve);
      cur.res.on('error', resolve);
      cur.res.on('close', resolve);
    });
  }

  finish(err) {
    if (err && this.onFail) this.onFail(err);
    if (!this.sink.destroyed) this.sink.end();
  }

  stop() {
    this.stopped = true;
    this.cur?.res?.destroy();
    this.next?.then((n) => n.res?.destroy());
  }
}

class StreamServer {
  // getRotation(canal) -> 0 | 90 | 180 | 270; getLightRec(canal) -> true se o DVR grava a versão leve.
  constructor(getClient, { getRotation = () => 0, getLightRec = () => false } = {}) {
    this.getClient = getClient;
    this.getRotation = getRotation;
    this.getLightRec = getLightRec;
    this.token = crypto.randomBytes(16).toString('hex');
    this.sessions = new Map();
    this.procs = new Set();
    this.active = new Map(); // janela+canal -> encerrador da conexão em andamento
    this.fast = new Set();   // conexões de gravação em 2x ou mais (o DVR fica no limite)
    this.next = 0;
    this.servers = Array.from({ length: PORTS }, () => http.createServer((req, res) => this.handle(req, res)));
  }

  async listen() {
    this.ports = await Promise.all(this.servers.map((srv) => new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
    })));
  }

  // opts: { channel, mode: 'live'|'playback', start, quality: 'grid'|'single', lite, speed, view }
  create(opts) {
    const id = crypto.randomBytes(8).toString('hex');
    const speed = SPEEDS.includes(opts.speed) ? opts.speed : 1;
    // Cada câmera tem uma conexão por vez em cada janela (grade e mini janela são independentes):
    // a anterior é encerrada já, sem esperar o player.
    this.active.get(slot(opts))?.();
    this.sessions.set(id, { ...opts, speed, created: Date.now() });
    // Sessões nunca abertas expiram em 1 minuto.
    setTimeout(() => {
      const s = this.sessions.get(id);
      if (s && !s.opened) this.sessions.delete(id);
    }, 60000).unref();
    const port = this.ports[this.next++ % this.ports.length];
    return `http://127.0.0.1:${port}/${this.token}/${id}.ts`;
  }

  // Devolve { args, stdin } no ao vivo (endereço com senha pela entrada padrão) e { args, http } quando a entrada vem do download HTTP do DVR (reprodução acelerada).
  plan(s) {
    const client = this.getClient();
    const common = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
    const out = ['-an', '-f', 'mpegts', '-muxdelay', '0', 'pipe:1'];
    const x264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency',
      '-g', '30', '-bf', '0', '-pix_fmt', 'yuv420p'];
    const size = SIZES[s.quality] || SIZES.grid;
    const rot = this.getRotation(s.channel);

    if (s.mode === 'live' && s.quality === 'grid' && s.lite) {
      // Modo leve: substream H.264 (352x240), só reempacotado (quase sem CPU). Girada, precisa recodificar.
      const { args, stdin } = rtspInput(client.liveUrl(s.channel, 1), { nobuffer: true });
      if (!rotFilter(rot)) return { stdin, args: [...common, ...args, '-c:v', 'copy', ...out] };
      return { stdin, args: [...common, ...args, '-vf', withRot('scale=480:270,setsar=1', rot), ...x264, ...out] };
    }
    if (s.mode === 'live') {
      const { args, stdin } = rtspInput(client.liveUrl(s.channel, 0));
      return { stdin, args: [...common, ...args, '-vf', withRot(`scale=${size},setsar=1`, rot), ...x264, ...out] };
    }
    // Gravação (qualquer velocidade): baixamos o trecho por HTTP e o ffmpeg dita o ritmo com -readrate.
    // Abre em ~1 s (o RTSP de reprodução do DVR leva 4 a 8 s) e permite acelerar, já que o DVR
    // entrega o download bem mais rápido que tempo real. O download começa no quadro-chave até
    // 1 s antes do segundo pedido, então o tempo relativo basta.
    // (Não usar -copyts aqui: junto com -readrate o ffmpeg trava esperando os timestamps do DVR.)
    const x = s.speed;
    // Acelerado na grade: usa a versão leve gravada (8x menos dados), se o DVR estiver gravando ela.
    const sub = x >= 4 && s.quality === 'grid' && this.getLightRec(s.channel) ? 1 : 0;
    const keyOnly = x >= 16 && sub === 0 ? ['-skip_frame', 'nokey'] : []; // em 16x, só quadros-chave (bem menos CPU)
    // Os pedaços se sobrepõem um pouco (cada um começa num quadro-chave até 2 s antes):
    // o select descarta os quadros repetidos, que voltariam no tempo.
    const vf = "select='isnan(prev_selected_t)+gt(t\\,prev_selected_t)'," +
      (x === 1 ? 'setpts=PTS-STARTPTS,' : `setpts=(PTS-STARTPTS)/${x},`) +
      (x === 1 || keyOnly.length ? '' : 'fps=15,') + withRot(`scale=${size},setsar=1`, rot);
    return {
      // Até 6 h de gravação por conexão (no fim o player reabre a partir de onde parou).
      http: { start: s.start, limit: 6 * 3600, sub, speed: x },
      args: [...common, ...keyOnly, '-readrate', String(x), '-f', 'dhav', '-i', 'pipe:0',
        '-vf', vf, '-fps_mode', 'vfr', ...x264, ...out],
    };
  }

  handle(req, res) {
    const m = /^\/([0-9a-f]{32})\/([0-9a-f]{16})\.ts$/.exec(req.url || '');
    const s = m && m[1] === this.token ? this.sessions.get(m[2]) : null;
    if (!s || s.opened) {
      res.writeHead(404).end();
      return;
    }
    s.opened = true;
    this.sessions.delete(m[2]);
    if (process.env.VISOR_DEBUG) console.log(`[dbg canal ${s.channel} ${Date.now() % 100000}] pedido recebido`, s.mode, s.start, `x${s.speed}`);

    let plan;
    try { plan = this.plan(s); } catch (e) { res.writeHead(500).end(e.message); return; }
    const proc = spawn(FFMPEG, plan.args, { stdio: ['pipe', 'pipe', 'pipe'] });
    proc.stdin.on('error', () => {}); // ffmpeg fechou antes de ler tudo
    if (plan.stdin) proc.stdin.end(plan.stdin);
    this.procs.add(proc);
    let err = '';
    let feeder = null;
    proc.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    res.writeHead(200, {
      'Content-Type': 'video/mp2t',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    proc.stdout.pipe(res);
    const stop = () => {
      if (proc.exitCode === null) proc.kill('SIGKILL');
      feeder?.stop();
      this.fast.delete(stop);
      if (!res.destroyed) res.destroy();
      if (this.active.get(slot(s)) === stop) this.active.delete(slot(s));
    };
    this.active.get(slot(s))?.();
    this.active.set(slot(s), stop);
    if (s.mode === 'playback' && s.speed >= 2) this.fast.add(stop);
    req.on('close', stop);
    res.on('close', stop);
    proc.on('exit', (code, sig) => {
      dbg('ffmpeg saiu', code, sig, redact(err).trim().slice(-160));
      this.procs.delete(proc);
      feeder?.stop();
      if (code && err && !res.destroyed) console.error(`[ffmpeg canal ${s.channel}]`, redact(err).trim());
      res.end();
    });

    const dbg = process.env.VISOR_DEBUG ? (...a) => console.log(`[dbg canal ${s.channel} ${Date.now() % 100000}]`, ...a) : () => {};
    proc.stdout.once('data', () => dbg('ffmpeg primeira saída'));
    if (plan.http) {
      dbg('gravação em pedaços', plan.http);
      feeder = this.feed(s.channel, plan.http, proc.stdin);
    }
  }

  // Começa a mandar a gravação em pedaços para "sink". Devolve o alimentador (stop() encerra).
  feed(channel, { start, limit, sub = 0, speed = 1 }, sink) {
    const f = new ClipFeeder({
      client: this.getClient(), channel, start, speed, sink, sub, limit,
      onFail: (e) => console.error(`[download canal ${channel}]`, e.message),
    });
    f.start().catch((e) => { console.error(`[download canal ${channel}]`, e.message); f.finish(); });
    return f;
  }

  // Há gravação tocando acelerada? Tarefas pesadas no DVR devem esperar.
  isFastActive() { return this.fast.size > 0; }

  close() {
    for (const p of this.procs) p.kill('SIGKILL');
    for (const srv of this.servers) srv.close();
  }
}

module.exports = { StreamServer, SPEEDS, ClipFeeder, rotFilter };
