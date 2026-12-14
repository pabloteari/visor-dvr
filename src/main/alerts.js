'use strict';
// Avisos no computador: movimento (por câmera e por horário) e câmera com problema
// (tampada ou sem sinal), com a foto da câmera. Funciona com a janela escondida no ícone da barra.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Notification } = require('electron');
const { fromSec } = require('./dahua');

const DEFAULTS = {
  enabled: true,
  channels: {},            // "1": { motion: false, problem: true }
  schedule: { mode: 'always', from: '22:00', to: '06:00' }, // vale para os avisos de movimento
  cooldown: 120,           // segundos entre dois avisos de movimento da mesma câmera
};
const PROBLEM_COOLDOWN = 30 * 60; // tampada / sem sinal: no máximo um aviso a cada 30 min por câmera

function normalize(a) {
  const out = { ...DEFAULTS, ...(a || {}) };
  out.schedule = { ...DEFAULTS.schedule, ...(out.schedule || {}) };
  if (!['always', 'range'].includes(out.schedule.mode)) out.schedule.mode = 'always';
  for (const k of ['from', 'to']) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(out.schedule[k])) out.schedule[k] = DEFAULTS.schedule[k];
  out.cooldown = Math.min(3600, Math.max(15, Number(out.cooldown) || DEFAULTS.cooldown));
  const ch = {};
  for (const [k, v] of Object.entries(out.channels || {})) {
    if (/^\d{1,2}$/.test(k)) ch[k] = { motion: v?.motion === true, problem: v?.problem !== false };
  }
  out.channels = ch;
  out.enabled = out.enabled !== false;
  return out;
}

// Dentro do horário escolhido? (o intervalo pode passar da meia-noite, ex.: 22:00 às 06:00)
function inSchedule(sched, dvrSec) {
  if (sched.mode !== 'range') return true;
  const m = Math.floor((dvrSec % 86400) / 60);
  const [fh, fm] = sched.from.split(':').map(Number);
  const [th, tm] = sched.to.split(':').map(Number);
  const a = fh * 60 + fm;
  const b = th * 60 + tm;
  return a <= b ? m >= a && m < b : m >= a || m < b;
}

class Alerts {
  // getClient: cliente do DVR; getConfig/saveConfig: configuração do app; names: () => { canal: nome }
  // onClick(channel, t): abrir a janela naquele momento
  constructor({ getClient, getConfig, saveConfig, names, onClick }) {
    Object.assign(this, { getClient, getConfig, saveConfig, names, onClick });
    this.last = new Map(); // "canal:tipo" -> segundos (relógio do computador)
    this.shown = [];       // mantém referência, senão o clique se perde no Linux
  }

  get settings() { return normalize(this.getConfig().alerts); }

  set(next) {
    const cfg = this.getConfig();
    cfg.alerts = normalize(next);
    this.saveConfig(cfg);
    return cfg.alerts;
  }

  async handle(ev) {
    if (ev.action !== 'Start') return;
    const s = this.settings;
    if (!s.enabled) return;
    const kind = ev.code === 'VideoMotion' ? 'motion' : 'problem';
    const ch = s.channels[String(ev.channel)];
    if (!ch || !ch[kind]) return;
    const key = `${ev.channel}:${kind}`;
    const now = Date.now() / 1000;
    const wait = kind === 'motion' ? s.cooldown : PROBLEM_COOLDOWN;
    if (now - (this.last.get(key) || 0) < wait) return;
    let client;
    try { client = this.getClient(); } catch { return; }
    const t = await client.currentTime().catch(() => null);
    if (kind === 'motion' && t != null && !inSchedule(s.schedule, t)) return;
    this.last.set(key, now);
    const titles = {
      VideoMotion: 'Movimento',
      VideoBlind: 'Câmera tampada ou muito escura',
      VideoLoss: 'Câmera sem sinal',
    };
    // Movimento: espera um instante para a foto já mostrar o que se mexeu.
    if (kind === 'motion') await new Promise((r) => setTimeout(r, 800));
    await this.notify({ channel: ev.channel, t, title: titles[ev.code] || ev.code, photo: ev.code !== 'VideoLoss' });
  }

  async notify({ channel, t, title, photo = true }) {
    if (!Notification.isSupported()) return false;
    const name = this.names()[channel] || `Canal ${channel}`;
    let icon;
    if (photo) {
      try {
        const jpg = await this.getClient().snapshotJpeg(channel);
        if (jpg.length > 1000) {
          icon = path.join(os.tmpdir(), `visor-dvr-aviso-${process.pid}-${channel}.jpg`);
          fs.writeFileSync(icon, jpg);
        }
      } catch { /* aviso sem foto */ }
    }
    const n = new Notification({
      title: `${title}: ${name}`,
      body: t != null ? `${fromSec(t).slice(11)} · clique para ver` : 'clique para ver',
      icon,
      silent: false,
    });
    n.on('click', () => this.onClick(channel, t));
    n.on('close', () => { this.shown = this.shown.filter((x) => x !== n); });
    this.shown.push(n);
    if (this.shown.length > 20) this.shown.shift();
    n.show();
    return true;
  }
}

module.exports = { Alerts, normalize, inSchedule };
