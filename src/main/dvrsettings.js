'use strict';
// Ajustes do DVR feitos pelo app: ler, gravar só o que mudou, conferir e guardar como desfazer.
// Cada gravação vira uma entrada no histórico de alterações (userData/dvr-alteracoes.json), com os
// valores de antes. "Desfazer" grava esses valores de volta. Antes de cada gravação, a configuração
// inteira do grupo afetado é salva em userData/backups-dvr/.
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');
const { fromSec, toSec } = require('./dahua');

const COLS = 22; // grade de movimento do DVR: 22 colunas x 18 linhas
const ROWS = 18;
const FULL_ROW = (1 << COLS) - 1;
const COVERS = 4;
const SMD_LEVELS = ['Low', 'Middle', 'High'];

const kv = (text) => {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i).trim().replace(/^table\./, '')] = line.slice(i + 1).trim();
  }
  return out;
};
const int = (v, min, max, def) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};
const bool = (v) => v === true || v === 'true';

const dir = () => app.getPath('userData');
const journalFile = () => path.join(dir(), 'dvr-alteracoes.json');

function readJournal() {
  try { return JSON.parse(fs.readFileSync(journalFile(), 'utf8')); } catch { return []; }
}
function writeJournal(list) {
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(journalFile(), JSON.stringify(list.slice(-60), null, 1), { mode: 0o600 });
}

// Nunca guarda senhas no histórico nem nos backups.
const SECRET = /Password|Pwd|Key|Token|Salt/i;
async function backup(client, names) {
  const d = path.join(dir(), 'backups-dvr');
  fs.mkdirSync(d, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (const n of names) {
    const text = await client.getText(`/cgi-bin/configManager.cgi?action=getConfig&name=${n}`);
    const clean = text.split(/\r?\n/).map((l) => (SECRET.test(l.split('=')[0]) ? `${l.split('=')[0]}=(oculto)` : l)).join('\n');
    fs.writeFileSync(path.join(d, `${stamp}_${n}.txt`), clean, { mode: 0o600 });
  }
  // Guarda só os 200 backups mais recentes.
  const files = fs.readdirSync(d).sort();
  for (const f of files.slice(0, Math.max(0, files.length - 200))) fs.rmSync(path.join(d, f), { force: true });
}

async function getConfig(client, name) {
  return kv(await client.getText(`/cgi-bin/configManager.cgi?action=getConfig&name=${name}`));
}

async function setConfig(client, pairs) {
  if (!pairs.length) return;
  // Um pedido por grupo (VideoColor, MotionDetect...): misturando grupos, o DVR responde OK
  // mas só grava o primeiro. Em lotes de 40, para a URL não ficar comprida demais.
  // A rede vai por último: ao gravá-la, o DVR pode mudar de endereço.
  const byGroup = new Map();
  for (const p of [...pairs].sort((a, b) => (a[0].startsWith('Network.') ? 1 : 0) - (b[0].startsWith('Network.') ? 1 : 0))) {
    const g = p[0].split('[')[0].split('.')[0];
    if (!byGroup.has(g)) byGroup.set(g, []);
    byGroup.get(g).push(p);
  }
  for (const list of byGroup.values()) {
    for (let i = 0; i < list.length; i += 40) {
      const q = list.slice(i, i + 40).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
      const r = await client.getText(`/cgi-bin/configManager.cgi?action=setConfig&${q}`);
      if (!/OK/.test(r)) throw new Error(`O DVR recusou a alteração: ${r.trim().slice(0, 80)}`);
    }
  }
}

// Grava pares [chave, valor], confere relendo e registra no histórico. Devolve a entrada criada.
// secret: chaves gravadas mas que nunca vão para o histórico (ex.: senha do e-mail; o DVR nem devolve).
// verify: false quando o DVR muda de endereço ao gravar (rede) e não dá para reler.
async function apply(client, { label, groups, pairs, current, secret = [], verify = true }) {
  const isSecret = (k) => secret.includes(k);
  const changed = pairs.filter(([k, v]) => isSecret(k) || String(current[k]) !== String(v));
  if (!changed.some(([k]) => !isSecret(k)) && !changed.length) return null;
  await backup(client, groups);
  await setConfig(client, changed);
  const after = {};
  if (verify) for (const g of groups) Object.assign(after, await getConfig(client, g));
  const wrong = verify ? changed.filter(([k, v]) => !isSecret(k) && String(after[k]) !== String(v)) : [];
  const logged = changed.filter(([k]) => !isSecret(k));
  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    when: Date.now(),
    label,
    groups,
    before: logged.map(([k]) => [k, current[k] ?? '']),
    after: logged,
  };
  const list = readJournal();
  list.push(entry);
  writeJournal(list);
  if (wrong.length) throw new Error(`O DVR guardou ${logged.length - wrong.length} de ${logged.length} valores (não aceitou: ${wrong.map(([k]) => k.split('.').pop()).join(', ')})`);
  return entry;
}

// ---------- câmera ----------
async function readChannel(client, ch) {
  const i = ch - 1;
  const [vc, md, smd, vw, rec, bd, ld] = await Promise.all(
    ['VideoColor', 'MotionDetect', 'SmartMotionDetect', 'VideoWidget', 'Record', 'BlindDetect', 'LossDetect']
      .map((n) => getConfig(client, n)),
  );
  const region = [];
  for (let r = 0; r < ROWS; r++) region.push(int(md[`MotionDetect[${i}].MotionDetectWindow[0].Region[${r}]`], 0, FULL_ROW, FULL_ROW));
  const covers = [];
  for (let c = 0; c < COVERS; c++) {
    const p = (a, b) => int(vw[`VideoWidget[${i}].Covers[${c}].Polygon[${a}][${b}]`], 0, 8191, 0);
    const xs = [p(0, 0), p(1, 0), p(2, 0), p(3, 0)];
    const ys = [p(0, 1), p(1, 1), p(2, 1), p(3, 1)];
    covers.push({
      on: bool(vw[`VideoWidget[${i}].Covers[${c}].EncodeBlend`]) || bool(vw[`VideoWidget[${i}].Covers[${c}].PreviewBlend`]),
      x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys),
    });
  }
  return {
    channel: ch,
    color: {
      brightness: int(vc[`VideoColor[${i}][0].Brightness`], 0, 100, 50),
      contrast: int(vc[`VideoColor[${i}][0].Contrast`], 0, 100, 50),
      saturation: int(vc[`VideoColor[${i}][0].Saturation`], 0, 100, 50),
      sharpness: int(vc[`VideoColor[${i}][0].Acutance`], 0, 15, 1),
    },
    motion: {
      enable: bool(md[`MotionDetect[${i}].Enable`]),
      sensitivity: int(md[`MotionDetect[${i}].MotionDetectWindow[0].Sensitive`], 0, 100, 80),
      region,
    },
    smart: {
      available: `SmartMotionDetect[${i}].Enable` in smd,
      enable: bool(smd[`SmartMotionDetect[${i}].Enable`]),
      human: bool(smd[`SmartMotionDetect[${i}].ObjectTypes.Human`]),
      vehicle: bool(smd[`SmartMotionDetect[${i}].ObjectTypes.Vehicle`]),
      level: SMD_LEVELS.includes(smd[`SmartMotionDetect[${i}].Sensitivity`]) ? smd[`SmartMotionDetect[${i}].Sensitivity`] : 'Middle',
    },
    covers,
    preRecord: int(rec[`Record[${i}].PreRecord`], 0, 30, 2),
    blind: bool(bd[`BlindDetect[${i}].Enable`]),
    loss: bool(ld[`LossDetect[${i}].Enable`]),
    _raw: { ...vc, ...md, ...smd, ...vw, ...rec, ...bd, ...ld },
  };
}

// Converte o que veio da tela em pares chave=valor, sempre dentro dos limites aceitos pelo DVR.
function channelPairs(ch, m) {
  const i = ch - 1;
  const pairs = [];
  const add = (k, v) => pairs.push([k, String(v)]);
  if (m.color) {
    add(`VideoColor[${i}][0].Brightness`, int(m.color.brightness, 0, 100, 50));
    add(`VideoColor[${i}][0].Contrast`, int(m.color.contrast, 0, 100, 50));
    add(`VideoColor[${i}][0].Saturation`, int(m.color.saturation, 0, 100, 50));
    add(`VideoColor[${i}][0].Acutance`, int(m.color.sharpness, 0, 15, 1));
  }
  if (m.motion) {
    add(`MotionDetect[${i}].Enable`, m.motion.enable === true);
    add(`MotionDetect[${i}].MotionDetectWindow[0].Sensitive`, int(m.motion.sensitivity, 0, 100, 80));
    if (Array.isArray(m.motion.region) && m.motion.region.length === ROWS) {
      m.motion.region.forEach((v, r) => add(`MotionDetect[${i}].MotionDetectWindow[0].Region[${r}]`, int(v, 0, FULL_ROW, 0)));
    }
  }
  if (m.smart && m.smart.available) {
    add(`SmartMotionDetect[${i}].Enable`, m.smart.enable === true);
    add(`SmartMotionDetect[${i}].ObjectTypes.Human`, m.smart.human === true);
    add(`SmartMotionDetect[${i}].ObjectTypes.Vehicle`, m.smart.vehicle === true);
    add(`SmartMotionDetect[${i}].Sensitivity`, SMD_LEVELS.includes(m.smart.level) ? m.smart.level : 'Middle');
  }
  if (Array.isArray(m.covers)) {
    m.covers.slice(0, COVERS).forEach((c, k) => {
      const x = int(c.x, 0, 8191, 0);
      const y = int(c.y, 0, 8191, 0);
      const x2 = int(c.x + c.w, 0, 8191, x);
      const y2 = int(c.y + c.h, 0, 8191, y);
      const on = c.on === true && x2 - x > 30 && y2 - y > 30;
      add(`VideoWidget[${i}].Covers[${k}].EncodeBlend`, on);
      add(`VideoWidget[${i}].Covers[${k}].PreviewBlend`, on);
      if (on) {
        [[x, y], [x2, y], [x2, y2], [x, y2]].forEach(([px, py], p) => {
          add(`VideoWidget[${i}].Covers[${k}].Polygon[${p}][0]`, px);
          add(`VideoWidget[${i}].Covers[${k}].Polygon[${p}][1]`, py);
        });
      }
    });
  }
  if (m.preRecord != null) add(`Record[${i}].PreRecord`, int(m.preRecord, 0, 30, 2));
  if (m.blind != null) add(`BlindDetect[${i}].Enable`, m.blind === true);
  if (m.loss != null) add(`LossDetect[${i}].Enable`, m.loss === true);
  return pairs;
}

// ---------- prévia da imagem ----------
// Enquanto o usuário mexe nos controles, a cor vai para o DVR só para ver o efeito na foto.
// Os valores originais ficam em dvr-previa.json até Salvar (vira alteração normal, com desfazer)
// ou Descartar (volta o original). Se o app fechar no meio, restorePending() volta ao abrir.
const previewFile = () => path.join(dir(), 'dvr-previa.json');
function readPending() { try { return JSON.parse(fs.readFileSync(previewFile(), 'utf8')); } catch { return {}; } }
function writePending(p) {
  fs.mkdirSync(dir(), { recursive: true });
  if (Object.keys(p).length) fs.writeFileSync(previewFile(), JSON.stringify(p), { mode: 0o600 });
  else fs.rmSync(previewFile(), { force: true });
}

async function previewColor(client, ch, color) {
  const pairs = channelPairs(ch, { color });
  const pending = readPending();
  if (!pending[ch]) {
    const cur = await getConfig(client, 'VideoColor');
    pending[ch] = pairs.map(([k]) => [k, cur[k] ?? '']);
    writePending(pending);
  }
  await setConfig(client, pairs);
}

async function endPreview(client, ch) {
  const pending = readPending();
  if (!pending[ch]) return false;
  await setConfig(client, pending[ch]);
  delete pending[ch];
  writePending(pending);
  return true;
}

async function restorePending(client) {
  const pending = readPending();
  for (const ch of Object.keys(pending)) await endPreview(client, Number(ch));
}

async function writeChannel(client, ch, model, name) {
  const cur = await readChannel(client, ch);
  // Com prévia em andamento, o "antes" do histórico é o valor original, não o da prévia.
  const pending = readPending();
  if (pending[ch]) for (const [k, v] of pending[ch]) cur._raw[k] = v;
  const pairs = channelPairs(ch, model);
  const groups = [...new Set(pairs.map(([k]) => k.split('[')[0]))];
  const entry = await apply(client, { label: `Ajustes da câmera ${name || ch}`, groups, pairs, current: cur._raw });
  if (pending[ch]) { delete pending[ch]; writePending(pending); }
  return { entry, model: await readChannel(client, ch) };
}

// ---------- DVR (geral) ----------
async function readGeneral(client) {
  const [ntp, p2p, users, now, sys] = await Promise.all([
    getConfig(client, 'NTP'),
    getConfig(client, 'T2UServer'),
    client.getText('/cgi-bin/userManager.cgi?action=getUserInfoAll').then(kv),
    client.currentTime(),
    client.systemInfo().catch(() => ({})),
  ]);
  const list = [];
  for (let u = 0; u < 32 && users[`users[${u}].Name`]; u++) {
    list.push({ name: users[`users[${u}].Name`], group: users[`users[${u}].Group`], reserved: bool(users[`users[${u}].Reserved`]) });
  }
  return {
    now,
    pcNow: (() => { const d = new Date(); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()) / 1000; })(),
    ntp: { enable: bool(ntp['NTP.Enable']), address: ntp['NTP.Address'] || '' },
    p2p: { available: 'T2UServer[0].Enable' in p2p, enable: bool(p2p['T2UServer[0].Enable']) },
    users: list,
    model: sys.deviceType || '',
    _raw: { ...ntp, ...p2p },
  };
}

async function setNtp(client, { enable, address }) {
  const cur = await getConfig(client, 'NTP');
  const addr = String(address || 'a.ntp.br').trim();
  if (!/^[a-zA-Z0-9.-]{1,253}$/.test(addr)) throw new Error('Servidor de horário inválido');
  return apply(client, { label: enable ? `Horário automático ligado (${addr})` : 'Horário automático desligado', groups: ['NTP'],
    pairs: [['NTP.Enable', String(enable === true)], ['NTP.Address', addr]], current: cur });
}

async function setP2p(client, enable) {
  const cur = await getConfig(client, 'T2UServer');
  if (!('T2UServer[0].Enable' in cur)) throw new Error('Este DVR não tem a nuvem Intelbras');
  return apply(client, { label: enable ? 'Nuvem Intelbras (P2P) ligada' : 'Nuvem Intelbras (P2P) desligada', groups: ['T2UServer'],
    pairs: [['T2UServer[0].Enable', String(enable === true)]], current: cur });
}

// Acerta o relógio do DVR com o do computador (horário local, sem fuso: o DVR guarda assim).
async function syncClock(client) {
  const d = new Date();
  const naive = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()) / 1000;
  const before = await client.currentTime();
  const r = await client.getText(`/cgi-bin/global.cgi?action=setCurrentTime&time=${encodeURIComponent(fromSec(naive))}`);
  if (!/OK/.test(r)) throw new Error('O DVR recusou o novo horário');
  const after = await client.currentTime();
  // was: quanto o DVR estava fora (negativo = atrasado); diff: quanto ficou fora depois de acertar.
  return { was: Math.round(before - naive), after, diff: Math.round(after - naive) };
}

// Usuário só de visualização: ao vivo e gravações de todas as câmeras, sem mudar nada no DVR.
async function addViewer(client, { name, password, channels }) {
  if (!/^[a-zA-Z0-9_]{3,15}$/.test(name || '')) throw new Error('Nome: 3 a 15 letras, números ou _');
  if (typeof password !== 'string' || password.length < 8 || !/[a-zA-Z]/.test(password) || !/\d/.test(password)) {
    throw new Error('Senha: pelo menos 8 caracteres, com letras e números');
  }
  const n = int(channels, 1, 32, 8);
  const p = (x) => String(x).padStart(2, '0');
  const auths = [];
  for (let c = 1; c <= n; c++) auths.push(`Monitor_${p(c)}`);
  for (let c = 1; c <= n; c++) auths.push(`Replay_${p(c)}`);
  const q = [['action', 'addUser'], ['user.Name', name], ['user.Password', password], ['user.Group', 'user'],
    ['user.Sharable', 'true'], ['user.Reserved', 'false'], ['user.Memo', 'Visor DVR (só visualização)'],
    ...auths.map((a, i) => [`user.AuthorityList[${i}]`, a])]
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  const r = await client.getText(`/cgi-bin/userManager.cgi?${q}`);
  if (!/OK/.test(r)) throw new Error(`O DVR recusou o usuário: ${r.trim().slice(0, 80)}`);
}

async function deleteUser(client, name) {
  const g = await readGeneral(client);
  const u = g.users.find((x) => x.name === name);
  if (!u) throw new Error('Usuário não encontrado');
  if (u.reserved || u.group === 'admin') throw new Error('O app não apaga administradores');
  const r = await client.getText(`/cgi-bin/userManager.cgi?action=deleteUser&name=${encodeURIComponent(name)}`);
  if (!/OK/.test(r)) throw new Error('O DVR recusou apagar o usuário');
}

async function reboot(client) {
  const r = await client.getText('/cgi-bin/magicBox.cgi?action=reboot');
  if (!/OK/.test(r)) throw new Error('O DVR recusou reiniciar');
}

// Log do DVR (eventos, logins, erros) de um dia, do mais recente para o mais antigo.
async function readLog(client, day) {
  const a = encodeURIComponent(fromSec(day));
  const b = encodeURIComponent(fromSec(day + 86399));
  const token = kv(await client.getText(`/cgi-bin/log.cgi?action=startFind&condition.StartTime=${a}&condition.EndTime=${b}`)).token;
  if (!token) return [];
  const items = [];
  try {
    for (let guard = 0; guard < 20; guard++) {
      const text = await client.getText(`/cgi-bin/log.cgi?action=doFind&token=${token}&count=100`);
      // O campo Detail tem quebras de linha: junta as linhas que não começam com "items[".
      const lines = [];
      for (const l of text.split(/\r?\n/)) {
        if (/^items\[\d+\]\./.test(l) || /^found=/.test(l) || !lines.length) lines.push(l);
        else lines[lines.length - 1] += `\n${l}`;
      }
      const f = {};
      for (const l of lines) { const i = l.indexOf('='); if (i > 0) f[l.slice(0, i)] = l.slice(i + 1); }
      const found = Number(f.found) || 0;
      for (let i = 0; i < found; i++) {
        const t = f[`items[${i}].Time`];
        if (!t) continue;
        items.push({
          t: toSec(t),
          type: f[`items[${i}].Type`] || '',
          user: f[`items[${i}].User`] || '',
          detail: (f[`items[${i}].Detail`] || '').trim(),
          code: f[`items[${i}].ReserveType`] || '',
        });
      }
      if (found < 100) break;
    }
  } finally {
    await client.getText(`/cgi-bin/log.cgi?action=stopFind&token=${token}`).catch(() => {});
  }
  return items.sort((x, y) => y.t - x.t);
}

// ---------- histórico de alterações ----------
function journal() {
  return readJournal().slice().reverse().map(({ id, when, label, before, undone }) => ({ id, when, label, count: before.length, undone: Boolean(undone) }));
}

async function undo(client, id) {
  const list = readJournal();
  const e = list.find((x) => x.id === id);
  if (!e) throw new Error('Alteração não encontrada');
  if (e.undone) throw new Error('Essa alteração já foi desfeita');
  await backup(client, e.groups);
  await setConfig(client, e.before);
  e.undone = Date.now();
  writeJournal(list);
  return e.label;
}

module.exports = {
  apply, getConfig, kv, int, bool,
  COLS, ROWS, readChannel, writeChannel, previewColor, endPreview, restorePending, readGeneral, setNtp, setP2p, syncClock,
  addViewer, deleteUser, reboot, readLog, journal, undo,
};
