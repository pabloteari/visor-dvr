'use strict';
// Resumo do dia: todos os movimentos do dia em miniaturas, agrupados por hora, com a contagem por
// câmera e um gráfico por hora. Um clique fecha o resumo e toca o movimento com a câmera ampliada.
// Enquanto o resumo está aberto, a grade fica pausada: as miniaturas saem do DVR mais rápido e a
// grade (escondida atrás do resumo) não gasta rede nem processador.
/* global S, $, api, pref, chName, dayOf, fmtBr, fmtBrDay, dur, seek, layoutGrid, syncCutCams, loadDay,
   dvrNow, goLive, togglePause, motionThumbs, TL_COLORS, isMonitor, openTimelapse */

(() => {
  const MERGE = 60; // como na lista de movimentos: trechos separados por até 1 min contam como um
  const PARALLEL = 3;
  const dlg = $('summaryDlg');
  const queue = [];
  let running = 0;
  let signature = '';
  let resume = null; // como a grade estava ao abrir: 'live' | 'playback' | null (já pausada)
  let leaving = false; // fechou para tocar um movimento: não volta ao estado anterior

  const colorOf = (ch) => TL_COLORS[Math.max(0, S.shown.indexOf(ch)) % TL_COLORS.length];
  const thumbKey = (ev) => `${ev.channel}:${Math.floor(Math.min(ev.start + 1, ev.end - 1))}`;

  function eventsOf(ch) {
    const out = [];
    let last = null;
    for (const s of S.recs[ch] || []) {
      if (!s.motion) continue;
      if (last && s.start - last.end <= MERGE) { last.end = Math.max(last.end, s.end); continue; }
      last = { channel: ch, start: Math.max(s.start, S.day), end: Math.min(s.end, S.day + 86400) };
      out.push(last);
    }
    return out;
  }
  const recorded = (ch) => (S.recs[ch] || []).reduce((t, r) => t + Math.max(0, Math.min(r.end, S.day + 86400) - Math.max(r.start, S.day)), 0);
  const selectedCam = () => Number($('sumCam').value) || null;

  function syncCams() {
    const sel = $('sumCam');
    const want = S.shown.join();
    if (sel.dataset.cams === want) return;
    sel.dataset.cams = want;
    const cur = sel.value;
    sel.innerHTML = '';
    sel.add(new Option('Todas as câmeras', ''));
    for (const ch of S.shown) sel.add(new Option(chName(ch), String(ch)));
    sel.value = S.shown.includes(Number(cur)) ? cur : '';
  }

  // Poucas miniaturas por vez (o DVR atende poucos downloads juntos).
  function pump() {
    while (running < PARALLEL && queue.length) {
      const { key, channel, t, img } = queue.shift();
      if (!img.isConnected || !dlg.open) continue;
      if (motionThumbs.has(key)) { img.src = motionThumbs.get(key); continue; }
      running++;
      api.thumb({ channel, t }).then((src) => {
        if (!src) return;
        motionThumbs.set(key, src);
        if (motionThumbs.size > 800) motionThumbs.delete(motionThumbs.keys().next().value);
        for (const el of dlg.querySelectorAll(`img[data-key="${key}"]`)) el.src = src;
      }).catch(() => { /* sem miniatura nesse ponto */ }).finally(() => { running--; pump(); });
    }
  }
  const observer = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      observer.unobserve(e.target);
      const [channel, t] = e.target.dataset.key.split(':').map(Number);
      queue.push({ key: e.target.dataset.key, channel, t, img: e.target });
    }
    pump();
  }, { root: $('sumBody'), rootMargin: '300px' });

  function renderStats(perCam) {
    const box = $('sumStats');
    box.innerHTML = '';
    const only = selectedCam();
    for (const ch of S.shown) {
      const b = document.createElement('button');
      b.className = 'sum-chip' + (only === ch ? ' on' : '');
      b.title = only === ch ? 'Mostrar todas as câmeras' : `Mostrar só ${chName(ch)}`;
      const dot = document.createElement('i');
      dot.style.background = colorOf(ch);
      const name = document.createElement('strong');
      name.textContent = chName(ch);
      const info = document.createElement('small');
      const n = perCam.get(ch).length;
      const rec = recorded(ch);
      info.textContent = rec < 60 ? 'sem gravação' : `${n} ${n === 1 ? 'movimento' : 'movimentos'} · ${dur(rec).replace(/m\d+s$/, 'm')} gravadas`;
      b.append(dot, name, info);
      b.onclick = () => { $('sumCam').value = only === ch ? '' : String(ch); signature = ''; render(); };
      box.appendChild(b);
    }
  }

  function renderHours(list) {
    const box = $('sumHours');
    box.innerHTML = '';
    const counts = Array.from({ length: 24 }, () => new Map());
    for (const ev of list) {
      const h = Math.floor((ev.start - S.day) / 3600);
      if (h < 0 || h > 23) continue;
      counts[h].set(ev.channel, (counts[h].get(ev.channel) || 0) + 1);
    }
    const max = Math.max(1, ...counts.map((m) => [...m.values()].reduce((a, b) => a + b, 0)));
    for (let h = 0; h < 24; h++) {
      const col = document.createElement('button');
      col.className = 'sum-hour';
      const total = [...counts[h].values()].reduce((a, b) => a + b, 0);
      col.title = `${String(h).padStart(2, '0')}h: ${total} ${total === 1 ? 'movimento' : 'movimentos'}`;
      col.disabled = !total;
      const bar = document.createElement('span');
      bar.className = 'stack';
      for (const ch of S.shown) {
        const n = counts[h].get(ch);
        if (!n) continue;
        const seg = document.createElement('i');
        seg.style.height = `${(n / max) * 100}%`;
        seg.style.background = colorOf(ch);
        bar.appendChild(seg);
      }
      const label = document.createElement('small');
      label.textContent = h % 3 === 0 ? `${String(h).padStart(2, '0')}h` : '';
      col.append(bar, label);
      col.onclick = () => dlg.querySelector(`.sum-group[data-hour="${h}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      box.appendChild(col);
    }
  }

  function card(ev) {
    const b = document.createElement('button');
    b.className = 'sum-card';
    b.title = `Tocar este movimento (${chName(ev.channel)} às ${fmtBr(ev.start).slice(11)})`;
    const img = document.createElement('img');
    img.alt = '';
    img.dataset.key = thumbKey(ev);
    const info = document.createElement('span');
    info.className = 'info';
    const time = document.createElement('span');
    time.textContent = fmtBr(ev.start).slice(11);
    const cam = document.createElement('small');
    const dot = document.createElement('i');
    dot.style.background = colorOf(ev.channel);
    cam.append(dot, document.createTextNode(`${chName(ev.channel)} · ${dur(Math.max(1, ev.end - ev.start))}`));
    info.append(time, cam);
    b.append(img, info);
    b.onclick = () => play(ev);
    if (motionThumbs.has(img.dataset.key)) img.src = motionThumbs.get(img.dataset.key);
    else observer.observe(img);
    return b;
  }

  function render() {
    if (!dlg.open) return;
    syncCams();
    $('sumDay').textContent = fmtBrDay(S.day);
    $('sumNext').disabled = S.day + 86400 > dvrNow();
    const perCam = new Map(S.shown.map((ch) => [ch, eventsOf(ch)]));
    const only = selectedCam();
    const list = [...perCam.entries()].filter(([ch]) => !only || ch === only).flatMap(([, evs]) => evs)
      .sort((a, b) => a.start - b.start);
    const next = JSON.stringify([S.day, S.recsLoading, only, S.shown, list.map((e) => [e.channel, e.start, e.end])]);
    if (next === signature) return;
    signature = next;
    renderStats(perCam);
    renderHours(list);
    const body = $('sumBody');
    const scroll = body.scrollTop;
    observer.disconnect();
    queue.length = 0;
    body.innerHTML = '';
    if (!list.length) {
      const p = document.createElement('p');
      p.className = 'empty';
      p.textContent = S.recsLoading ? 'Buscando gravações…'
        : 'Nenhum movimento marcado neste dia. (Só aparecem as câmeras com a detecção de movimento ligada e com área marcada.)';
      body.appendChild(p);
      return;
    }
    let group = null;
    let cards = null;
    for (const ev of list) {
      const h = Math.floor((ev.start - S.day) / 3600);
      if (!group || Number(group.dataset.hour) !== h) {
        group = document.createElement('section');
        group.className = 'sum-group';
        group.dataset.hour = String(h);
        const head = document.createElement('h3');
        group.appendChild(head);
        cards = document.createElement('div');
        cards.className = 'sum-cards';
        group.appendChild(cards);
        body.appendChild(group);
      }
      cards.appendChild(card(ev));
      const n = cards.children.length;
      group.firstChild.textContent = `${String(h).padStart(2, '0')}h · ${n} ${n === 1 ? 'movimento' : 'movimentos'}`;
    }
    body.scrollTop = scroll;
  }

  function play(ev) {
    leaving = true;
    dlg.close();
    S.single = ev.channel;
    layoutGrid();
    syncCutCams();
    seek(Math.max(ev.start - 3, dayOf(ev.start)));
  }

  function open() {
    if (dlg.open || !S.channels.length || isMonitor()) return;
    resume = S.paused ? null : S.mode;
    if (!S.paused) togglePause();
    leaving = false;
    signature = '';
    dlg.showModal();
    render();
  }

  dlg.addEventListener('close', () => {
    observer.disconnect();
    queue.length = 0;
    const r = resume;
    resume = null;
    if (leaving) return;
    if (r === 'live') goLive();
    else if (r === 'playback' && S.paused) {
      // Trocou de dia no resumo: a linha do tempo volta para o dia que estava tocando.
      if (dayOf(S.pausedAt) !== S.day) loadDay(dayOf(S.pausedAt));
      togglePause();
    }
  });

  $('summaryBtn').onclick = open;
  $('sumClose').onclick = () => dlg.close();
  $('sumCam').onchange = () => { signature = ''; $('sumBody').scrollTop = 0; render(); };
  $('sumPrev').onclick = () => { $('sumBody').scrollTop = 0; loadDay(S.day - 86400).then(render); render(); };
  $('sumNext').onclick = () => {
    if (S.day + 86400 > dvrNow()) return;
    $('sumBody').scrollTop = 0;
    loadDay(S.day + 86400).then(render);
    render();
  };
  $('sumTl').onclick = () => {
    const ch = selectedCam() || S.single || S.shown[0];
    const day = S.day;
    dlg.close();
    openTimelapse({ channel: ch, start: day, end: Math.min(day + 86399, Math.floor(dvrNow())) });
  };
  document.addEventListener('recs:changed', render);
  document.addEventListener('rotation:changed', () => { signature = ''; render(); });
  document.addEventListener('keydown', (e) => {
    if (e.target.matches('input, select, textarea') || document.querySelector('dialog[open]') || isMonitor()) return;
    if (e.key.toLowerCase() === 'r' && !e.metaKey && !e.ctrlKey && !e.altKey) open();
  });

  window.__summary = { open, close: () => dlg.close(), render };
})();
