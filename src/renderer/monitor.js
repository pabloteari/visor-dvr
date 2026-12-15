'use strict';
// Modo monitor: tela cheia só com as câmeras ao vivo (para deixar numa TV ou no projetor).
// - Ampliar a câmera com movimento: quando o DVR avisa movimento, a câmera vai para o espaço grande
//   enquanto o movimento durar (e mais uns segundos).
// - Alternar: uma câmera grande de cada vez, trocando sozinho.
// - Duplo clique fixa uma câmera grande (outro duplo clique solta). Setas trocam a câmera fixa.
// A troca é só de layout: todas as câmeras continuam conectadas, então ampliar é instantâneo.
/* global S, $, api, pref, fmtBr, dvrNow, goLive, layoutGrid, isMonitor */

(() => {
  const HOLD = 12;        // segundos que a câmera fica grande depois do fim do movimento
  const MAX_MOTION = 90;  // sem o "Stop" do DVR, conta como movimento até 90 s depois do início
  const IDLE_MS = 3000;   // some a barra e o cursor depois de 3 s sem mexer o mouse
  const motion = new Map(); // canal -> { start, stop }
  let focus = null;
  let focusSince = 0;
  let pinned = null;
  let timer = null;
  let idleTimer = null;
  let lastRotated = 0;

  const now = () => Date.now() / 1000;
  const rotateSecs = () => Number($('monRotate').value) || 0;
  const motionOn = () => $('monMotion').checked;

  function applyFocus(ch) {
    const grid = $('grid');
    const n = S.shown.length;
    const on = ch != null && n > 1 && S.shown.includes(ch);
    grid.classList.toggle('focus', on);
    grid.style.setProperty('--others', String(Math.max(1, n - 1)));
    for (const [c, t] of S.tiles) t.el.classList.toggle('focus', on && c === ch);
    if ((on ? ch : null) !== focus) focusSince = now();
    focus = on ? ch : null;
  }

  // Câmeras com movimento agora (ou que acabaram de parar), a mais recente primeiro.
  function moving() {
    const t = now();
    return [...motion.entries()]
      .filter(([ch, m]) => S.shown.includes(ch) && (m.stop == null ? t - m.start < MAX_MOTION : t - m.stop < HOLD))
      .sort((a, b) => b[1].start - a[1].start)
      .map(([ch]) => ch);
  }

  function decide() {
    if (!isMonitor()) return;
    $('monClock').textContent = fmtBr(dvrNow());
    if (pinned != null && S.shown.includes(pinned)) { applyFocus(pinned); return; }
    pinned = null;
    if (motionOn()) {
      const m = moving();
      if (m.length) {
        // Continua na câmera atual enquanto ela tiver movimento (não fica pulando entre duas).
        applyFocus(m.includes(focus) ? focus : m[0]);
        lastRotated = now();
        return;
      }
    }
    const r = rotateSecs();
    if (r > 0 && S.shown.length > 1) {
      if (focus == null) { applyFocus(S.shown[0]); lastRotated = now(); return; }
      if (now() - Math.max(focusSince, lastRotated) >= r) {
        const i = S.shown.indexOf(focus);
        applyFocus(S.shown[(i + 1) % S.shown.length]);
        lastRotated = now();
      }
      return;
    }
    applyFocus(null);
  }

  function wake() {
    document.body.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      // Mouse em cima da barra ou escolhendo uma opção: a barra fica.
      if ($('monitorBar').matches(':hover') || $('monitorBar').contains(document.activeElement)) { wake(); return; }
      document.body.classList.add('idle');
    }, IDLE_MS);
  }

  function enter() {
    if (isMonitor() || !S.channels.length) return;
    for (const d of document.querySelectorAll('dialog[open]')) d.close();
    document.body.classList.add('monitor');
    api.setMonitor({ on: true }).catch(() => {});
    pinned = null;
    const needStart = S.mode !== 'live' || S.paused || S.single != null;
    S.single = null;
    layoutGrid();
    if (needStart) goLive();
    lastRotated = now();
    decide();
    clearInterval(timer);
    timer = setInterval(decide, 1000);
    wake();
  }

  function exit() {
    if (!isMonitor()) return;
    clearInterval(timer);
    timer = null;
    clearTimeout(idleTimer);
    pinned = null;
    applyFocus(null);
    document.body.classList.remove('monitor', 'idle');
    api.setMonitor({ on: false }).catch(() => {});
    layoutGrid();
  }

  api.onDvrEvent((ev) => {
    if (ev.code !== 'VideoMotion') return;
    if (ev.action === 'Start') motion.set(ev.channel, { start: now(), stop: null });
    else if (motion.has(ev.channel)) motion.get(ev.channel).stop = now();
    if (isMonitor()) decide();
  });

  $('grid').addEventListener('dblclick', (e) => {
    if (!isMonitor() || e.target.closest('.tools')) return;
    const ch = Number(e.target.closest('.tile')?.dataset.ch);
    if (!ch) return;
    pinned = pinned === ch ? null : ch;
    decide();
  });
  document.addEventListener('keydown', (e) => {
    if (!isMonitor() || e.target.matches?.('input, select, textarea')) return;
    if (e.key === 'Escape') { e.preventDefault(); exit(); return; }
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const n = S.shown.length;
      const base = S.shown.indexOf(pinned ?? focus ?? S.shown[0]);
      const i = pinned == null && focus == null ? 0 : (base + (e.key === 'ArrowRight' ? 1 : -1) + n) % n;
      pinned = S.shown[i];
      decide();
    }
    wake();
  });
  document.addEventListener('mousemove', () => { if (isMonitor()) wake(); });
  // Grade reconstruída (câmera nova, DVR reconectado): reaplica o destaque.
  new MutationObserver(() => { if (isMonitor()) { const f = focus; focus = null; applyFocus(f); } })
    .observe($('grid'), { childList: true });

  $('monRotate').value = String([0, 10, 20, 30, 60].includes(pref.get('monRotate', 0)) ? pref.get('monRotate', 0) : 0);
  $('monMotion').checked = pref.get('monMotion', true) !== false;
  $('monRotate').onchange = () => { pref.set('monRotate', rotateSecs()); lastRotated = now(); decide(); };
  $('monMotion').onchange = () => { pref.set('monMotion', motionOn()); decide(); };
  $('monExit').onclick = exit;
  $('monitorBtn').onclick = enter;
  api.onMonitor(enter);
  // Janela escondida no ícone da barra: sai do modo monitor (a grade é pausada pelo app.js).
  api.onVisibility((visible) => { if (!visible) exit(); });

  window.__monitor = { enter, exit, state: () => ({ focus, pinned, moving: moving() }), motion };
})();
