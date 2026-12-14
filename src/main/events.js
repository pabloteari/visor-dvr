'use strict';
// Escuta os eventos do DVR em tempo real (movimento, câmera tampada, sem sinal) por uma conexão
// HTTP que fica aberta. O DVR manda um "Heartbeat" a cada 5 s; sem nada por 30 s, reconecta.
const { EventEmitter } = require('node:events');

const CODES = ['VideoMotion', 'VideoBlind', 'VideoLoss'];
const PATH = `/cgi-bin/eventManager.cgi?action=attach&codes=${encodeURIComponent(`[${CODES.join(',')}]`)}&heartbeat=5`;

class EventListener extends EventEmitter {
  constructor(getClient) {
    super();
    this.getClient = getClient;
    this.res = null;
    this.timer = null;
    this.running = false;
    this.backoff = 3000;
    this.gen = 0;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.connect();
  }

  stop() {
    this.running = false;
    this.gen++;
    clearTimeout(this.timer);
    this.res?.destroy();
    this.res = null;
  }

  // Outro endereço ou outro usuário: fecha a conexão atual e abre de novo.
  restart() {
    this.stop();
    this.backoff = 3000;
    this.start();
  }

  retry() {
    if (!this.running) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), this.backoff);
    this.timer.unref?.();
    this.backoff = Math.min(60000, this.backoff * 2);
  }

  async connect() {
    const gen = ++this.gen;
    let client;
    try { client = this.getClient(); } catch { this.retry(); return; } // ainda sem endereço/senha
    let res;
    try {
      res = await client.rawGet(PATH, { timeout: 30000 });
    } catch (e) {
      this.emit('status', { connected: false, error: e.message });
      this.retry();
      return;
    }
    if (gen !== this.gen) { res.destroy(); return; }
    if (res.statusCode !== 200) {
      res.resume();
      this.emit('status', { connected: false, error: `HTTP ${res.statusCode}` });
      this.retry();
      return;
    }
    this.res = res;
    this.backoff = 3000;
    this.emit('status', { connected: true });
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      // Cada parte termina no próximo "--myboundary"; o que sobrar fica para o próximo pedaço.
      const parts = buf.split('--myboundary');
      buf = parts.pop();
      for (const p of parts) {
        const m = /Code=(\w+);action=(\w+);index=(\d+)/.exec(p);
        if (m) this.emit('event', { code: m[1], action: m[2], channel: Number(m[3]) + 1 });
      }
      if (buf.length > 65536) buf = buf.slice(-4096);
    });
    const done = () => {
      if (gen !== this.gen) return;
      this.res = null;
      this.emit('status', { connected: false });
      this.retry();
    };
    res.on('close', done);
    res.on('error', () => {});
  }
}

module.exports = { EventListener };
