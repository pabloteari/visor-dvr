'use strict';
const path = require('node:path');
const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, nativeImage, Notification, powerMonitor, nativeTheme, powerSaveBlocker } = require('electron');
const { DahuaClient } = require('./dahua');
const { StreamServer, SPEEDS } = require('./streams');
const { exportClips, snapshot, thumbnail, rotateJpeg, safeName } = require('./exporter');
const timelapse = require('./timelapse');
const config = require('./config');
const autostart = require('./autostart');
const { MiniWindow } = require('./mini');
const { findDvr, probe } = require('./discovery');
const { EventListener } = require('./events');
const { Alerts } = require('./alerts');
const dvrset = require('./dvrsettings');
const dvrmore = require('./dvrmore');
const net = require('node:net');
const fs = require('node:fs');

app.setName('Visor DVR');
// Datas e horas no formato brasileiro, independente do idioma do sistema.
app.commandLine.appendSwitch('lang', 'pt-BR');

let cfg;
let client = null;
let streams;
let win;
let tray = null;
let quitting = false;
const mini = new MiniWindow({ getConfig: () => cfg, saveConfig: config.save });
let channelNames = {};
// Senha de administrador digitada no painel quando o app usa um usuário só de visualização.
// Fica só na memória enquanto o app estiver aberto (nunca é salva).
let adminCreds = null;
let timelapseJob = null;   // AbortController do timelapse em andamento
let monitorBlocker = null; // impede a tela de apagar no modo monitor

const getClient = () => {
  if (!client) {
    if (!cfg.host || !cfg.pass) throw new Error('Configure o endereço, usuário e senha do DVR.');
    client = new DahuaClient({ host: cfg.host, user: cfg.user, pass: cfg.pass });
  }
  return client;
};

// --- DVR que muda de IP ---
// Guarda a identificação do DVR (realm, lido sem senha, e número de série) e, se o endereço salvo
// parar de responder ou passar a ser outro aparelho, procura o DVR nas redes locais.
const NET_ERR = /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EHOSTDOWN|ECONNRESET|tempo esgotado|não suportada|senha incorretos/i;
let relocating = null;
let lastScan = 0;

async function rememberDvr() {
  try {
    const realm = await probe(cfg.host, 3000);
    const serial = (await getClient().systemInfo()).serialNumber || null;
    if (!realm || !serial) return;
    if (cfg.dvrId?.realm === realm && cfg.dvrId?.serial === serial) return;
    cfg.dvrId = { realm, serial };
    config.save(cfg);
  } catch { /* tenta na próxima conexão */ }
}

// O endereço salvo ainda é o nosso DVR? (sem senha: só compara o realm)
async function hostIsOurs() {
  const realm = await probe(cfg.host, 2500);
  if (!realm) return false;
  return !cfg.dvrId?.realm || realm === cfg.dvrId.realm;
}

function relocate({ force = false } = {}) {
  if (relocating) return relocating;
  if (!force && Date.now() - lastScan < 45000) return Promise.resolve(false);
  lastScan = Date.now();
  relocating = (async () => {
    if (!cfg.pass) return false;
    const found = await findDvr({ id: cfg.dvrId || {}, lastHost: cfg.host, user: cfg.user, pass: cfg.pass });
    if (!found) { console.error('[busca] DVR não encontrado na rede'); return false; }
    const changed = found.host !== cfg.host;
    cfg.host = found.host;
    cfg.dvrId = { realm: found.realm, serial: found.serial };
    config.save(cfg);
    if (changed) {
      console.log('[busca] DVR encontrado em', found.host);
      client = null;
      events?.restart();
      for (const w of BrowserWindow.getAllWindows()) w.webContents.send('app:hostChanged', found.host);
    }
    return changed;
  })().catch((e) => { console.error('[busca]', e.message); return false; }).finally(() => { relocating = null; });
  return relocating;
}

// Vigia: a cada 20 s confere (sem senha) se o DVR continua no endereço salvo.
function startWatchdog() {
  setInterval(async () => {
    if (!cfg.host || relocating) return;
    if (!(await hostIsOurs())) relocate();
  }, 20000).unref();
}

// --- eventos em tempo real, avisos e ajustes do DVR ---
let events = null;
let alerts = null;

function openAt(channel, t) {
  showWindow();
  win?.webContents.send('app:openAt', { channel, t });
}

function startEvents() {
  alerts = new Alerts({
    getClient, getConfig: () => cfg, saveConfig: config.save, names: () => channelNames, onClick: openAt,
  });
  events = new EventListener(getClient);
  events.on('event', (ev) => {
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send('dvr:event', ev);
    alerts.handle(ev).catch((e) => console.error('[avisos]', e.message));
  });
  events.on('status', (st) => {
    eventsStatus = st;
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send('dvr:eventsStatus', st);
  });
  events.start();
}
let eventsStatus = { connected: false };

const adminClient = () => (adminCreds ? new DahuaClient({ host: cfg.host, ...adminCreds }) : getClient());
const isForbidden = (e) => e?.status === 403 || /DVR respondeu 403|senha incorretos/.test(e?.message || '');
// Ações que mudam o DVR: com usuário sem permissão, pede a senha de administrador na tela.
async function asAdmin(fn) {
  try {
    return await fn(adminClient());
  } catch (e) {
    if (isForbidden(e)) throw new Error('ADMIN_REQUIRED');
    throw e;
  }
}
const strip = (o) => { if (o && typeof o === 'object') delete o._raw; return o; };

// IP livre na rede? Tenta conectar em portas comuns: se algo responde (ou recusa), tem aparelho lá.
function ipInUse(ip) {
  const ports = [80, 443, 22, 554, 8080, 445, 139, 62078, 5555, 9100];
  return new Promise((resolve) => {
    let left = ports.length;
    let done = false;
    for (const port of ports) {
      const s = net.createConnection({ host: ip, port, timeout: 1200 });
      const end = (used) => {
        s.destroy();
        if (done) return;
        if (used) { done = true; resolve(true); return; }
        if (--left === 0) { done = true; resolve(false); }
      };
      s.on('connect', () => end(true));
      s.on('error', (e) => end(e.code === 'ECONNREFUSED'));
      s.on('timeout', () => end(false));
    }
  });
}

// Busca pesada no DVR com gravação acelerada tocando: espera (até "max" ms). O DVR atende uma
// coisa pesada de cada vez, e o vídeo trava enquanto ele procura no registro ou nas gravações.
async function waitPlaybackIdle(max = 60000) {
  const t0 = Date.now();
  while (streams?.isFastActive() && Date.now() - t0 < max) await new Promise((r) => setTimeout(r, 500));
}

// Saúde do HD: confere a cada 6 h e avisa se aparecer problema novo.
let lastHdProblems = '';
async function checkHd(notify = true) {
  // Conferência automática com gravação acelerada tocando: deixa para daqui a 5 min.
  if (notify && streams?.isFastActive()) { setTimeout(() => checkHd(), 5 * 60000).unref(); return null; }
  try {
    const c = adminClient();
    const h = await dvrmore.storageHealth(c, await c.currentTime());
    const key = h.problems.join('|');
    if (notify && key && key !== lastHdProblems && Notification.isSupported()) {
      new Notification({ title: 'Visor DVR: problema no HD do DVR', body: h.problems.slice(0, 3).join('\n') }).show();
    }
    lastHdProblems = key;
    return h;
  } catch (e) {
    console.error('[hd]', e.message);
    return null;
  }
}

// --- giro por câmera e versão leve gravada ---
const ROTATIONS = [0, 90, 180, 270];
const rotationOf = (ch) => { const r = Number(cfg?.rotation?.[ch]); return ROTATIONS.includes(r) ? r : 0; };
// Quais câmeras o DVR grava também na versão leve (usada nas acelerações). Atualiza a cada 10 min.
let lightRec = new Set();
async function refreshLightRec() {
  try {
    const rm = dvrset.kv(await adminClient().getText('/cgi-bin/configManager.cgi?action=getConfig&name=RecordMode'));
    const s = new Set();
    for (const [k, v] of Object.entries(rm)) {
      const m = /^RecordMode\[(\d+)\]\.ModeExtra1$/.exec(k);
      if (m && v !== '2') s.add(Number(m[1]) + 1);
    }
    lightRec = s;
  } catch { /* fica o que já sabia */ }
}

// --- validação de entrada vinda da interface ---
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const isTime = (v) => Number.isFinite(v) && v > 946684800 && v < 4102444800; // 2000..2100
function checkChannel(c) { if (!isInt(c, 1, 64)) throw new Error('canal inválido'); }
function checkHost(h) {
  if (typeof h !== 'string' || !/^[a-zA-Z0-9.-]{1,253}$/.test(h)) throw new Error('Endereço do DVR inválido');
}

function createWindow() {
  const b = cfg.bounds || {};
  win = new BrowserWindow({
    width: b.width || 1400,
    height: b.height || 900,
    x: b.x,
    y: b.y,
    minWidth: 900,
    minHeight: 600,
    // No Mac: fundo translúcido do sistema e botões da janela sobre a barra do app.
    ...(process.platform === 'darwin' ? {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 18, y: 20 },
      vibrancy: 'under-window',
      backgroundColor: '#00000000',
    } : { backgroundColor: '#0f1115' }),
    title: 'Visor DVR',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (b.maximized) win.maximize();
  const w = win;
  for (const [event, on] of [['enter-full-screen', true], ['leave-full-screen', false]]) {
    w.on(event, () => w.webContents.send('app:fullscreen', on));
  }
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.on('close', (e) => {
    // Lembra tamanho e posição da janela.
    try {
      cfg.bounds = { ...win.getNormalBounds(), maximized: win.isMaximized() };
      config.save(cfg);
    } catch { /* sem permissão para salvar: ignora */ }
    // Com o ícone na barra, fechar só esconde (e desconecta as câmeras). "Sair" fecha de verdade.
    if (tray && !quitting) {
      e.preventDefault();
      win.hide();
      win.webContents.send('app:visibility', false);
      if (!cfg.trayHintShown && Notification.isSupported()) {
        new Notification({ title: 'Visor DVR', body: 'Continua no ícone da barra do topo. Para fechar de vez, use "Sair" nesse ícone.' }).show();
        cfg.trayHintShown = true;
        try { config.save(cfg); } catch { /* ignora */ }
      }
    }
  });
  // Links externos nunca abrem dentro do app.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

function showWindow() {
  if (!win || win.isDestroyed()) { createWindow(); return; }
  const wasHidden = !win.isVisible();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (wasHidden) win.webContents.send('app:visibility', true);
}

function createTray() {
  try {
    // No Mac, ícone "template" (silhueta preta com transparência) que se adapta ao modo claro/escuro.
    const trayFile = process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png';
    tray = new Tray(nativeImage.createFromPath(path.join(__dirname, '..', 'assets', trayFile)));
  } catch (e) {
    console.error('[barra] sem ícone na barra:', e.message);
    tray = null;
    return;
  }
  tray.setToolTip('Visor DVR');
  updateTrayMenu();
  tray.on('click', showWindow);
}

function updateTrayMenu() {
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Abrir Visor DVR', click: showWindow },
    { label: 'Ao vivo', click: () => { showWindow(); win?.webContents.send('app:live'); } },
    { label: 'Mini janela', click: () => mini.open() },
    { label: 'Modo monitor', click: () => { showWindow(); win?.webContents.send('app:monitor'); } },
    { type: 'separator' },
    ...(autostart.supported() ? [{
      label: 'Abrir ao iniciar o computador',
      type: 'checkbox',
      checked: autostart.isEnabled(),
      click: (item) => {
        try { autostart.setEnabled(item.checked); } catch (e) { dialog.showErrorBox('Visor DVR', e.message); }
        updateTrayMenu();
      },
    }, { type: 'separator' }] : []),
    { label: 'Sair', click: () => { quitting = true; app.quit(); } },
  ]));
}

function registerIpc() {
  ipcMain.handle('config:get', () => ({
    host: cfg.host, user: cfg.user, hasPass: Boolean(cfg.pass), outDir: cfg.outDir || app.getPath('videos'),
  }));

  ipcMain.handle('config:test', async (_e, c) => {
    checkHost(c.host);
    const pass = c.pass || cfg.pass;
    const info = await new DahuaClient({ host: c.host, user: String(c.user), pass }).deviceInfo();
    return { type: info.type, channels: info.channels.length };
  });

  ipcMain.handle('config:set', async (_e, c) => {
    checkHost(c.host);
    const next = { ...cfg, host: c.host, user: String(c.user || 'admin') };
    if (c.pass) next.pass = String(c.pass);
    if (typeof c.outDir === 'string' && c.outDir) next.outDir = c.outDir;
    if (next.host !== cfg.host) next.dvrId = null; // outro DVR (ou outro endereço digitado à mão)
    config.save(next);
    cfg = next;
    client = null;
    adminCreds = null;
    events?.restart();
    rememberDvr();
    return true;
  });

  // Ao abrir: se o DVR não responde no endereço salvo (ou é outro aparelho), procura e tenta de novo.
  ipcMain.handle('dvr:info', async () => {
    try {
      if (cfg.host && cfg.dvrId && !(await hostIsOurs())) throw new Error('tempo esgotado: outro aparelho no endereço');
      const info = await getClient().deviceInfo();
      channelNames = Object.fromEntries(info.channels.map((c) => [c.channel, c.name]));
      rememberDvr();
      return info;
    } catch (e) {
      if (!cfg.host || !NET_ERR.test(e.message) || !(await relocate({ force: true }))) throw e;
      const info = await getClient().deviceInfo();
      channelNames = Object.fromEntries(info.channels.map((c) => [c.channel, c.name]));
      rememberDvr();
      return info;
    }
  });
  // ---- ajustes do DVR ----
  ipcMain.handle('dvrset:channel', async (_e, { channel }) => {
    checkChannel(channel);
    return strip(await dvrset.readChannel(adminClient(), channel));
  });
  ipcMain.handle('dvrset:saveChannel', (_e, { channel, model }) => {
    checkChannel(channel);
    if (!model || typeof model !== 'object') throw new Error('ajuste inválido');
    return asAdmin(async (c) => {
      const r = await dvrset.writeChannel(c, channel, model, channelNames[channel]);
      return { changed: Boolean(r.entry), model: strip(r.model) };
    });
  });
  ipcMain.handle('dvrset:preview', (_e, { channel, color }) => {
    checkChannel(channel);
    if (!color || typeof color !== 'object') throw new Error('ajuste inválido');
    return asAdmin((c) => dvrset.previewColor(c, channel, color));
  });
  ipcMain.handle('dvrset:previewEnd', (_e, { channel }) => {
    checkChannel(channel);
    return asAdmin((c) => dvrset.endPreview(c, channel));
  });
  // ---- gravação, qualidade e nomes ----
  ipcMain.handle('dvrmore:recording', () => {
    const chans = Object.keys(channelNames).map(Number);
    return dvrmore.readRecording(adminClient(), chans.length ? chans : [1, 2, 3, 4, 5, 6, 7, 8]).then(strip);
  });
  ipcMain.handle('dvrmore:saveRecording', (_e, { cams }) => asAdmin(async (c) => {
    const entry = await dvrmore.writeRecording(c, cams);
    refreshLightRec();
    for (const x of cams || []) if (x.name && channelNames[x.channel]) channelNames[x.channel] = String(x.name).trim();
    return Boolean(entry);
  }));
  // ---- alerta do celular (Guardian) ----
  ipcMain.handle('dvrmore:push', () => asAdmin((c) => dvrmore.readPush(c)).then(strip));
  ipcMain.handle('dvrmore:savePush', (_e, { channels }) => asAdmin((c) => dvrmore.writePush(c, channels || {})));
  // ---- HD ----
  ipcMain.handle('dvrmore:health', () => checkHd(false));
  // ---- e-mail ----
  ipcMain.handle('dvrmore:email', () => asAdmin((c) => dvrmore.readEmail(c)).then(strip));
  ipcMain.handle('dvrmore:saveEmail', (_e, m) => asAdmin((c) => dvrmore.writeEmail(c, m || {})));
  // ---- rede ----
  ipcMain.handle('dvrmore:network', () => asAdmin((c) => dvrmore.readNetwork(c)).then(strip));
  ipcMain.handle('dvrmore:staticIp', (_e, { ip }) => asAdmin(async (c) => {
    const r = await dvrmore.setStaticIp(c, { ip: String(ip || '').trim(), isFree: async (x) => !(await ipInUse(x)) });
    // O DVR muda para o IP novo em alguns segundos: o app já passa a usar o endereço novo.
    cfg.host = String(ip).trim();
    config.save(cfg);
    client = null;
    setTimeout(() => {
      events?.restart();
      for (const w of BrowserWindow.getAllWindows()) w.webContents.send('app:hostChanged', cfg.host);
    }, 8000);
    return Boolean(r);
  }));
  ipcMain.handle('dvrmore:dhcp', () => asAdmin(async (c) => {
    await dvrmore.setDhcp(c);
    lastScan = 0; // o endereço vai mudar: a busca automática acha o DVR de novo
    setTimeout(() => relocate({ force: true }), 15000);
    return true;
  }));
  // ---- manutenção, senhas, versão, exportar ----
  ipcMain.handle('dvrmore:maintenance', () => asAdmin((c) => dvrmore.readMaintenance(c)).then(strip));
  ipcMain.handle('dvrmore:saveMaintenance', (_e, m) => asAdmin((c) => dvrmore.writeMaintenance(c, m || {})));
  ipcMain.handle('dvrmore:password', (_e, { name, oldPassword, newPassword }) => asAdmin(async (c) => {
    await dvrmore.changePassword(c, { name, oldPassword, newPassword });
    // Trocou a senha do usuário que o app (ou o painel) usa: atualiza para não perder o acesso.
    if (name === cfg.user) {
      cfg.pass = newPassword;
      config.save(cfg);
      client = null;
      events?.restart();
    }
    if (adminCreds && name === adminCreds.user) adminCreds = { ...adminCreds, pass: newPassword };
    return true;
  }));
  ipcMain.handle('dvrmore:version', () => dvrmore.readVersion(adminClient()));
  ipcMain.handle('dvrmore:export', () => asAdmin(async (c) => {
    const buf = await dvrmore.exportConfig(c);
    const d = new Date();
    const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const r = await dialog.showSaveDialog(win, {
      title: 'Salvar a configuração do DVR',
      defaultPath: path.join(cfg.outDir || app.getPath('documents'), `configuracao-dvr-${stamp}.backup`),
      filters: [{ name: 'Configuração do DVR', extensions: ['backup'] }],
    });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, buf, { mode: 0o600 });
    return r.filePath;
  }));

  ipcMain.handle('dvrset:general', async () => {
    const g = strip(await dvrset.readGeneral(adminClient()).catch(async (e) => {
      // Usuário de visualização pode não ter acesso à lista de usuários: mostra o resto mesmo assim.
      if (!isForbidden(e)) throw e;
      const c = adminClient();
      return { now: await c.currentTime(), users: null, ntp: null, p2p: null, limited: true };
    }));
    g.appUser = cfg.user;
    g.adminUnlocked = Boolean(adminCreds);
    return g;
  });
  ipcMain.handle('dvrset:ntp', (_e, o) => asAdmin((c) => dvrset.setNtp(c, o || {})));
  ipcMain.handle('dvrset:p2p', (_e, { enable }) => asAdmin((c) => dvrset.setP2p(c, enable === true)));
  ipcMain.handle('dvrset:clock', () => asAdmin((c) => dvrset.syncClock(c)));
  ipcMain.handle('dvrset:reboot', () => asAdmin(async (c) => {
    await dvrset.reboot(c);
    // O DVR leva ~1 a 2 min para voltar; a busca e o vigia reconectam sozinhos.
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send('dvr:rebooting');
  }));
  ipcMain.handle('dvrset:log', (_e, { day }) => {
    if (!isTime(day)) throw new Error('dia inválido');
    return asAdmin((c) => dvrset.readLog(c, Math.floor(day / 86400) * 86400));
  });
  ipcMain.handle('dvrset:journal', () => dvrset.journal());
  ipcMain.handle('dvrset:undo', (_e, { id }) => asAdmin((c) => dvrset.undo(c, String(id))));
  ipcMain.handle('dvrset:addViewer', (_e, { name, password, use }) => asAdmin(async (c) => {
    await dvrset.addViewer(c, { name, password, channels: Object.keys(channelNames).length || 8 });
    if (use === true) {
      // O app passa a usar o usuário novo. A senha de admin fica só na memória, para o painel.
      adminCreds = { user: cfg.user, pass: cfg.pass };
      cfg = { ...cfg, user: name, pass: password };
      config.save(cfg);
      client = null;
      events?.restart();
    }
    return true;
  }));
  ipcMain.handle('dvrset:deleteUser', (_e, { name }) => {
    if (name === cfg.user) throw new Error('Esse é o usuário que o app está usando');
    return asAdmin((c) => dvrset.deleteUser(c, String(name)));
  });
  // Confere a senha de administrador digitada e guarda só na memória.
  ipcMain.handle('dvrset:unlock', async (_e, { user, pass }) => {
    if (typeof user !== 'string' || typeof pass !== 'string' || !user || !pass) throw new Error('Informe usuário e senha');
    const c = new DahuaClient({ host: cfg.host, user, pass });
    const g = await dvrset.readGeneral(c).catch((e) => { throw new Error(isForbidden(e) ? 'Esse usuário não é administrador' : e.message); });
    const me = g.users.find((u) => u.name === user);
    if (!me || me.group !== 'admin') throw new Error('Esse usuário não é administrador');
    adminCreds = { user, pass };
    return true;
  });

  // ---- avisos ----
  ipcMain.handle('alerts:get', () => ({ settings: alerts.settings, status: eventsStatus }));
  ipcMain.handle('alerts:set', (_e, s) => alerts.set(s));
  ipcMain.handle('alerts:test', async (_e, { channel }) => {
    checkChannel(channel);
    const t = await getClient().currentTime().catch(() => null);
    return alerts.notify({ channel, t, title: 'Aviso de teste' });
  });

  ipcMain.handle('dvr:find', async () => {
    await relocate({ force: true });
    return cfg.host;
  });
  ipcMain.handle('dvr:now', () => getClient().currentTime());

  ipcMain.handle('dvr:recordings', async (_e, { channels, start, end }) => {
    if (!Array.isArray(channels) || !isTime(start) || !isTime(end) || end <= start) throw new Error('busca inválida');
    const c = getClient();
    const out = {};
    for (const ch of channels) checkChannel(ch);
    let failed = 0;
    let lastErr = null;
    // 3 canais por vez: o DVR responde cada busca devagar, mas atende várias juntas (~2× mais rápido).
    let next = 0;
    await Promise.all([0, 1, 2].map(async () => {
      while (next < channels.length) {
        const ch = channels[next++];
        try {
          out[ch] = await c.findRecordings(ch, start, end);
        } catch (err) {
          failed++;
          lastErr = err;
          out[ch] = [];
          console.error(`[gravações canal ${ch}]`, err.message);
        }
      }
    }));
    if (lastErr && failed === channels.length && /senha|tempo esgotado|ECONN|EHOST/i.test(lastErr.message)) throw lastErr;
    return out;
  });

  ipcMain.handle('stream:open', (_e, { channel, mode, start, quality, lite, speed, view }) => {
    checkChannel(channel);
    if (!['live', 'playback'].includes(mode)) throw new Error('modo inválido');
    if (mode === 'playback' && !isTime(start)) throw new Error('horário inválido');
    getClient();
    return streams.create({
      channel, mode, start, quality: quality === 'single' ? 'single' : 'grid', lite: lite === true,
      speed: mode === 'playback' && SPEEDS.includes(speed) ? speed : 1,
      view: view === 'mini' ? 'mini' : 'main',
    });
  });

  ipcMain.handle('mini:open', (_e, { channel }) => {
    checkChannel(channel);
    mini.open(channel);
  });
  ipcMain.handle('app:showMain', () => showWindow());

  ipcMain.handle('dvr:storage', async (_e, { channels }) => {
    if (!Array.isArray(channels)) throw new Error('canais inválidos');
    await waitPlaybackIdle();
    const c = getClient();
    const { total, used } = await c.storage();
    let oldest = null;
    for (const ch of channels) {
      checkChannel(ch);
      const o = await c.oldestRecording(ch).catch(() => null);
      if (o != null && (oldest == null || o < oldest)) oldest = o;
    }
    return { total, used, oldest, now: await c.currentTime() };
  });

  ipcMain.handle('media:thumb', (_e, { channel, t }) => {
    checkChannel(channel);
    if (!isTime(t)) throw new Error('horário inválido');
    return thumbnail({ client: getClient(), channel, t: Math.floor(t), rot: rotationOf(channel) });
  });

  // rotate: true na grade (gira como a câmera); o painel de ajustes pede a foto sem girar,
  // porque a área de movimento e a privacidade são marcadas na imagem original do DVR.
  ipcMain.handle('media:liveFrame', async (_e, { channel, rotate }) => {
    checkChannel(channel);
    let jpg = await getClient().snapshotJpeg(channel);
    if (jpg.length <= 1000) return null;
    if (rotate === true && rotationOf(channel)) jpg = await rotateJpeg(jpg, rotationOf(channel)).catch(() => jpg);
    return `data:image/jpeg;base64,${jpg.toString('base64')}`;
  });
  ipcMain.handle('cam:rotation', () => Object.fromEntries(Object.keys(channelNames).map((ch) => [ch, rotationOf(Number(ch))])));
  ipcMain.handle('cam:setRotation', (_e, { channel, degrees }) => {
    checkChannel(channel);
    if (!ROTATIONS.includes(degrees)) throw new Error('giro inválido');
    cfg.rotation = { ...(cfg.rotation || {}), [channel]: degrees };
    if (!degrees) delete cfg.rotation[channel];
    config.save(cfg);
    return degrees;
  });

  ipcMain.handle('media:snapshot', (_e, { channel, name, t }) => {
    checkChannel(channel);
    if (t != null && !isTime(t)) throw new Error('horário inválido');
    return snapshot({
      client: getClient(), channel, name: String(name || `Canal ${channel}`),
      t: t == null ? null : Math.floor(t), dir: cfg.outDir || app.getPath('videos'), rot: rotationOf(channel),
    });
  });

  ipcMain.handle('export:chooseDir', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Onde salvar os recortes',
      defaultPath: cfg.outDir || app.getPath('videos'),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    cfg.outDir = r.filePaths[0];
    config.save(cfg);
    return cfg.outDir;
  });

  ipcMain.handle('export:run', async (e, { items, start, end, format, separate, grid }) => {
    if (!isTime(start) || !isTime(end) || end <= start) throw new Error('Intervalo inválido');
    if (end - start > 6 * 3600) throw new Error('O recorte pode ter no máximo 6 horas');
    if (!['original', 'compativel'].includes(format)) throw new Error('formato inválido');
    if (!Array.isArray(items) || !items.length) throw new Error('Escolha pelo menos uma câmera');
    if (!separate && !grid) throw new Error('Escolha arquivos separados, grade ou os dois');
    if (grid && items.length > 9) throw new Error('A grade aceita no máximo 9 câmeras');
    for (const it of items) checkChannel(it.channel);
    return exportClips({
      client: getClient(),
      items: items.map((it) => ({ channel: it.channel, name: String(it.name || `Canal ${it.channel}`) })),
      start: Math.floor(start), end: Math.floor(end), format, separate: Boolean(separate), grid: Boolean(grid),
      dir: cfg.outDir || app.getPath('videos'),
      onProgress: (p) => e.sender.send('export:progress', p),
      getRotation: rotationOf,
    });
  });

  // ---- timelapse (um por vez; o DVR atende poucos downloads juntos) ----
  ipcMain.handle('timelapse:run', async (e, { channel, start, end, frames, fps, motionOnly }) => {
    checkChannel(channel);
    if (!isTime(start) || !isTime(end) || end <= start) throw new Error('Intervalo inválido');
    if (end - start > 7 * 86400) throw new Error('O timelapse pode ter no máximo 7 dias');
    if (!isInt(frames, 30, timelapse.MAX_FRAMES)) throw new Error('quantidade de quadros inválida');
    if (![15, 24, 30].includes(fps)) throw new Error('quadros por segundo inválidos');
    if (timelapseJob) throw new Error('Já tem um timelapse sendo gerado. Espere ou cancele.');
    const ctl = new AbortController();
    timelapseJob = ctl;
    const send = (p) => { if (!e.sender.isDestroyed()) e.sender.send('timelapse:progress', p); };
    try {
      const c = getClient();
      send({ stage: 'buscando' });
      await waitPlaybackIdle();
      let segs = await c.findRecordings(channel, Math.floor(start), Math.floor(end));
      if (motionOnly === true) segs = segs.filter((s) => s.motion);
      if (ctl.signal.aborted) throw new Error('cancelado');
      if (!segs.length) throw new Error(motionOnly ? 'Nenhum movimento gravado nesse intervalo' : 'Não há gravação nesse intervalo');
      const name = channelNames[channel] || `Canal ${channel}`;
      const out = timelapse.outPath(cfg.outDir || app.getPath('videos'), safeName(name), Math.floor(start), Math.floor(end), motionOnly === true);
      return await timelapse.buildTimelapse({
        client: c, channel, segments: segs, start: Math.floor(start), end: Math.floor(end), frames, fps, out,
        rot: rotationOf(channel), signal: ctl.signal, waitIdle: () => waitPlaybackIdle(),
        onProgress: (p) => send({ stage: 'quadros', ...p }),
      });
    } finally {
      timelapseJob = null;
    }
  });
  ipcMain.handle('timelapse:cancel', () => { timelapseJob?.abort(); return true; });

  // ---- modo monitor: tela cheia e tela sempre acesa ----
  ipcMain.handle('monitor:set', (e, { on }) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (on === true) {
      if (monitorBlocker == null || !powerSaveBlocker.isStarted(monitorBlocker)) monitorBlocker = powerSaveBlocker.start('prevent-display-sleep');
      w?.setFullScreen(true);
    } else {
      if (monitorBlocker != null && powerSaveBlocker.isStarted(monitorBlocker)) powerSaveBlocker.stop(monitorBlocker);
      monitorBlocker = null;
      w?.setFullScreen(false);
    }
    return true;
  });

  ipcMain.handle('shell:show', (_e, file) => {
    if (typeof file === 'string' && file.startsWith(cfg.outDir || app.getPath('videos'))) shell.showItemInFolder(file);
  });
}

// Uma janela só: abrir de novo (ícone, início do sistema) traz a que já está aberta.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (app.isReady() && cfg) showWindow(); });
  app.on('before-quit', () => { quitting = true; });
}

app.whenReady().then(async () => {
  if (!app.hasSingleInstanceLock()) return;
  nativeTheme.themeSource = 'dark'; // a interface é sempre escura, inclusive o fundo translúcido
  cfg = config.load();
  streams = new StreamServer(getClient, { getRotation: rotationOf, getLightRec: (ch) => lightRec.has(ch) });
  await streams.listen();
  registerIpc();
  createTray();
  startWatchdog();
  startEvents();
  // HD: primeira conferência 1 min depois de abrir, depois a cada 6 h.
  setTimeout(() => checkHd(), 60000).unref();
  setTimeout(() => refreshLightRec(), 5000).unref();
  setInterval(() => refreshLightRec(), 10 * 60000).unref();
  setInterval(() => checkHd(), 6 * 3600 * 1000).unref();
  // Prévia de imagem que ficou pela metade (app fechado no meio): volta os valores originais.
  setTimeout(() => {
    try { dvrset.restorePending(adminClient()).catch((e) => console.error('[prévia]', e.message)); } catch { /* sem DVR configurado */ }
  }, 3000).unref();
  // Aberto junto com o computador: fica só no ícone da barra até alguém pedir a janela.
  if (!(autostart.startedHidden() && tray)) createWindow();
  app.on('activate', showWindow);
  // Ao acordar o computador, reconecta na hora (sem esperar a imagem congelada ser detectada).
  powerMonitor.on('resume', () => {
    lastScan = 0; // a rede pode ter voltado com outro IP
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send('app:resume');
  });
});

// Com o ícone na barra, o app continua aberto mesmo sem janela.
app.on('window-all-closed', () => { if (!tray || quitting) app.quit(); });
app.on('will-quit', () => { events?.stop(); streams?.close(); });
