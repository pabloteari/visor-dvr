'use strict';
/* global mpegts */

const api = window.dvr;
const $ = (id) => document.getElementById(id);
const video = $('video');
let channel = Number(new URLSearchParams(location.search).get('channel')) || 1;
let player = null;
let gen = 0;
let lastT = 0;
let stallSince = Date.now();

window.addEventListener('unhandledrejection', (e) => {
  if (/Early-EOF/.test(e.reason?._message || '')) e.preventDefault();
});

function stop() {
  gen++;
  if (player) {
    try { player.pause(); player.unload(); player.detachMediaElement(); player.destroy(); } catch { /* já encerrado */ }
    player = null;
  }
  video.removeAttribute('src');
  video.load();
}

function retry(mine, text) {
  $('state').textContent = text;
  setTimeout(() => { if (mine === gen) start(); }, 4000);
}

async function start() {
  stop();
  const mine = gen;
  lastT = 0;
  stallSince = Date.now();
  $('state').textContent = 'Conectando…';
  let url;
  try {
    url = await api.openStream({ channel, mode: 'live', quality: 'grid', view: 'mini' });
  } catch (e) {
    if (mine === gen) retry(mine, String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    return;
  }
  if (mine !== gen) return;
  player = mpegts.createPlayer({ type: 'mpegts', isLive: true, url }, {
    enableWorker: false,
    enableStashBuffer: false,
    liveBufferLatencyChasing: true,
    liveBufferLatencyMaxLatency: 2.5,
    liveBufferLatencyMinRemain: 0.4,
    autoCleanupSourceBuffer: true,
    autoCleanupMaxBackwardDuration: 20,
    autoCleanupMinBackwardDuration: 10,
  });
  player.on(mpegts.Events.ERROR, () => { if (mine === gen) retry(mine, 'Sem sinal, tentando de novo…'); });
  player.attachMediaElement(video);
  player.load();
  video.play().catch(() => {});
  video.onplaying = () => { if (mine === gen) $('state').textContent = ''; };
}

// Imagem congelada (o DVR às vezes para de mandar dados sem fechar a conexão).
setInterval(() => {
  if (!player) return;
  if (video.currentTime !== lastT) { lastT = video.currentTime; stallSince = Date.now(); return; }
  if (Date.now() - stallSince > 15000) start();
}, 2000);

function setChannel(ch) {
  channel = ch;
  $('camera').value = String(ch);
  start();
}

$('camera').onchange = () => api.openMini({ channel: Number($('camera').value) });
$('close').onclick = () => window.close();
$('main').onclick = () => api.showMain();
api.onMiniChannel((ch) => { if (ch !== channel) setChannel(ch); });
api.onResume(() => start());

(async () => {
  start();
  try {
    const { channels } = await api.info();
    for (const c of channels) $('camera').add(new Option(c.name, String(c.channel)));
    $('camera').value = String(channel);
  } catch { /* sem a lista: segue com a câmera atual */ }
})();
