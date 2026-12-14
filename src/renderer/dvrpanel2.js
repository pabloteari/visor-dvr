'use strict';
// Painel "Ajustes do DVR", parte 2: Gravação (agenda, qualidade, nomes), HD (saúde), e-mail do DVR,
// rede, reinício automático, senhas, versão e exportar a configuração.
/* global api, $, S, toast, errMsg, fmtBr, refreshStorage */

(() => {
  const more = api.dvrmore;
  const P = () => window.__dvrpanel;
  const el = (...a) => P().el(...a);
  const msg = (id, text, err = false) => { const m = $(id); m.textContent = text; m.classList.toggle('err', err); };
  const guarded = (fn) => P().guarded(fn);
  const gb = (b) => (b / 1e9 >= 1000 ? `${(b / 1e12).toFixed(2)} TB` : `${Math.round(b / 1e9)} GB`);

  document.addEventListener('dvrpanel:tab', (e) => {
    if (e.detail === 'rec') loadRec();
    if (e.detail === 'hd') loadHd();
    if (e.detail === 'alerts') { loadPush(); loadEmail(); }
    if (e.detail === 'dvr') { loadNet(); loadMaint(); loadVersion(); loadPassUsers(); }
  });

  // ---------- Gravação ----------
  const REC = [['both', 'contínua + movimento'], ['continuous', 'só contínua'], ['motion', 'só movimento'], ['off', 'desligada']];
  let recCams = null;
  let recSaved = '';
  let recBase = null; // HD e dias que guarda hoje, para a estimativa

  async function loadRec() {
    msg('recMsg', 'Lendo o DVR…');
    try {
      const [r, st] = await Promise.all([more.recording(), api.storage({ channels: S.shown }).catch(() => null)]);
      recCams = r.cams;
      recSaved = JSON.stringify(recCams);
      recBase = st;
      renderRec();
      msg('recMsg', '');
    } catch (e) {
      msg('recMsg', errMsg(e), true);
    }
  }

  // Estimativa: bits por segundo das câmeras que gravam. Calibrada pelos dias que o HD guarda hoje.
  const load = (cams) => cams.filter((c) => c.record !== 'off').reduce((a, c) => a + c.bitRate + (c.light ? c.lightKbps : 0), 0);
  function estimate() {
    const box = $('recEstimate');
    if (!recBase || !recBase.total || !recCams) { box.textContent = ''; return; }
    const before = load(JSON.parse(recSaved));
    const after = load(recCams);
    const raw = (kbps) => (kbps ? recBase.total / ((kbps * 1000) / 8 * 86400) : Infinity);
    const daysNow = recBase.oldest ? (recBase.now - recBase.oldest) / 86400 : null;
    const factor = daysNow && before ? daysNow / raw(before) : 0.8;
    const est = raw(after) * factor;
    const fmt = (d) => (d === Infinity ? '—' : d >= 2 ? `~${d.toFixed(1).replace('.', ',')} dias` : `~${Math.round(d * 24)} h`);
    box.textContent = `HD ${gb(recBase.total)}: hoje guarda ${daysNow ? fmt(daysNow) : '?'}` +
      (after !== before ? ` · com estes valores, ${fmt(est)} (estimativa)` : '');
    box.classList.toggle('warn', after > before);
  }

  function renderRec() {
    const body = $('recRows');
    body.innerHTML = '';
    for (const c of recCams) {
      const row = el('div', { class: 'row' });
      const name = el('input', { value: c.name, maxlength: 31, title: 'Nome da câmera' });
      name.oninput = () => { c.name = name.value; dirtyRec(); };
      const rec = el('select', { title: 'Quando gravar' });
      for (const [v, t] of REC) rec.add(new Option(t, v));
      if (c.record === 'custom' || c.record === 'manual') rec.add(new Option(c.record === 'manual' ? 'manual (no DVR)' : 'personalizada (no DVR)', c.record));
      rec.value = c.record;
      rec.onchange = () => { c.record = rec.value; dirtyRec(); };
      const res = el('select', { title: 'Resolução' });
      for (const r of c.caps.resolutions) res.add(new Option(r, r));
      if (!c.caps.resolutions.includes(c.resolution)) res.add(new Option(c.resolution, c.resolution));
      res.value = c.resolution;
      res.onchange = () => { c.resolution = res.value; dirtyRec(); };
      const fps = el('select', { title: 'Quadros por segundo' });
      for (const f of [1, 2, 4, 6, 8, 10, 12, 15, 20, 25, 30].filter((x) => x <= c.caps.fpsMax || x === c.fps)) fps.add(new Option(`${f} q/s`, String(f)));
      fps.value = String(c.fps);
      fps.onchange = () => { c.fps = Number(fps.value); dirtyRec(); };
      const br = el('input', { type: 'number', min: c.caps.bitRate[0], max: c.caps.bitRate[1], step: 64, value: c.bitRate,
        title: `Taxa de bits em kbps (${c.caps.bitRate[0]} a ${c.caps.bitRate[1]}). Menor = mais dias no HD, imagem pior.` });
      br.oninput = () => { c.bitRate = Number(br.value) || c.bitRate; dirtyRec(); };
      const ctl = el('select', { title: 'CBR: taxa fixa. VBR: varia com a cena (economiza HD quando nada se mexe).' });
      for (const v of ['CBR', 'VBR']) ctl.add(new Option(v, v));
      ctl.value = c.control;
      ctl.onchange = () => { c.control = ctl.value; dirtyRec(); };
      const codec = el('select', { title: 'H.265 ocupa cerca de metade do H.264 com a mesma qualidade' });
      for (const v of c.caps.codecs) codec.add(new Option(v, v));
      codec.value = c.codec;
      codec.onchange = () => { c.codec = codec.value; dirtyRec(); };
      const light = el('input', { type: 'checkbox', checked: c.light,
        title: `Gravar também a versão leve (${c.lightKbps} kbps): 4× e 16× ficam mais leves para o DVR. Usa ~${Math.round((c.lightKbps / c.bitRate) * 100)}% a mais de HD nesta câmera.` });
      light.onchange = () => { c.light = light.checked; dirtyRec(); };
      row.append(el('span', { class: 'num' }, String(c.channel)), name, rec, res, fps, el('span', { class: 'kbps' }, br, ' kbps'), ctl, codec,
        el('label', { class: 'check' }, light));
      body.append(row);
    }
    dirtyRec();
  }
  function dirtyRec() {
    const d = JSON.stringify(recCams) !== recSaved;
    $('recSave').disabled = !d;
    $('recUndo').disabled = !d;
    estimate();
  }
  $('recUndo').onclick = () => { recCams = JSON.parse(recSaved); renderRec(); msg('recMsg', ''); };
  $('recSave').onclick = async () => {
    $('recSave').disabled = true;
    msg('recMsg', 'Salvando no DVR…');
    try {
      const changed = await guarded(() => more.saveRecording({ cams: recCams }));
      await loadRec();
      for (const c of recCams) {
        const s = S.channels.find((x) => x.channel === c.channel);
        if (s) s.name = c.name;
      }
      msg('recMsg', changed ? 'Salvo no DVR. Dá para desfazer na aba Histórico.' : 'Nada mudou.');
    } catch (e) {
      msg('recMsg', errMsg(e), true);
      dirtyRec();
    }
  };

  // ---------- HD ----------
  async function loadHd() {
    msg('hdMsg', 'Lendo o HD…');
    const box = $('hdBody');
    box.innerHTML = '';
    try {
      const h = await more.health();
      if (!h) throw new Error('Não consegui ler o HD do DVR');
      const ok = !h.problems.length;
      box.append(el('p', { class: `status ${ok ? 'ok' : ''}` }, ok ? 'HD saudável' : `Atenção: ${h.problems.join(' · ')}`));
      for (const d of h.disks) {
        const pct = d.total ? Math.round((d.used / d.total) * 100) : 0;
        const fill = el('i');
        fill.style.width = `${pct}%`; // pelo CSSOM (a política de segurança bloqueia style="" no HTML)
        box.append(el('div', { class: 'disk' },
          el('strong', {}, h.smart.model || d.name), el('small', {}, ` ${d.name} · estado: ${d.state === 'Success' ? 'normal' : d.state}`),
          el('div', { class: 'bar-h' }, fill),
          el('small', {}, `${gb(d.used)} de ${gb(d.total)} (${pct}%). Cheio é normal: o DVR grava por cima do mais antigo.`)));
      }
      if (h.smart.rows.length) {
        const tbl = el('div', { class: 'smart' }, el('div', { class: 'row head' },
          el('span', {}, 'Atributo'), el('span', {}, 'Valor'), el('span', {}, 'Pior'), el('span', {}, 'Limite'), el('span', {}, 'Situação')));
        for (const r of h.smart.rows) {
          const bad = r.status !== 'OK';
          const watch = h.watch[r.id];
          tbl.append(el('div', { class: `row ${bad ? 'bad' : ''}`, title: watch ? `Importante: ${watch}. Se o valor cair perto do limite, troque o HD.` : '' },
            el('span', {}, `${r.name}${watch ? ' ★' : ''}`), el('span', {}, String(r.value)), el('span', {}, String(r.worst)),
            el('span', {}, String(r.threshold)), el('span', {}, bad ? r.status : 'OK')));
        }
        box.append(el('h3', {}, `S.M.A.R.T (leitura do DVR de ${h.smart.when ? fmtBr(h.smart.when).slice(0, 16) : '?'})`), tbl,
          el('p', { class: 'hint' }, 'Valores de 1 a 200 (ou 253): quanto maior, melhor. O DVR acusa problema quando um valor fica abaixo do limite. ★ = os que mais indicam desgaste. O app confere a cada 6 h e avisa se aparecer problema.'));
      } else {
        box.append(el('p', { class: 'hint' }, 'O DVR ainda não registrou uma leitura S.M.A.R.T nos últimos 3 dias.'));
      }
      msg('hdMsg', '');
    } catch (e) {
      msg('hdMsg', errMsg(e), true);
    }
  }

  // ---------- alerta do celular (Guardian) ----------
  let push = null;
  let pushSaved = '';
  async function loadPush() {
    try {
      push = await guarded(() => more.push());
      pushSaved = JSON.stringify(push.channels);
      const box = $('puCams');
      box.innerHTML = '';
      // O que o Guardian assina, por câmera (juntando todos os celulares cadastrados).
      const subs = {};
      for (const ph of push.phones) for (const s of ph) for (const ch of s.channels) (subs[ch] ||= new Set()).add(s.code);
      for (const c of S.channels) {
        const v = push.channels[c.channel];
        if (!v) continue;
        const mk = (k, t) => { const i = el('input', { type: 'checkbox', checked: v[k] }); i.onchange = () => { v[k] = i.checked; dirtyPush(); }; return el('label', { class: 'check', title: t }, i); };
        const s = subs[c.channel] || new Set();
        const gets = [s.has('VideoMotion') || s.has('SmartMotionHuman') ? 'movimento' : '', s.has('VideoBlind') || s.has('VideoLoss') ? 'problemas' : ''].filter(Boolean);
        box.append(el('div', { class: 'row' }, el('span', {}, `${c.channel}. ${c.name}`),
          mk('motion', 'O DVR manda alerta de movimento desta câmera para o celular'),
          mk('problem', 'O DVR manda alerta de câmera tampada / sem sinal para o celular'),
          el('small', { class: gets.length ? '' : 'muted', title: 'O que o Guardian está assinando para esta câmera' },
            gets.length ? `Guardian: ${gets.join(', ')}` : 'Guardian não assina')));
      }
      const withCams = push.phones.filter((ph) => ph.some((s) => s.channels.length));
      const motionAny = push.phones.some((ph) => ph.some((s) => s.code === 'VideoMotion' || s.code === 'SmartMotionHuman'));
      $('puPhones').textContent = `${push.phones.length} celular(es) cadastrado(s) no DVR, ${withCams.length} com câmeras assinadas.` +
        (motionAny ? '' : ' Nenhum assina "movimento": para receber alerta de movimento no celular, ative no Guardian (dispositivo → notificações → detecção de movimento).');
      $('puBox').hidden = false;
      dirtyPush();
      msg('puMsg', '');
    } catch (e) {
      msg('puMsg', errMsg(e), true);
    }
  }
  function dirtyPush() { $('puSave').disabled = !push || JSON.stringify(push.channels) === pushSaved; }
  $('puSave').onclick = async () => {
    $('puSave').disabled = true;
    try {
      const r = await guarded(() => more.savePush({ channels: push.channels }));
      toast(r ? 'Alertas do celular salvos no DVR. Dá para desfazer na aba Histórico.' : 'Nada mudou.');
      loadPush();
    } catch (e) { msg('puMsg', errMsg(e), true); dirtyPush(); }
  };

  // ---------- e-mail do DVR (aba Avisos) ----------
  let email = null;
  async function loadEmail() {
    try {
      email = await guarded(() => more.email());
      $('emOn').checked = email.enable;
      $('emServer').value = email.server;
      $('emPort').value = email.port;
      $('emSec').value = email.security;
      $('emUser').value = email.user;
      $('emPass').value = '';
      $('emPass').placeholder = email.hasPassword ? '(senha salva no DVR)' : 'senha (no Gmail, use uma "senha de app")';
      $('emFrom').value = email.from;
      $('emTo').value = email.to.filter(Boolean).join(', ');
      $('emTitle').value = email.title;
      $('emAttach').checked = email.attach;
      $('emInterval').value = String(email.interval);
      const box = $('emCams');
      box.innerHTML = '';
      for (const c of S.channels) {
        const v = email.channels[c.channel] || { motion: false, problem: false };
        const mk = (k, t) => { const i = el('input', { type: 'checkbox', checked: v[k] }); i.onchange = () => { email.channels[c.channel] = { ...v, [k]: i.checked }; v[k] = i.checked; }; return el('label', { class: 'check', title: t }, i); };
        box.append(el('div', { class: 'row' }, el('span', {}, `${c.channel}. ${c.name}`), mk('motion', 'E-mail quando houver movimento'), mk('problem', 'E-mail quando a câmera for tampada ou ficar sem sinal')));
      }
      $('emBox').hidden = false;
      msg('emMsg', '');
    } catch (e) {
      msg('emMsg', errMsg(e), true);
    }
  }
  $('emSave').onclick = async () => {
    if (!email) return;
    const m = {
      enable: $('emOn').checked, server: $('emServer').value.trim(), port: Number($('emPort').value), security: $('emSec').value,
      user: $('emUser').value.trim(), password: $('emPass').value, from: $('emFrom').value.trim(),
      to: $('emTo').value.split(/[,;\s]+/).filter(Boolean), title: $('emTitle').value, attach: $('emAttach').checked,
      interval: Number($('emInterval').value), channels: email.channels,
    };
    $('emSave').disabled = true;
    try {
      const r = await guarded(() => more.saveEmail(m));
      toast(r ? 'E-mail do DVR salvo.' : 'Nada mudou.');
      loadEmail();
    } catch (e) {
      msg('emMsg', errMsg(e), true);
    } finally { $('emSave').disabled = false; }
  };

  // ---------- rede (aba DVR) ----------
  async function loadNet() {
    try {
      const n = await guarded(() => more.network());
      $('netInfo').textContent = `${n.dhcp ? 'Automático (DHCP)' : 'IP fixo'} · IP ${n.ip} · máscara ${n.mask} · roteador ${n.gateway} · MAC ${n.mac}`;
      if (!$('netIp').value) {
        const base = n.ip.split('.').slice(0, 3).join('.');
        $('netIp').value = n.dhcp ? `${base}.250` : n.ip;
      }
      $('netDhcp').hidden = n.dhcp;
      $('netMac').textContent = n.mac;
    } catch (e) {
      $('netInfo').textContent = errMsg(e);
    }
  }
  $('netFix').onclick = async () => {
    const ip = $('netIp').value.trim();
    if (!confirm(`Fixar o IP do DVR em ${ip}?\n\nO DVR some por alguns segundos e volta nesse endereço. Antes, o app confere se o IP está livre.\nSe o roteador entregar esse IP para outro aparelho, os dois brigam: o melhor é usar um número fora da faixa automática do roteador (ex.: .200 a .250) ou reservar o IP no próprio roteador.`)) return;
    $('netFix').disabled = true;
    try {
      await guarded(() => more.staticIp({ ip }));
      toast(`IP fixo salvo. O DVR passa a responder em ${ip} em alguns segundos.`, 7000);
      setTimeout(loadNet, 12000);
    } catch (e) { toast(errMsg(e), 6000); } finally { $('netFix').disabled = false; }
  };
  $('netDhcp').onclick = async () => {
    if (!confirm('Voltar o DVR para IP automático (DHCP)? O endereço pode mudar; o app procura o DVR de novo sozinho.')) return;
    try { await guarded(() => more.dhcp()); toast('DVR em IP automático. O app vai procurar o novo endereço.', 6000); } catch (e) { toast(errMsg(e)); }
  };

  // ---------- reinício automático ----------
  async function loadMaint() {
    try {
      const m = await guarded(() => more.maintenance());
      $('mtOn').checked = m.reboot;
      $('mtDay').value = String(m.day);
      $('mtTime').value = `${String(m.hour).padStart(2, '0')}:${String(m.minute).padStart(2, '0')}`;
    } catch { /* fica como está */ }
  }
  const saveMaint = async () => {
    const t = /^(\d{1,2}):(\d{2})$/.exec($('mtTime').value.trim());
    if (!t || +t[1] > 23 || +t[2] > 59) { toast('Horário no formato hh:mm.'); return; }
    try {
      const r = await guarded(() => more.saveMaintenance({ reboot: $('mtOn').checked, day: Number($('mtDay').value), hour: +t[1], minute: +t[2] }));
      if (r) toast($('mtOn').checked ? 'Reinício automático salvo.' : 'Reinício automático desligado.');
    } catch (e) { toast(errMsg(e)); loadMaint(); }
  };
  for (const id of ['mtOn', 'mtDay', 'mtTime']) $(id).addEventListener('change', saveMaint);

  // ---------- senha ----------
  async function loadPassUsers() {
    try {
      const g = await api.dvrset.general();
      const sel = $('pwUser');
      const keep = sel.value;
      sel.innerHTML = '';
      for (const u of g.users || [{ name: g.appUser }]) sel.add(new Option(u.name, u.name));
      if ([...sel.options].some((o) => o.value === keep)) sel.value = keep;
    } catch { /* sem lista */ }
  }
  $('pwGo').onclick = async () => {
    const name = $('pwUser').value;
    const n1 = $('pwNew').value;
    if (n1 !== $('pwNew2').value) { toast('A senha nova e a confirmação não conferem.'); return; }
    $('pwGo').disabled = true;
    try {
      await guarded(() => more.password({ name, oldPassword: $('pwOld').value, newPassword: n1 }));
      for (const id of ['pwOld', 'pwNew', 'pwNew2']) $(id).value = '';
      toast(`Senha de ${name} trocada. Anote a senha nova: o DVR não tem como recuperar.`, 7000);
    } catch (e) { toast(errMsg(e), 6000); } finally { $('pwGo').disabled = false; }
  };

  // ---------- versão e exportar ----------
  async function loadVersion() {
    try {
      const v = await more.version();
      $('verInfo').textContent = `${v.model} · firmware ${v.firmware}${v.build ? ` (${v.build.slice(0, 10)})` : ''} · hardware ${v.hardware}`;
    } catch (e) { $('verInfo').textContent = errMsg(e); }
  }
  $('cfgExport').onclick = async () => {
    try {
      const f = await guarded(() => more.exportConfig());
      if (f) toast(`Configuração salva em ${f}`, 6000);
    } catch (e) { toast(errMsg(e)); }
  };

  window.__dvrpanel2 = { loadRec, get recCams() { return recCams; }, loadHd, loadEmail, loadPush, get push() { return push; } };
  void refreshStorage;
})();
