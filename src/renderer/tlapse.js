'use strict';
// Janela do timelapse: escolhe câmera, intervalo e duração; o vídeo é gerado no processo principal
// (timelapse.js) e aparece na lista de tarefas, com progresso e botão de cancelar.
/* global S, $, api, pref, chName, dayOf, fmtBr, parseBr, dur, dvrNow, hasRecordings, addJob, toast, errMsg */

const TL_FPS = 30;
const TL_SECS_PER_FRAME = 0.3; // medido: 0,17 s por quadro sozinho, ~0,3 s com a grade ao vivo aberta

// Abre a janela já preenchida (resumo do dia, botão do recorte).
function openTimelapse({ channel, start, end } = {}) {
  const sel = $('tlCam');
  sel.innerHTML = '';
  const chans = [...S.shown, ...S.channels.map((c) => c.channel).filter((ch) => !S.shown.includes(ch) && hasRecordings(ch))];
  for (const ch of chans) sel.add(new Option(chName(ch), String(ch)));
  const want = channel || pref.get('tlCam', null) || S.single || S.shown[0];
  sel.value = chans.includes(want) ? String(want) : String(chans[0] || '');
  const s = start ?? S.day;
  const e = end ?? Math.min(S.day + 86399, Math.floor(dvrNow()));
  $('tlFrom').value = fmtBr(s).slice(0, 16);
  $('tlTo').value = fmtBr(e).slice(0, 16);
  $('tlWhat').value = pref.get('tlWhat', 'all') === 'motion' ? 'motion' : 'all';
  $('tlLen').value = String([15, 30, 60, 120].includes(pref.get('tlLen', 60)) ? pref.get('tlLen', 60) : 60);
  tlEstimate();
  $('tlDlg').showModal();
}

function tlRead() {
  const ch = Number($('tlCam').value);
  const a = parseBr($('tlFrom').value, S.day);
  const b0 = parseBr($('tlTo').value, a == null ? S.day : dayOf(a));
  // "Até" só com o minuto: inclui o minuto inteiro.
  const b = b0 != null && /^\S+\s+\d{1,2}:\d{2}$|^\d{1,2}:\d{2}$/.test($('tlTo').value.trim()) ? b0 + 59 : b0;
  return { ch, a, b, motion: $('tlWhat').value === 'motion', len: Number($('tlLen').value) };
}

// Tempo gravado no intervalo (pelo que o app já sabe do dia exibido); fora dele, uma estimativa.
function tlRecorded(ch, a, b, motion) {
  if (dayOf(a) === S.day && b <= S.day + 86400 && !S.recsLoading) {
    return (S.recs[ch] || []).filter((r) => !motion || r.motion)
      .reduce((t, r) => t + Math.max(0, Math.min(r.end, b) - Math.max(r.start, a)), 0);
  }
  return motion ? null : b - a;
}

function tlEstimate() {
  const { ch, a, b, motion, len } = tlRead();
  $('tlFrom').classList.toggle('invalid', a == null);
  $('tlTo').classList.toggle('invalid', b == null);
  const msg = $('tlEstimate');
  msg.className = 'msg';
  $('tlGo').disabled = true;
  if (!ch) { msg.textContent = 'Nenhuma câmera com gravação.'; return; }
  if (a == null || b == null) { msg.textContent = 'Use dd/mm/aaaa hh:mm.'; return; }
  if (b <= a) { msg.className = 'msg err'; msg.textContent = 'O fim está antes do início.'; return; }
  if (b - a > 7 * 86400) { msg.className = 'msg err'; msg.textContent = 'No máximo 7 dias.'; return; }
  $('tlGo').disabled = false;
  const rec = tlRecorded(ch, a, b, motion);
  if (rec != null && rec < 30) {
    msg.className = 'msg err';
    msg.textContent = motion ? 'Nenhum movimento gravado nesse intervalo.' : 'Não há gravação nesse intervalo.';
    $('tlGo').disabled = true;
    return;
  }
  const frames = Math.min(len * TL_FPS, 3600, rec == null ? Infinity : Math.floor(rec));
  const secs = frames / TL_FPS;
  const wait = Math.max(1, Math.round((frames * TL_SECS_PER_FRAME) / 60));
  const parts = [];
  if (rec != null) {
    parts.push(`${dur(rec)} gravados viram ${dur(secs)} de vídeo (${Math.round(rec / secs)}× mais rápido), uma foto a cada ${dur(rec / frames)}.`);
  } else parts.push(`Até ${frames} fotos (${dur(secs)} de vídeo), espalhadas pelos movimentos.`);
  parts.push(`Leva uns ${wait} min. Dá para continuar usando o app.`);
  msg.textContent = parts.join(' ');
}

async function runTimelapse() {
  const { ch, a, b, motion, len } = tlRead();
  if (!ch || a == null || b == null || b <= a) return;
  pref.set('tlCam', ch);
  pref.set('tlWhat', motion ? 'motion' : 'all');
  pref.set('tlLen', len);
  $('tlDlg').close();
  const job = addJob(`Timelapse ${chName(ch)} ${fmtBr(a).slice(0, 16)} → ${fmtBr(b).slice(dayOf(a) === dayOf(b) ? 11 : 0, 16)}${motion ? ' (movimentos)' : ''}`);
  const cancel = document.createElement('button');
  cancel.className = 'link';
  cancel.textContent = 'cancelar';
  cancel.onclick = () => { cancel.disabled = true; api.timelapse.cancel(); };
  job.el.appendChild(cancel);
  job.set('buscando gravações…');
  const off = api.timelapse.onProgress((p) => {
    if (p.stage === 'buscando') job.set('buscando gravações…');
    else if (p.stage === 'quadros') {
      const left = p.eta == null ? '' : ` · faltam ~${p.eta >= 90 ? `${Math.round(p.eta / 60)} min` : `${p.eta} s`}`;
      job.set(`foto ${p.done} de ${p.total}${left}`, p.done / p.total);
    }
  });
  try {
    const r = await api.timelapse.run({ channel: ch, start: a, end: b, frames: Math.min(len * TL_FPS, 3600), fps: TL_FPS, motionOnly: motion });
    cancel.remove();
    job.done(r.file);
    toast(`Timelapse pronto: ${dur(r.seconds)} de vídeo com ${r.frames} fotos${r.failed ? ` (${r.failed} não vieram do DVR)` : ''}.`, 6000);
  } catch (e) {
    cancel.remove();
    job.fail(/cancelado/.test(errMsg(e)) ? 'cancelado' : errMsg(e));
  } finally {
    off();
  }
}

$('tlBtn').onclick = () => openTimelapse(); // começa com o dia exibido inteiro
$('tlDay').onclick = () => {
  $('tlFrom').value = fmtBr(S.day).slice(0, 16);
  $('tlTo').value = fmtBr(Math.min(S.day + 86399, Math.floor(dvrNow()))).slice(0, 16);
  tlEstimate();
};
$('tlUseCut').onclick = () => {
  const a = parseBr($('cutStart').value, S.day);
  const b = parseBr($('cutEnd').value, S.day);
  if (a == null || b == null || b <= a) { toast('Escolha antes o início e o fim do recorte.'); return; }
  $('tlFrom').value = fmtBr(a).slice(0, 16);
  $('tlTo').value = fmtBr(b).slice(0, 16);
  tlEstimate();
};
for (const id of ['tlCam', 'tlWhat', 'tlLen']) $(id).onchange = tlEstimate;
for (const id of ['tlFrom', 'tlTo']) $(id).addEventListener('input', tlEstimate);
$('tlCancel').onclick = () => $('tlDlg').close();
$('tlGo').onclick = runTimelapse;
window.__tl = { openTimelapse, runTimelapse, tlRead };
