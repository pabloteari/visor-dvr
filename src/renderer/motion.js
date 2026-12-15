'use strict';
// Lista dos movimentos do dia exibido, com miniatura. Um clique amplia a câmera e toca o trecho.
/* global S, $, api, pref, chName, dayOf, fmtBr, fmtBrDay, dur, seek, layoutGrid, syncCutCams, motionThumbs */

(() => {
  const MERGE = 60; // o DVR marca muitos trechos curtos: separados por até 1 min contam como um movimento só
  const cache = motionThumbs; // "canal:instante" -> miniatura (a mesma do resumo do dia)
  const queue = [];
  let running = 0;
  let signature = '';
  let selected = null;

  function events() {
    const only = Number($('motionCam').value) || null;
    const out = [];
    for (const ch of S.shown) {
      if (only && ch !== only) continue;
      let last = null;
      for (const s of S.recs[ch] || []) {
        if (!s.motion) continue;
        if (last && s.start - last.end <= MERGE) { last.end = Math.max(last.end, s.end); continue; }
        last = { channel: ch, start: Math.max(s.start, S.day), end: s.end };
        out.push(last);
      }
    }
    return out.sort((a, b) => b.start - a.start); // mais recente primeiro
  }

  function syncCameras() {
    const sel = $('motionCam');
    const want = ['', ...S.shown].join();
    if (sel.dataset.cams === want) return;
    sel.dataset.cams = want;
    const current = sel.value;
    sel.innerHTML = '';
    sel.add(new Option('Todas as câmeras', ''));
    for (const ch of S.shown) sel.add(new Option(chName(ch), String(ch)));
    sel.value = S.shown.includes(Number(current)) ? current : '';
  }

  // Poucas miniaturas por vez, para não sobrecarregar o DVR.
  function pump() {
    while (running < 2 && queue.length) {
      const { key, channel, t, img } = queue.shift();
      if (!img.isConnected || $('motionPanel').hidden) continue;
      running++;
      api.thumb({ channel, t }).then((src) => {
        if (!src) return;
        cache.set(key, src);
        if (cache.size > 500) cache.delete(cache.keys().next().value);
        for (const el of document.querySelectorAll(`#motionList img[data-key="${key}"]`)) el.src = src;
      }).catch(() => { /* sem miniatura nesse ponto */ }).finally(() => { running--; pump(); });
    }
  }

  // Só busca a miniatura do que está aparecendo na lista.
  const observer = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      observer.unobserve(e.target);
      const img = e.target;
      const [channel, t] = img.dataset.key.split(':').map(Number);
      queue.push({ key: img.dataset.key, channel, t, img });
    }
    pump();
  }, { root: $('motionList'), rootMargin: '150px' });

  function render() {
    if ($('motionPanel').hidden) return;
    syncCameras();
    $('motionTitle').textContent = S.day ? `Movimentos ${fmtBrDay(S.day).slice(0, 5)}` : 'Movimentos';
    const list = events();
    const next = JSON.stringify([S.day, S.recsLoading, $('motionCam').value, list.map((e) => [e.channel, e.start, e.end])]);
    if (next === signature) return;
    signature = next;
    const ul = $('motionList');
    const scroll = ul.scrollTop;
    observer.disconnect();
    queue.length = 0;
    ul.innerHTML = '';
    if (!list.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = S.recsLoading ? 'Buscando gravações…' : 'Nenhum movimento marcado neste dia.';
      ul.appendChild(li);
      return;
    }
    let hour = null;
    for (const ev of list) {
      const h = fmtBr(ev.start).slice(11, 13);
      if (h !== hour) {
        hour = h;
        const head = document.createElement('li');
        head.className = 'hour';
        head.textContent = `${h}h`;
        ul.appendChild(head);
      }
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.title = 'Tocar este movimento';
      const img = document.createElement('img');
      img.alt = '';
      // Um segundo depois do começo: o que se mexeu já aparece na imagem.
      img.dataset.key = `${ev.channel}:${Math.floor(Math.min(ev.start + 1, ev.end - 1))}`;
      const info = document.createElement('span');
      info.className = 'info';
      const time = document.createElement('span');
      time.textContent = fmtBr(ev.start).slice(11);
      const cam = document.createElement('small');
      cam.textContent = `${chName(ev.channel)} · ${dur(Math.max(1, ev.end - ev.start))}`;
      info.append(time, cam);
      b.append(img, info);
      const id = `${ev.channel}:${ev.start}`;
      b.classList.toggle('current', id === selected);
      b.onclick = () => {
        selected = id;
        for (const o of ul.querySelectorAll('button')) o.classList.toggle('current', o === b);
        play(ev);
      };
      li.appendChild(b);
      ul.appendChild(li);
      if (cache.has(img.dataset.key)) img.src = cache.get(img.dataset.key);
      else observer.observe(img);
    }
    ul.scrollTop = scroll;
  }

  function play(ev) {
    S.single = ev.channel;
    layoutGrid();
    syncCutCams();
    // Começa 3 s antes para ver a chegada.
    seek(Math.max(ev.start - 3, dayOf(ev.start)));
  }

  function show(on) {
    $('motionPanel').hidden = !on;
    pref.set('motionPanel', on);
    signature = '';
    render();
  }

  $('motionBtn').onclick = () => show($('motionPanel').hidden);
  $('motionClose').onclick = () => show(false);
  $('motionCam').onchange = () => { $('motionList').scrollTop = 0; render(); };
  document.addEventListener('recs:changed', render);
  // Câmera girada: as miniaturas guardadas ficaram na posição antiga.
  document.addEventListener('rotation:changed', (e) => {
    for (const k of [...cache.keys()]) if (k.startsWith(`${e.detail}:`)) cache.delete(k);
    signature = '';
    render();
  });
  document.addEventListener('keydown', (e) => {
    if (e.target.matches('input, select, textarea') || document.querySelector('dialog[open]') || document.body.classList.contains('monitor')) return;
    if (e.key.toLowerCase() === 'm' && !e.metaKey && !e.ctrlKey) show($('motionPanel').hidden);
  });

  show(pref.get('motionPanel', false) === true);
})();
