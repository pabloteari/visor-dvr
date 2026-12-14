'use strict';
// Painel "Ajustes do DVR": câmeras (imagem, movimento, privacidade), avisos, DVR (relógio, nuvem,
// usuários, reiniciar) e histórico (alterações feitas pelo app, com desfazer, e o log do DVR).
/* global api, $, S, chName, fmtBr, fmtBrDay, toast, errMsg, dayOf, dvrNow, parseBr */

(() => {
  const set = api.dvrset;
  const COLS = 22;
  const ROWS = 18;
  const FULL = (1 << COLS) - 1;
  const MAXC = 8191;
  let model = null;      // ajustes da câmera em edição
  let saved = '';        // para saber se há mudanças não salvas
  let tool = 'image';    // o que aparece sobre a foto: 'image' (nada) | 'motion' (grade) | 'cover' (privacidade)
  let pendingRetry = null;
  let shownColor = null;  // cor que está aplicada no DVR agora (a foto mostra esta)
  let previewOn = false;  // há valores de prévia no DVR ainda não salvos
  let previewTimer = null;
  let photoBusy = false;
  let loadSeq = 0;

  const el = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e[k] = v;
      else if (v === true) e.setAttribute(k, '');
      else if (v !== false && v != null) e.setAttribute(k, v);
    }
    for (const k of kids) if (k != null) e.append(k);
    return e;
  };
  const msg = (id, text, err = false) => { const m = $(id); m.textContent = text; m.classList.toggle('err', err); };

  // Ação que pode precisar da senha de administrador (quando o app usa um usuário só de visualização).
  async function guarded(fn) {
    try {
      return await fn();
    } catch (e) {
      if (errMsg(e) === 'ADMIN_REQUIRED') {
        pendingRetry = fn;
        $('dvrUnlock').hidden = false;
        $('dvrUnlockPass').focus();
        throw new Error('Esta alteração precisa da senha de administrador do DVR.');
      }
      throw e;
    }
  }
  $('dvrUnlockGo').onclick = async () => {
    try {
      await set.unlock({ user: $('dvrUnlockUser').value.trim(), pass: $('dvrUnlockPass').value });
      $('dvrUnlockPass').value = '';
      $('dvrUnlock').hidden = true;
      const fn = pendingRetry;
      pendingRetry = null;
      toast('Senha de administrador aceita (vale até fechar o app).');
      if (fn) await fn();
    } catch (e) {
      msg('dvrUnlockMsg', errMsg(e), true);
    }
  };

  // ---------- abas ----------
  function tab(name) {
    for (const b of document.querySelectorAll('#dvrPanel .tabs button')) b.classList.toggle('on', b.dataset.tab === name);
    for (const p of document.querySelectorAll('#dvrPanel .pane')) p.hidden = p.dataset.pane !== name;
    if (name === 'cam') loadCam();
    if (name === 'alerts') loadAlerts();
    if (name === 'dvr') loadGeneral();
    if (name === 'hist') { loadJournal(); loadLog(); }
    document.dispatchEvent(new CustomEvent('dvrpanel:tab', { detail: name }));
  }
  for (const b of document.querySelectorAll('#dvrPanel .tabs button')) b.onclick = () => tab(b.dataset.tab);

  function open(which = 'cam') {
    const sel = $('dvrCam');
    const cur = Number(sel.value) || S.single || S.shown[0] || 1;
    sel.innerHTML = '';
    for (const c of S.channels) sel.add(new Option(`${c.channel}. ${c.name}`, String(c.channel)));
    sel.value = String(cur);
    $('dvrUnlock').hidden = true;
    $('dvrPanel').showModal();
    tab(which);
  }
  $('dvrBtn').onclick = () => open();
  $('dvrClose').onclick = () => {
    if (model && JSON.stringify(model) !== saved && !confirm('Descartar as mudanças desta câmera que não foram salvas?')) return;
    if (model && JSON.stringify(model) !== saved) { model = JSON.parse(saved); endPreview(); }
    $('dvrPanel').close();
  };
  $('dvrPanel').addEventListener('cancel', (e) => { e.preventDefault(); $('dvrClose').click(); });

  // ---------- câmera ----------
  const sliders = [
    ['brightness', 'Brilho', 0, 100], ['contrast', 'Contraste', 0, 100],
    ['saturation', 'Cor (saturação)', 0, 100], ['sharpness', 'Nitidez', 0, 15],
  ];

  async function loadCam() {
    const ch = Number($('dvrCam').value);
    if (model && model.channel !== ch && JSON.stringify(model) !== saved &&
        !confirm('Descartar as mudanças da câmera anterior que não foram salvas?')) {
      $('dvrCam').value = String(model.channel);
      return;
    }
    if (model && model.channel !== ch) await endPreview();
    msg('dvrCamMsg', 'Lendo a câmera…');
    $('dvrCamBody').classList.add('busy');
    // Só vale a última câmera escolhida: uma leitura mais lenta da anterior não pode sobrescrever.
    const req = ++loadSeq;
    try {
      const m = await set.channel({ channel: ch });
      if (req !== loadSeq) return;
      model = m;
      saved = JSON.stringify(model);
      shownColor = { ...model.color };
      renderCam();
      refreshPhoto();
      msg('dvrCamMsg', '');
    } catch (e) {
      msg('dvrCamMsg', errMsg(e), true);
    } finally {
      $('dvrCamBody').classList.remove('busy');
    }
  }
  $('dvrCam').onchange = loadCam;

  // newBase: cor que a foto nova já mostra (depois de aplicar a prévia no DVR).
  async function refreshPhoto(newBase = null) {
    if (!model || photoBusy) return;
    photoBusy = true;
    try {
      const ch = model.channel;
      const src = await api.liveFrame({ channel: ch });
      if (src && model && model.channel === ch) {
        const img = $('dvrPhoto');
        await new Promise((r) => { img.onload = r; img.onerror = r; img.src = src; });
        if (newBase) shownColor = newBase;
        cssPreview();
      }
    } catch { /* sem foto */ } finally { photoBusy = false; }
  }
  $('dvrPhotoRefresh').onclick = () => refreshPhoto();
  setInterval(() => {
    if ($('dvrPanel').open && !document.querySelector('#dvrPanel .pane[data-pane="cam"]').hidden && !previewTimer) refreshPhoto();
  }, 2000);

  // Na hora: aproxima o efeito com um filtro na foto (relativo à cor que a foto já mostra).
  function cssPreview() {
    if (!model || !shownColor) return;
    const c = model.color;
    const b = Math.max(0.1, 1 + (c.brightness - shownColor.brightness) / 80);
    const k = Math.max(0.1, 1 + (c.contrast - shownColor.contrast) / 50);
    const s = Math.max(0, 1 + (c.saturation - shownColor.saturation) / 50);
    const f = `brightness(${b.toFixed(3)}) contrast(${k.toFixed(3)}) saturate(${s.toFixed(3)})`;
    $('dvrPhoto').style.filter = f === 'brightness(1.000) contrast(1.000) saturate(1.000)' ? '' : f;
  }

  // Uns instantes depois de soltar o controle: aplica no DVR (só prévia) e traz a foto real.
  function schedulePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      const color = { ...model.color };
      const ch = model.channel;
      try {
        await guarded(() => set.preview({ channel: ch, color }));
        previewOn = true;
        msg('dvrCamMsg', 'Prévia no DVR. Para gravar de vez, clique em Salvar no DVR.');
        await new Promise((r) => setTimeout(r, 1500)); // o DVR leva ~1 s para a câmera mudar
        previewTimer = null;
        if (model && model.channel === ch) await refreshPhoto(color);
      } catch (e) {
        previewTimer = null;
        msg('dvrCamMsg', errMsg(e), true);
      }
    }, 600);
  }

  // Descartar: devolve ao DVR os valores de antes da prévia.
  async function endPreview() {
    clearTimeout(previewTimer);
    previewTimer = null;
    if (!previewOn || !model) return;
    const ch = model.channel;
    previewOn = false;
    try {
      await guarded(() => set.previewEnd({ channel: ch }));
      shownColor = JSON.parse(saved).color;
      cssPreview();
      setTimeout(() => refreshPhoto(), 1500);
    } catch (e) {
      msg('dvrCamMsg', `Não consegui desfazer a prévia: ${errMsg(e)}`, true);
    }
  }

  function dirty() {
    const d = JSON.stringify(model) !== saved;
    $('dvrCamSave').disabled = !d;
    $('dvrCamUndo').disabled = !d;
    return d;
  }

  function renderCam() {
    const box = $('dvrColor');
    box.innerHTML = '';
    for (const [k, label, min, max] of sliders) {
      const out = el('output', {}, String(model.color[k]));
      const input = el('input', { type: 'range', min, max, value: model.color[k] });
      input.oninput = () => {
        if (tool !== 'image') setTool('image');
        model.color[k] = Number(input.value); out.textContent = input.value; dirty(); cssPreview(); schedulePreview();
      };
      box.append(el('label', { class: 'slider' }, el('span', {}, label), input, out));
    }
    $('dvrMotionOn').checked = model.motion.enable;
    $('dvrSens').value = model.motion.sensitivity;
    $('dvrSensOut').textContent = model.motion.sensitivity;
    $('dvrSmartBox').hidden = !model.smart.available;
    $('dvrSmartOn').checked = model.smart.enable;
    $('dvrSmartHuman').checked = model.smart.human;
    $('dvrSmartVehicle').checked = model.smart.vehicle;
    $('dvrSmartLevel').value = model.smart.level;
    $('dvrPre').value = model.preRecord;
    $('dvrPreOut').textContent = `${model.preRecord} s`;
    $('dvrBlind').checked = model.blind;
    $('dvrLoss').checked = model.loss;
    renderCovers();
    draw();
    dirty();
    cssPreview();
  }

  const bind = (id, fn, ev = 'change') => { $(id).addEventListener(ev, () => { if (model) { fn($(id)); dirty(); draw(); } }); };
  bind('dvrMotionOn', (i) => { model.motion.enable = i.checked; });
  bind('dvrSens', (i) => { model.motion.sensitivity = Number(i.value); $('dvrSensOut').textContent = i.value; }, 'input');
  bind('dvrSmartOn', (i) => { model.smart.enable = i.checked; });
  bind('dvrSmartHuman', (i) => { model.smart.human = i.checked; });
  bind('dvrSmartVehicle', (i) => { model.smart.vehicle = i.checked; });
  bind('dvrSmartLevel', (i) => { model.smart.level = i.value; });
  bind('dvrPre', (i) => { model.preRecord = Number(i.value); $('dvrPreOut').textContent = `${i.value} s`; }, 'input');
  bind('dvrBlind', (i) => { model.blind = i.checked; });
  bind('dvrLoss', (i) => { model.loss = i.checked; });

  // Área de movimento: 22 x 18 quadradinhos. No DVR, a coluna da esquerda é o bit mais alto da linha.
  const cell = (r, c) => (model.motion.region[r] >> (COLS - 1 - c)) & 1;
  const setCell = (r, c, on) => {
    const bit = 1 << (COLS - 1 - c);
    model.motion.region[r] = on ? (model.motion.region[r] | bit) : (model.motion.region[r] & ~bit);
  };
  setTool('image');
  $('dvrAreaAll').onclick = () => { model.motion.region = Array(ROWS).fill(FULL); dirty(); draw(); };
  $('dvrAreaNone').onclick = () => { model.motion.region = Array(ROWS).fill(0); dirty(); draw(); };

  function setTool(t) {
    tool = t;
    $('dvrToolImage').classList.toggle('on', t === 'image');
    $('dvrToolMotion').classList.toggle('on', t === 'motion');
    $('dvrToolCover').classList.toggle('on', t === 'cover');
    $('dvrAreaBar').hidden = t === 'image';
    $('dvrCanvas').style.cursor = t === 'image' ? 'default' : 'crosshair';
    $('dvrToolHint').textContent = {
      image: 'Foto limpa da câmera, para ajustar a imagem ao lado.',
      motion: 'Clique e arraste para marcar ou desmarcar onde o movimento conta.',
      cover: 'Arraste sobre a imagem para tampar uma área (até 4). O DVR grava a área tampada em preto.',
    }[t];
    draw();
  }
  $('dvrToolImage').onclick = () => setTool('image');
  $('dvrToolMotion').onclick = () => setTool('motion');
  $('dvrToolCover').onclick = () => setTool('cover');

  function renderCovers() {
    const ul = $('dvrCovers');
    ul.innerHTML = '';
    model.covers.forEach((c, i) => {
      if (!c.on) return;
      ul.append(el('li', {}, `Área ${i + 1}`, el('button', {
        class: 'link', title: 'Remover esta área',
        onclick: () => { model.covers[i].on = false; renderCovers(); dirty(); draw(); },
      }, 'remover')));
    });
    if (!ul.children.length) ul.append(el('li', { class: 'muted' }, 'Nenhuma área tampada.'));
  }

  const cv = $('dvrCanvas');
  let drag = null;
  function draw() {
    if (!model) return;
    const w = cv.clientWidth;
    const h = cv.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    if (tool === 'image') return; // foto limpa
    const cw = w / COLS;
    const ch = h / ROWS;
    const showGrid = tool === 'motion';
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        if (cell(r, c)) {
          g.fillStyle = showGrid ? 'rgba(48, 209, 88, .28)' : 'rgba(48, 209, 88, .1)';
          g.fillRect(c * cw, r * ch, cw, ch);
        }
      }
    }
    if (showGrid) {
      g.strokeStyle = 'rgba(255,255,255,.18)';
      g.lineWidth = 1;
      for (let c = 1; c < COLS; c++) { g.beginPath(); g.moveTo(Math.round(c * cw) + 0.5, 0); g.lineTo(Math.round(c * cw) + 0.5, h); g.stroke(); }
      for (let r = 1; r < ROWS; r++) { g.beginPath(); g.moveTo(0, Math.round(r * ch) + 0.5); g.lineTo(w, Math.round(r * ch) + 0.5); g.stroke(); }
    }
    const rects = model.covers.map((c, i) => ({ ...c, i })).filter((c) => c.on);
    if (drag?.cover) rects.push({ ...drag.cover, i: -1 });
    for (const c of rects) {
      const x = (c.x / MAXC) * w;
      const y = (c.y / MAXC) * h;
      g.fillStyle = 'rgba(0,0,0,.82)';
      g.fillRect(x, y, (c.w / MAXC) * w, (c.h / MAXC) * h);
      g.strokeStyle = '#0a84ff';
      g.lineWidth = 2;
      g.strokeRect(x, y, (c.w / MAXC) * w, (c.h / MAXC) * h);
      if (c.i >= 0) { g.fillStyle = '#fff'; g.font = '12px system-ui'; g.fillText(`Área ${c.i + 1}`, x + 6, y + 16); }
    }
  }
  new ResizeObserver(draw).observe(cv);

  const at = (e) => {
    const r = cv.getBoundingClientRect();
    return { u: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), v: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
  };
  cv.addEventListener('mousedown', (e) => {
    if (!model || e.button !== 0 || tool === 'image') return;
    const p = at(e);
    if (tool === 'motion') {
      const r = Math.min(ROWS - 1, Math.floor(p.v * ROWS));
      const c = Math.min(COLS - 1, Math.floor(p.u * COLS));
      drag = { paint: !cell(r, c) };
      setCell(r, c, drag.paint);
    } else {
      const free = model.covers.findIndex((c) => !c.on);
      if (free < 0) { toast('Já há 4 áreas tampadas. Remova uma para desenhar outra.'); return; }
      drag = { start: p, free, cover: { x: p.u * MAXC, y: p.v * MAXC, w: 0, h: 0 } };
    }
    dirty();
    draw();
  });
  window.addEventListener('mousemove', (e) => {
    if (!drag || !$('dvrPanel').open) return;
    const p = at(e);
    if (tool === 'motion') {
      setCell(Math.min(ROWS - 1, Math.floor(p.v * ROWS)), Math.min(COLS - 1, Math.floor(p.u * COLS)), drag.paint);
    } else {
      const a = drag.start;
      drag.cover = { x: Math.min(a.u, p.u) * MAXC, y: Math.min(a.v, p.v) * MAXC, w: Math.abs(p.u - a.u) * MAXC, h: Math.abs(p.v - a.v) * MAXC };
    }
    draw();
  });
  window.addEventListener('mouseup', () => {
    if (!drag) return;
    if (drag.cover && drag.cover.w > 80 && drag.cover.h > 80) {
      model.covers[drag.free] = { on: true, ...Object.fromEntries(Object.entries(drag.cover).map(([k, v]) => [k, Math.round(v)])) };
      renderCovers();
    }
    drag = null;
    dirty();
    draw();
  });

  $('dvrCamUndo').onclick = () => { model = JSON.parse(saved); renderCam(); endPreview(); msg('dvrCamMsg', ''); };
  $('dvrCamSave').onclick = async () => {
    const btn = $('dvrCamSave');
    btn.disabled = true;
    msg('dvrCamMsg', 'Salvando no DVR…');
    try {
      clearTimeout(previewTimer);
      previewTimer = null;
      const r = await guarded(() => set.saveChannel({ channel: model.channel, model }));
      model = r.model;
      saved = JSON.stringify(model);
      previewOn = false;
      shownColor = { ...model.color };
      renderCam();
      msg('dvrCamMsg', r.changed ? 'Salvo no DVR. Dá para desfazer na aba Histórico.' : 'Nada mudou.');
      setTimeout(refreshPhoto, 1500);
    } catch (e) {
      msg('dvrCamMsg', errMsg(e), true);
      dirty();
    }
  };

  // ---------- avisos ----------
  let alertCfg = null;
  async function loadAlerts() {
    const { settings, status } = await api.alerts.get();
    alertCfg = settings;
    eventsStatus(status);
    $('alOn').checked = settings.enabled;
    $('alMode').value = settings.schedule.mode;
    $('alFrom').value = settings.schedule.from;
    $('alTo').value = settings.schedule.to;
    $('alCool').value = String(settings.cooldown);
    $('alRange').hidden = settings.schedule.mode !== 'range';
    const box = $('alCams');
    box.innerHTML = '';
    // Primeira vez: grava o padrão que aparece na tela (problemas nas câmeras da grade, sem movimento).
    if (!Object.keys(settings.channels).length && S.channels.length) {
      for (const c of S.channels) alertCfg.channels[String(c.channel)] = { motion: false, problem: S.shown.includes(c.channel) };
      alertCfg = await api.alerts.set(alertCfg);
    }
    for (const c of S.channels) {
      const cur = settings.channels[String(c.channel)] || { motion: false, problem: S.shown.includes(c.channel) };
      const mk = (kind, title) => {
        const i = el('input', { type: 'checkbox', checked: cur[kind] === true });
        i.onchange = () => {
          alertCfg.channels[String(c.channel)] = { ...(alertCfg.channels[String(c.channel)] || cur), [kind]: i.checked };
          saveAlerts();
        };
        return el('label', { title }, i);
      };
      box.append(el('div', { class: 'row' },
        el('span', {}, `${c.channel}. ${c.name}`),
        mk('motion', 'Avisar quando houver movimento'),
        mk('problem', 'Avisar quando a câmera for tampada ou ficar sem sinal'),
        el('button', { class: 'link', title: 'Mostrar um aviso de teste com a foto desta câmera',
          onclick: () => api.alerts.test({ channel: c.channel }).then((ok) => { if (!ok) toast('Este sistema não mostra avisos.'); }) }, 'testar')));
    }
  }
  const hhmm = (id) => {
    const m = /^(\d{1,2}):?(\d{2})$/.exec($(id).value.trim());
    const ok = m && +m[1] < 24 && +m[2] < 60;
    $(id).classList.toggle('invalid', !ok);
    if (ok) $(id).value = `${m[1].padStart(2, '0')}:${m[2]}`;
    return ok;
  };
  async function saveAlerts() {
    if ($('alMode').value === 'range' && !(hhmm('alFrom') & hhmm('alTo'))) { toast('Use o horário no formato hh:mm (ex.: 22:00).'); return; }
    alertCfg.enabled = $('alOn').checked;
    alertCfg.schedule = { mode: $('alMode').value, from: $('alFrom').value, to: $('alTo').value };
    alertCfg.cooldown = Number($('alCool').value);
    $('alRange').hidden = alertCfg.schedule.mode !== 'range';
    alertCfg = await api.alerts.set(alertCfg);
  }
  for (const id of ['alOn', 'alMode', 'alFrom', 'alTo', 'alCool']) $(id).addEventListener('change', () => alertCfg && saveAlerts());
  function eventsStatus(st) {
    const b = $('alStatus');
    b.textContent = st?.connected ? 'Recebendo eventos do DVR' : 'Sem conexão com os eventos do DVR (tentando de novo)';
    b.classList.toggle('ok', Boolean(st?.connected));
  }
  api.onEventsStatus(eventsStatus);

  // ---------- DVR ----------
  async function loadGeneral() {
    msg('dvrGenMsg', 'Lendo o DVR…');
    try {
      const g = await set.general();
      const diff = Math.round(g.now - (g.pcNow ?? g.now));
      $('dvrClock').textContent = `DVR: ${fmtBr(g.now)}` + (g.pcNow ? ` · computador: ${fmtBr(g.pcNow)} · ` +
        (Math.abs(diff) <= 2 ? 'certo' : `${Math.abs(diff)} s ${diff < 0 ? 'atrasado' : 'adiantado'}`) : '');
      $('dvrClock').classList.toggle('warn', Math.abs(diff) > 10);
      if (g.ntp) {
        $('dvrNtp').checked = g.ntp.enable;
        $('dvrNtpAddr').value = g.ntp.address || 'a.ntp.br';
      }
      $('dvrP2pRow').hidden = !g.p2p?.available;
      if (g.p2p) $('dvrP2p').checked = g.p2p.enable;
      const ul = $('dvrUsers');
      ul.innerHTML = '';
      for (const u of g.users || []) {
        const del = u.group !== 'admin' && !u.reserved && u.name !== g.appUser
          ? el('button', { class: 'link', onclick: () => delUser(u.name) }, 'apagar') : null;
        ul.append(el('li', {}, el('span', {}, u.name), el('small', {},
          u.group === 'admin' ? 'administrador' : 'só visualização', u.name === g.appUser ? ' · usado pelo app' : ''), del));
      }
      if (!g.users) ul.append(el('li', { class: 'muted' }, 'Para ver os usuários, informe a senha de administrador.'));
      msg('dvrGenMsg', '');
    } catch (e) {
      msg('dvrGenMsg', errMsg(e), true);
    }
  }
  const act = (id, fn) => {
    $(id).onclick = async () => {
      $(id).disabled = true;
      try { await guarded(fn); } catch (e) { msg('dvrGenMsg', errMsg(e), true); } finally { $(id).disabled = false; }
    };
  };
  act('dvrClockSync', async () => {
    const r = await set.clock();
    toast(Math.abs(r.was) <= 1 ? 'O relógio do DVR já estava certo.'
      : `Relógio do DVR acertado (estava ${Math.abs(r.was)} s ${r.was < 0 ? 'atrasado' : 'adiantado'}).`);
    S.clockOffset = r.after - Date.now() / 1000;
    loadGeneral();
  });
  const saveNtp = async () => {
    try {
      await guarded(() => set.ntp({ enable: $('dvrNtp').checked, address: $('dvrNtpAddr').value.trim() }));
      toast($('dvrNtp').checked ? 'Horário automático ligado.' : 'Horário automático desligado.');
    } catch (e) { msg('dvrGenMsg', errMsg(e), true); loadGeneral(); }
  };
  $('dvrNtp').onchange = saveNtp;
  $('dvrNtpAddr').onchange = () => { if ($('dvrNtp').checked) saveNtp(); };
  $('dvrP2p').onchange = async () => {
    const on = $('dvrP2p').checked;
    if (!on && !confirm('Desligar a nuvem Intelbras? O app oficial da Intelbras (celular) deixa de acessar o DVR de fora de casa.')) {
      $('dvrP2p').checked = true;
      return;
    }
    try {
      await guarded(() => set.p2p({ enable: on }));
      toast(on ? 'Nuvem Intelbras ligada.' : 'Nuvem Intelbras desligada.');
    } catch (e) { msg('dvrGenMsg', errMsg(e), true); loadGeneral(); }
  };
  act('dvrViewerAdd', async () => {
    const name = $('dvrViewerName').value.trim();
    const password = $('dvrViewerPass').value;
    const use = $('dvrViewerUse').checked;
    await set.addViewer({ name, password, use });
    $('dvrViewerPass').value = '';
    toast(use ? `Usuário ${name} criado. O app passou a usar ele.` : `Usuário ${name} criado.`);
    loadGeneral();
  });
  async function delUser(name) {
    if (!confirm(`Apagar o usuário ${name} do DVR?`)) return;
    try { await guarded(() => set.deleteUser({ name })); toast(`Usuário ${name} apagado.`); loadGeneral(); } catch (e) { msg('dvrGenMsg', errMsg(e), true); }
  }
  act('dvrReboot', async () => {
    if (!confirm('Reiniciar o DVR agora? As câmeras param de gravar por 1 a 2 minutos.')) return;
    await set.reboot();
  });
  api.onRebooting(() => toast('O DVR está reiniciando. O app reconecta sozinho quando ele voltar (1 a 2 min).', 8000));

  // ---------- histórico ----------
  async function loadJournal() {
    const ul = $('dvrJournal');
    ul.innerHTML = '';
    const list = await set.journal();
    if (!list.length) { ul.append(el('li', { class: 'muted' }, 'Nenhuma alteração feita pelo app ainda.')); return; }
    for (const j of list) {
      const d = new Date(j.when);
      const when = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')} ${d.toTimeString().slice(0, 5)}`;
      const undo = j.undone ? el('small', {}, 'desfeita') : el('button', {
        class: 'link',
        onclick: async () => {
          if (!confirm(`Desfazer "${j.label}"?`)) return;
          try { await guarded(() => set.undo({ id: j.id })); toast('Desfeito.'); loadJournal(); if (model) loadCam(); } catch (e) { toast(errMsg(e)); }
        },
      }, 'desfazer');
      ul.append(el('li', {}, el('span', { class: 'when' }, when), el('span', {}, j.label), el('small', {}, `${j.count} valor(es)`), undo));
    }
  }
  async function loadLog() {
    if (!$('dvrLogDay').value) $('dvrLogDay').value = fmtBrDay(dayOf(dvrNow()));
    const day = parseBr($('dvrLogDay').value);
    const ul = $('dvrLog');
    ul.innerHTML = '';
    if (day == null) { ul.append(el('li', { class: 'muted' }, 'Use dd/mm/aaaa.')); return; }
    ul.append(el('li', { class: 'muted' }, 'Buscando…'));
    try {
      const items = await guarded(() => set.log({ day }));
      const only = $('dvrLogKind').value;
      const shown = items.filter((x) => !only || x.type === only);
      const kinds = [...new Set(items.map((x) => x.type))].sort();
      const sel = $('dvrLogKind');
      const keep = sel.value;
      sel.innerHTML = '';
      sel.add(new Option(`Todos (${items.length})`, ''));
      for (const k of kinds) sel.add(new Option(`${k} (${items.filter((x) => x.type === k).length})`, k));
      sel.value = kinds.includes(keep) ? keep : '';
      ul.innerHTML = '';
      if (!shown.length) ul.append(el('li', { class: 'muted' }, 'Nada registrado neste dia.'));
      for (const x of shown.slice(0, 500)) {
        ul.append(el('li', { title: x.detail },
          el('span', { class: 'when' }, fmtBr(x.t).slice(11)),
          el('span', {}, x.type),
          el('small', {}, x.detail.split('\n').filter((l) => !/^Tipo de Evento/.test(l)).join(' · ').slice(0, 120))));
      }
    } catch (e) {
      ul.innerHTML = '';
      ul.append(el('li', { class: 'err' }, errMsg(e)));
    }
  }
  $('dvrLogDay').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadLog(); });
  $('dvrLogGo').onclick = loadLog;
  $('dvrLogKind').onchange = loadLog;

  window.__dvrpanel = { open, tab, el, guarded, get model() { return model; }, set model(m) { model = m; }, get previewOn() { return previewOn; } };
})();
