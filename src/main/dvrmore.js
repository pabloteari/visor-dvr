'use strict';
// Mais ajustes do DVR: gravação e qualidade por câmera, nomes, saúde do HD, e-mail de alerta,
// rede, reinício automático, senhas, exportar configuração e versão. As gravações usam o mesmo
// histórico com desfazer de dvrsettings.js.
const { apply, getConfig, kv, int, bool, readLog } = require('./dvrsettings');

// Agenda: bits do primeiro horário de cada dia (1 = contínua, 2 = movimento, 4 = alarme).
const MODES = { both: 3, continuous: 1, motion: 2 };
const FULL_DAY = '00:00:00-23:59:59';
// Resoluções aceitas por este DVR (nomes da página do DVR).
const RES = { '1080N': [960, 1080], '960H': [960, 480], D1: [704, 480], CIF: [352, 240], '720P': [1280, 720] };
const resName = (w, h) => Object.entries(RES).find(([, [a, b]]) => a === w && b === h)?.[0] || `${w}x${h}`;

async function caps(client, ch) {
  const t = kv(await client.getText(`/cgi-bin/encode.cgi?action=getConfigCaps&channel=${ch}`).catch(() => ''));
  const p = 'caps[0].MainFormat[0].Video.';
  const br = (t[`${p}BitRateOptions`] || '320,4096').split(',').map(Number);
  const fpsMax = Number(t[`${p}FPSMax`]) || 15;
  return {
    resolutions: (t[`${p}ResolutionTypes`] || '1080N,960H,D1,CIF').split(',').filter((r) => RES[r]),
    fpsMax: fpsMax > 0 ? fpsMax : 15,
    bitRate: [br[0] || 320, br[1] || 4096],
    codecs: (t[`${p}CompressionTypes`] || 'H.264,H.265').split(','),
  };
}

// ---------- gravação e qualidade ----------
async function readRecording(client, channels) {
  const [rm, rec, enc, titles] = await Promise.all(['RecordMode', 'Record', 'Encode', 'ChannelTitle'].map((n) => getConfig(client, n)));
  const out = [];
  for (const ch of channels) {
    const i = ch - 1;
    const p = `Encode[${i}].MainFormat[0].Video.`;
    // Modo simples se todos os dias são "o dia inteiro" com o mesmo tipo e sem outros horários.
    let mode = 'custom';
    const first = rec[`Record[${i}].TimeSection[0][0]`] || '';
    const sameAll = [0, 1, 2, 3, 4, 5, 6].every((d) => rec[`Record[${i}].TimeSection[${d}][0]`] === first &&
      [1, 2, 3, 4, 5].every((s) => /^0 /.test(rec[`Record[${i}].TimeSection[${d}][${s}]`] || '0 ')));
    if (sameAll && first.endsWith(FULL_DAY)) {
      const bits = Number(first.split(' ')[0]);
      mode = Object.entries(MODES).find(([, v]) => v === bits)?.[0] || 'custom';
    }
    const recMode = Number(rm[`RecordMode[${i}].Mode`]); // 0 = pela agenda, 1 = manual, 2 = desligada
    const w = int(enc[`${p}Width`], 0, 4000, 960);
    const h = int(enc[`${p}Height`], 0, 4000, 1080);
    const e = `Encode[${i}].ExtraFormat[0].Video.`;
    out.push({
      channel: ch,
      name: titles[`ChannelTitle[${i}].Name`] || `Canal ${ch}`,
      // Versão leve gravada junto (RecordMode ModeExtra1: 0 = pela agenda, 2 = desligada).
      light: rm[`RecordMode[${i}].ModeExtra1`] !== undefined && rm[`RecordMode[${i}].ModeExtra1`] !== '2',
      lightKbps: int(enc[`${e}BitRate`], 0, 8192, 160),
      record: recMode === 2 ? 'off' : recMode === 1 ? 'manual' : mode,
      resolution: resName(w, h),
      fps: int(enc[`${p}FPS`], 1, 30, 15),
      bitRate: int(enc[`${p}BitRate`], 64, 8192, 1280),
      control: enc[`${p}BitRateControl`] === 'VBR' ? 'VBR' : 'CBR',
      codec: enc[`${p}Compression`] || 'H.265',
      caps: await caps(client, ch),
    });
  }
  return { cams: out, _raw: { ...rm, ...rec, ...enc, ...titles } };
}

const NAME_OK = /^[^<>"'&\\/=;]{1,31}$/;

async function writeRecording(client, cams) {
  if (!Array.isArray(cams) || !cams.length) throw new Error('nada para salvar');
  const chans = cams.map((c) => int(c.channel, 1, 32, 0)).filter(Boolean);
  const cur = await readRecording(client, chans);
  const pairs = [];
  const add = (k, v) => pairs.push([k, String(v)]);
  for (const c of cams) {
    const i = int(c.channel, 1, 32, 1) - 1;
    const now = cur.cams.find((x) => x.channel === i + 1);
    if (!now) continue;
    const name = String(c.name || '').trim();
    if (name && name !== now.name) {
      if (!NAME_OK.test(name)) throw new Error(`Nome inválido para a câmera ${i + 1} (até 31 letras, sem < > " ' & / = ;)`);
      add(`ChannelTitle[${i}].Name`, name);
    }
    if (c.record !== now.record && c.record !== 'custom' && c.record !== 'manual') {
      if (c.record === 'off') {
        add(`RecordMode[${i}].Mode`, 2);
      } else if (MODES[c.record]) {
        add(`RecordMode[${i}].Mode`, 0);
        for (let d = 0; d < 7; d++) {
          add(`Record[${i}].TimeSection[${d}][0]`, `${MODES[c.record]} ${FULL_DAY}`);
          for (let s = 1; s < 6; s++) add(`Record[${i}].TimeSection[${d}][${s}]`, `0 ${FULL_DAY}`);
        }
      }
    }
    if (typeof c.light === 'boolean' && c.light !== now.light) add(`RecordMode[${i}].ModeExtra1`, c.light ? 0 : 2);
    const p = `Encode[${i}].MainFormat[0].Video.`;
    const k = now.caps;
    if (c.resolution !== now.resolution && k.resolutions.includes(c.resolution)) {
      add(`${p}Width`, RES[c.resolution][0]);
      add(`${p}Height`, RES[c.resolution][1]);
    }
    const fps = int(c.fps, 1, k.fpsMax, now.fps);
    if (fps !== now.fps) { add(`${p}FPS`, fps); add(`${p}GOP`, fps * 2); }
    const br = int(c.bitRate, k.bitRate[0], k.bitRate[1], now.bitRate);
    if (br !== now.bitRate) add(`${p}BitRate`, br);
    if (['CBR', 'VBR'].includes(c.control) && c.control !== now.control) add(`${p}BitRateControl`, c.control);
    if (k.codecs.includes(c.codec) && c.codec !== now.codec) add(`${p}Compression`, c.codec);
  }
  const groups = [...new Set(pairs.map(([key]) => key.split('[')[0]))];
  if (!pairs.length) return null;
  return apply(client, { label: 'Gravação e qualidade das câmeras', groups, pairs, current: cur._raw });
}

// ---------- saúde do HD ----------
// O DVR não tem um comando de saúde do disco; ele grava a leitura S.M.A.R.T no registro.
function parseSmart(items) {
  const rows = [];
  let model = '';
  let serial = '';
  for (const it of items) {
    for (const line of it.detail.split('\n')) {
      const m = /^Modelo:(.*)$/.exec(line.trim());
      if (m) model = m[1].trim();
      const s = /^No\.:(.*)$/.exec(line.trim());
      if (s) serial = s[1].trim();
      // "194     0                96       :87         OK             Temperature"
      const r = /^(\d+)\s+(\d+)\s+(\d+)\s*:\s*(\d+)\s+(\S+)\s+(.+)$/.exec(line.trim());
      if (r && !rows.some((x) => x.id === Number(r[1]))) {
        rows.push({ id: Number(r[1]), threshold: Number(r[2]), value: Number(r[3]), worst: Number(r[4]), status: r[5], name: r[6].trim() });
      }
    }
  }
  return { model, serial, rows: rows.sort((a, b) => a.id - b.id) };
}

// Atributos que indicam disco gastando (setores ruins) mesmo com o status "OK".
const WATCH = { 5: 'setores realocados', 197: 'setores pendentes', 198: 'setores irrecuperáveis' };

async function storageHealth(client, now) {
  const info = kv(await client.getText('/cgi-bin/storageDevice.cgi?action=getDeviceAllInfo'));
  const disks = [];
  for (let d = 0; d < 8 && info[`list.info[${d}].Name`]; d++) {
    let total = 0;
    let used = 0;
    let errors = 0;
    for (let p = 0; p < 16 && info[`list.info[${d}].Detail[${p}].Path`]; p++) {
      total += Number(info[`list.info[${d}].Detail[${p}].TotalBytes`]) || 0;
      used += Number(info[`list.info[${d}].Detail[${p}].UsedBytes`]) || 0;
      if (bool(info[`list.info[${d}].Detail[${p}].IsError`])) errors++;
    }
    disks.push({ name: info[`list.info[${d}].Name`], state: info[`list.info[${d}].State`] || '', total, used, errorParts: errors });
  }
  // Última leitura S.M.A.R.T dos últimos 3 dias (o DVR registra duas vezes por dia).
  const day = Math.floor(now / 86400) * 86400;
  let smartItems = [];
  for (let back = 0; back < 3 && !smartItems.length; back++) {
    const log = await readLog(client, day - back * 86400).catch(() => []);
    const s = log.filter((x) => /SMART/.test(x.code));
    if (s.length) smartItems = s.filter((x) => x.t === s[0].t);
  }
  const smart = parseSmart(smartItems);
  smart.when = smartItems[0]?.t || null;
  const problems = [];
  for (const d of disks) {
    if (d.state && d.state !== 'Success') problems.push(`HD ${d.name}: estado "${d.state}"`);
    if (d.errorParts) problems.push(`HD ${d.name}: ${d.errorParts} partição(ões) com erro`);
  }
  for (const r of smart.rows) if (r.status !== 'OK') problems.push(`S.M.A.R.T ${r.name}: ${r.status}`);
  if (!disks.length) problems.push('Nenhum HD encontrado');
  return { disks, smart, problems, watch: WATCH };
}

// ---------- alerta do celular (Guardian) ----------
// Duas partes: no DVR, "MessageEnable" de cada evento por câmera (o DVR manda o alerta para a nuvem);
// no celular, o Guardian assina quais eventos e câmeras quer receber (fica em MobilePushNotification,
// e só o Guardian muda: o DVR recusa alterações feitas por fora). O app mostra as duas.
const PUSH_EVENTS = { VideoMotion: 'movimento', SmartMotionHuman: 'pessoa', SmartMotionVehicle: 'veículo', VideoBlind: 'câmera tampada',
  VideoLoss: 'sem sinal', CrossRegionDetection: 'cerca virtual', CrossLineDetection: 'linha virtual', StorageNotExist: 'sem HD',
  StorageFailure: 'falha no HD', StorageLowSpace: 'HD cheio' };

async function readPush(client) {
  const [md, bd, ld, mp] = await Promise.all(['MotionDetect', 'BlindDetect', 'LossDetect', 'MobilePushNotification'].map((n) => getConfig(client, n)));
  const channels = {};
  for (let i = 0; i < 16 && `MotionDetect[${i}].Enable` in md; i++) {
    channels[i + 1] = {
      motion: bool(md[`MotionDetect[${i}].EventHandler.MessageEnable`]),
      problem: bool(bd[`BlindDetect[${i}].EventHandler.MessageEnable`]) || bool(ld[`LossDetect[${i}].EventHandler.MessageEnable`]),
    };
  }
  // Celulares cadastrados: só os eventos e câmeras assinados (sem identificadores).
  const phones = new Map();
  for (const [k, v] of Object.entries(mp)) {
    const m = /^MobilePushNotification\.(.+)\.Subscribes\[(\d+)\]\.(Code|Indexs\[\d+\])$/.exec(k);
    if (!m) continue;
    if (!phones.has(m[1])) phones.set(m[1], {});
    const subs = phones.get(m[1]);
    const s = subs[m[2]] || (subs[m[2]] = { code: '', channels: [] });
    if (m[3] === 'Code') s.code = v;
    else if (v !== '') s.channels.push(Number(v) + 1);
  }
  const list = [...phones.values()].map((subs) => Object.values(subs).filter((s) => s.code).map((s) => ({
    code: s.code, label: PUSH_EVENTS[s.code] || s.code, channels: s.channels.sort((a, b) => a - b),
  })));
  return { channels, phones: list, _raw: { ...md, ...bd, ...ld } };
}

async function writePush(client, channels) {
  const cur = await readPush(client);
  const pairs = [];
  for (const [ch, v] of Object.entries(channels)) {
    const i = int(ch, 1, 32, 1) - 1;
    if (!(`MotionDetect[${i}].EventHandler.MessageEnable` in cur._raw)) continue;
    pairs.push([`MotionDetect[${i}].EventHandler.MessageEnable`, String(v.motion === true)]);
    pairs.push([`BlindDetect[${i}].EventHandler.MessageEnable`, String(v.problem === true)]);
    pairs.push([`LossDetect[${i}].EventHandler.MessageEnable`, String(v.problem === true)]);
  }
  return apply(client, { label: 'Alertas para o celular (Guardian)', groups: ['MotionDetect', 'BlindDetect', 'LossDetect'], pairs, current: cur._raw });
}

// ---------- e-mail de alerta do DVR ----------
const EMAIL_KEYS = ['Enable', 'Address', 'Port', 'UserName', 'SendAddress', 'Title', 'SslEnable', 'TlsEnable', 'Authentication', 'AttachEnable', 'SendInterv'];

async function readEmail(client) {
  const [em, md, bd, ld] = await Promise.all(['Email', 'MotionDetect', 'BlindDetect', 'LossDetect'].map((n) => getConfig(client, n)));
  const receivers = [0, 1, 2].map((i) => em[`Email.Receivers[${i}]`]).map((r) => (r && r !== 'none' ? r : ''));
  const per = {};
  for (let i = 0; i < 16 && `MotionDetect[${i}].Enable` in md; i++) {
    per[i + 1] = {
      motion: bool(md[`MotionDetect[${i}].EventHandler.MailEnable`]),
      problem: bool(bd[`BlindDetect[${i}].EventHandler.MailEnable`]) || bool(ld[`LossDetect[${i}].EventHandler.MailEnable`]),
    };
  }
  return {
    enable: bool(em['Email.Enable']),
    server: em['Email.Address'] || '',
    port: int(em['Email.Port'], 1, 65535, 587),
    user: em['Email.UserName'] || '',
    hasPassword: Boolean(em['Email.Password']),
    from: em['Email.SendAddress'] || '',
    to: receivers,
    title: em['Email.Title'] || 'ALERTA DVR',
    security: bool(em['Email.SslEnable']) ? 'ssl' : bool(em['Email.TlsEnable']) ? 'tls' : 'none',
    attach: bool(em['Email.AttachEnable']),
    interval: int(em['Email.SendInterv'], 0, 3600, 120),
    channels: per,
    _raw: { ...em, ...md, ...bd, ...ld },
  };
}

const EMAIL_RE = /^[^\s@<>"'&;]+@[^\s@<>"'&;]+\.[^\s@<>"'&;]+$/;
async function writeEmail(client, m) {
  const cur = await readEmail(client);
  const pairs = [];
  const add = (k, v) => pairs.push([k, String(v)]);
  add('Email.Enable', m.enable === true);
  const server = String(m.server || '').trim();
  if (m.enable && !/^[a-zA-Z0-9.-]{3,253}$/.test(server)) throw new Error('Servidor de e-mail inválido (ex.: smtp.gmail.com)');
  add('Email.Address', server);
  add('Email.Port', int(m.port, 1, 65535, 587));
  const user = String(m.user || '').trim();
  if (/[<>"'&;]/.test(user)) throw new Error('Usuário de e-mail inválido');
  add('Email.UserName', user);
  add('Email.Authentication', user !== '');
  if (typeof m.password === 'string' && m.password) add('Email.Password', m.password);
  const from = String(m.from || '').trim();
  if (from && !EMAIL_RE.test(from)) throw new Error('E-mail do remetente inválido');
  add('Email.SendAddress', from);
  const to = (Array.isArray(m.to) ? m.to : []).map((x) => String(x || '').trim()).slice(0, 3);
  for (const t of to) if (t && !EMAIL_RE.test(t)) throw new Error(`E-mail inválido: ${t}`);
  if (m.enable && !to.some(Boolean)) throw new Error('Informe pelo menos um e-mail para receber os alertas');
  for (let i = 0; i < 3; i++) add(`Email.Receivers[${i}]`, to[i] || 'none');
  const title = String(m.title || 'ALERTA DVR').trim().slice(0, 63);
  if (/[<>"'&;]/.test(title)) throw new Error('Assunto inválido');
  add('Email.Title', title);
  add('Email.SslEnable', m.security === 'ssl');
  add('Email.TlsEnable', m.security === 'tls');
  add('Email.AttachEnable', m.attach === true);
  add('Email.SendInterv', int(m.interval, 0, 3600, 120));
  for (const [ch, v] of Object.entries(m.channels || {})) {
    const i = int(ch, 1, 32, 1) - 1;
    if (!(`MotionDetect[${i}].Enable` in cur._raw)) continue;
    add(`MotionDetect[${i}].EventHandler.MailEnable`, v.motion === true);
    add(`BlindDetect[${i}].EventHandler.MailEnable`, v.problem === true);
    add(`LossDetect[${i}].EventHandler.MailEnable`, v.problem === true);
  }
  const groups = [...new Set(pairs.map(([k]) => k.split('[')[0].split('.')[0]))];
  // A senha não vai para o histórico: ao desfazer, o DVR mantém a senha atual.
  const entry = await apply(client, { label: m.enable ? 'E-mail de alerta do DVR' : 'E-mail de alerta do DVR desligado', groups,
    pairs, current: cur._raw, secret: ['Email.Password'] });
  return entry;
}

// ---------- rede ----------
async function readNetwork(client) {
  const n = await getConfig(client, 'Network');
  return {
    dhcp: bool(n['Network.eth0.DhcpEnable']),
    ip: n['Network.eth0.IPAddress'] || '',
    mask: n['Network.eth0.SubnetMask'] || '',
    gateway: n['Network.eth0.DefaultGateway'] || '',
    dns: [n['Network.eth0.DnsServers[0]'] || '', n['Network.eth0.DnsServers[1]'] || ''],
    mac: n['Network.eth0.PhysicalAddress'] || '',
    _raw: n,
  };
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const toInt = (ip) => ip.split('.').reduce((a, b) => a * 256 + Number(b), 0);

// Fixa o IP do DVR. Só aceita um endereço livre na mesma rede do DVR, fora da faixa usual do DHCP.
async function setStaticIp(client, { ip, isFree }) {
  const cur = await readNetwork(client);
  if (!IPV4.test(ip || '')) throw new Error('IP inválido');
  if (!IPV4.test(cur.mask) || !IPV4.test(cur.gateway)) throw new Error('Não consegui ler a rede atual do DVR');
  const mask = toInt(cur.mask);
  if ((toInt(ip) & mask) !== (toInt(cur.gateway) & mask)) throw new Error(`O IP precisa estar na mesma rede do DVR (${cur.gateway} / ${cur.mask})`);
  const host = toInt(ip) & ~mask & 0xffffffff;
  if (host === 0 || host === (~mask & 0xffffffff) || ip === cur.gateway) throw new Error('Esse endereço não pode ser usado');
  if (ip !== cur.ip && !(await isFree(ip))) throw new Error(`O IP ${ip} já está em uso por outro aparelho`);
  const pairs = [['Network.eth0.DhcpEnable', 'false'], ['Network.eth0.IPAddress', ip],
    ['Network.eth0.SubnetMask', cur.mask], ['Network.eth0.DefaultGateway', cur.gateway]];
  // O DVR troca de endereço logo depois de responder: não dá para conferir relendo no IP antigo.
  return apply(client, { label: `IP fixo do DVR: ${ip}`, groups: ['Network'], pairs, current: cur._raw, verify: false });
}

async function setDhcp(client) {
  const cur = await readNetwork(client);
  return apply(client, { label: 'DVR volta a pegar IP automático (DHCP)', groups: ['Network'],
    pairs: [['Network.eth0.DhcpEnable', 'true']], current: cur._raw, verify: false });
}

// ---------- manutenção ----------
async function readMaintenance(client) {
  const a = await getConfig(client, 'AutoMaintain');
  // AutoRebootDay: -1 nunca, 0 todo dia, 1 domingo, 2 segunda … 7 sábado (como na página do DVR).
  const day = int(a['AutoMaintain.AutoRebootDay'], -1, 7, -1);
  return {
    reboot: bool(a['AutoMaintain.AutoRebootEnable']) && day !== -1,
    day: day === -1 ? 1 : day,
    hour: int(a['AutoMaintain.AutoRebootHour'], 0, 23, 2),
    minute: int(a['AutoMaintain.AutoRebootMinute'], 0, 59, 0),
    _raw: a,
  };
}

async function writeMaintenance(client, m) {
  const cur = await readMaintenance(client);
  const on = m.reboot === true;
  const day = on ? int(m.day, 0, 7, cur.day) : -1;
  return apply(client, {
    label: m.reboot ? 'Reinício automático do DVR' : 'Reinício automático do DVR desligado',
    groups: ['AutoMaintain'],
    pairs: [['AutoMaintain.AutoRebootEnable', String(on)], ['AutoMaintain.AutoRebootDay', String(day)],
      ['AutoMaintain.AutoRebootHour', String(int(m.hour, 0, 23, 2))], ['AutoMaintain.AutoRebootMinute', String(int(m.minute, 0, 59, 0))]],
    current: cur._raw,
  });
}

// ---------- senhas ----------
const strong = (p) => typeof p === 'string' && p.length >= 8 && p.length <= 32 && /[a-zA-Z]/.test(p) && /\d/.test(p) && !/[&=;"'<>\s]/.test(p);
async function changePassword(client, { name, oldPassword, newPassword }) {
  if (!/^[a-zA-Z0-9_]{1,31}$/.test(name || '')) throw new Error('Usuário inválido');
  if (!strong(newPassword)) throw new Error('Senha nova: 8 a 32 caracteres, com letras e números, sem espaços nem & = ; " \' < >');
  if (!oldPassword) throw new Error('Informe a senha atual');
  const q = [['action', 'modifyPassword'], ['name', name], ['pwd', newPassword], ['pwdOld', oldPassword]]
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  const r = await client.getText(`/cgi-bin/userManager.cgi?${q}`).catch((e) => {
    if (e.status === 400) throw new Error('A senha atual não confere');
    throw e;
  });
  if (!/OK/.test(r)) throw new Error('O DVR recusou a troca de senha');
}

// ---------- versão e exportar configuração ----------
async function readVersion(client) {
  const g = (u) => client.getText(u).then((t) => kv(t)).catch(() => ({}));
  const [sw, hw, type] = await Promise.all([
    g('/cgi-bin/magicBox.cgi?action=getSoftwareVersion'), g('/cgi-bin/magicBox.cgi?action=getHardwareVersion'),
    g('/cgi-bin/magicBox.cgi?action=getDeviceType')]);
  const [version, build] = String(sw.version || '').split(',build:');
  return { model: type.type || '', firmware: version || '', build: build || '', hardware: hw.version || '' };
}

async function exportConfig(client) {
  const res = await client.rawGet('/cgi-bin/Config.backup?action=All', { timeout: 60000 });
  const chunks = [];
  for await (const c of res) chunks.push(c);
  if (res.statusCode !== 200) throw new Error(`O DVR recusou exportar (HTTP ${res.statusCode})`);
  const buf = Buffer.concat(chunks);
  JSON.parse(buf.toString('utf8')); // confere que veio a configuração inteira (JSON válido)
  return buf;
}

module.exports = {
  RES, readRecording, writeRecording, readPush, writePush, storageHealth, readEmail, writeEmail, readNetwork, setStaticIp, setDhcp,
  readMaintenance, writeMaintenance, changePassword, readVersion, exportConfig,
};
