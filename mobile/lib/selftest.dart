// Teste automático no aparelho (só em APK de teste: --dart-define=SELFTEST=true).
// Usa o DVR de verdade e não muda nada nele. Resultado no log: "[teste] OK/FALHOU ...".
// "[teste] TELA nome" avisa o script do computador para tirar um print da tela.

import 'dart:async';
import 'dart:io';
import 'dart:math';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import 'dvr/time.dart';
import 'state.dart';
import 'ui/cut.dart';
import 'ui/home.dart';
import 'ui/motions.dart';

const selfTest = bool.fromEnvironment('SELFTEST');

Future<void> runSelfTest(HomePageState h) async {
  var fails = 0;
  void check(String n, bool ok, [String info = '']) {
    if (!ok) fails++;
    debugPrint('[teste] ${ok ? 'OK    ' : 'FALHOU'} $n $info');
  }

  Future<void> wait(int ms) => Future<void>.delayed(Duration(milliseconds: ms));
  Future<void> screen(String n) async {
    debugPrint('[teste] TELA $n');
    await wait(1500);
  }

  Future<bool> until(bool Function() f, {int secs = 20}) async {
    for (var i = 0; i < secs * 4; i++) {
      if (f()) return true;
      await wait(250);
    }
    return f();
  }

  bool playing(List<int> chs) => chs.every((c) {
        final t = h.tiles[c];
        return t != null && (!t.active ? (t.message ?? '').contains('Sem gravação') : !t.loading && t.player.state.width != null);
      });
  Future<double> rate(int secs) async {
    final a = h.pos();
    final b0 = h.app.media.bytesIn;
    final w = Stopwatch()..start();
    await wait(secs * 1000);
    final s = w.elapsedMilliseconds / 1000;
    debugPrint('[teste] vazão do DVR: ${((h.app.media.bytesIn - b0) * 8 / s / 1e6).toStringAsFixed(1)} Mbit/s');
    return (h.pos() - a) / s;
  }

  if (const String.fromEnvironment('SELFTEST_MODE') == 'estresse') {
    await stressTest(h);
    return;
  }
  try {
    final app = h.app;
    final sw = Stopwatch()..start();
    final liveOk = await until(() => playing(app.shown));
    check('ao vivo: todas as câmeras da grade abrem', liveOk, '${app.shown.length} câmeras em ${(sw.elapsedMilliseconds / 1000).toStringAsFixed(1)} s');
    await screen('1-grade');
    await until(() => !app.recsLoading, secs: 60);
    check('gravações do dia carregadas', app.recs.values.any((l) => l.isNotEmpty), app.shown.map((c) => '${app.chName(c)}=${app.recs[c]?.length ?? 0}').join(' '));
    final ch = app.shown.contains(2) ? 2 : app.shown.first;

    // uma câmera ampliada, alta qualidade
    h.toggleSingle(ch);
    final singleOk = await until(() => playing([ch]) && (h.tiles[ch]!.player.state.width ?? 0) >= 900);
    check('câmera ampliada em alta qualidade', singleOk, '${h.tiles[ch]!.player.state.width}x${h.tiles[ch]!.player.state.height}');
    await screen('2-camera');

    // gravação
    // 10h de hoje, ou duas horas atrás se ainda não deu 11h (pode cair em ontem)
    final t = min(app.day + 10 * 3600, (app.dvrNow() ~/ 60) * 60 - 2 * 3600);
    await h.seek(t.toDouble());
    final pbOk = await until(() => playing([ch]) && h.tiles[ch]!.dvrTime() != null);
    await wait(1500);
    final p0 = h.pos();
    check('gravação abre no horário pedido', pbOk && (p0 - t).abs() < 6, 'posição ${fmtHms(p0)} (pedido ${fmtHms(t)})');
    final r1 = await rate(8);
    check('gravação 1× anda no ritmo', r1 > 0.7 && r1 < 1.3, 'ritmo ${r1.toStringAsFixed(2)}×');
    await screen('3-gravacao');
    for (final x in [4, 16]) {
      h.setSpeed(x);
      await until(() => playing([ch]) && h.tiles[ch]!.dvrTime() != null);
      await wait(3000);
      final r = await rate(10);
      check('gravação $x× (uma câmera)', r > x * 0.6 && r < x * 1.4, 'ritmo ${r.toStringAsFixed(1)}×');
    }
    // grade em 4×
    h.setSpeed(4);
    h.toggleSingle(ch);
    final gridOk = await until(() => playing(app.shown), secs: 30);
    await wait(3000);
    final rg = await rate(10);
    check('grade em 4×', gridOk && rg > 4 * 0.6 && rg < 4 * 1.4, 'ritmo ${rg.toStringAsFixed(1)}×');
    await screen('4-grade-4x');
    h.setSpeed(1);

    // próximo movimento
    final before = h.pos();
    h.jumpMotion(1);
    await until(() => h.pos() > before + 2 || playing(app.shown), secs: 15);
    await wait(2500);
    final starts = app.motions().map((e) => e.start).where((s) => s > before + 1).toList();
    final p2 = h.pos();
    check('pula para o próximo movimento', starts.isNotEmpty && (p2 - (starts.first - 3)).abs() < 8, 'foi para ${fmtHms(p2)}, movimento ${starts.isEmpty ? '-' : fmtHms(starts.first)}');

    // foto da gravação
    final ok = await h.photo(ch);
    check('foto da gravação salva na galeria', ok);

    // recorte de 20 s
    final f = await exportClip(app, ch, t, t + 20, (_) {});
    final size = await File(f).length();
    check('recorte de 20 s convertido para MP4', size > 100000, '${(size / 1048576).toStringAsFixed(1)} MB em $f');
    await File(f).copy('/sdcard/Download/recorte-teste.mp4').catchError((_) => File(f));

    // resumo do dia
    final nav = Navigator.of(h.context);
    unawaited(nav.push(MaterialPageRoute<MotionEvent>(builder: (_) => SummaryPage(app: app, thumbs: h.thumbs))));
    final motions = app.motions();
    final thumbsOk = await until(() => motions.take(4).every((e) => h.thumbs.cached(e.channel, thumbTime(e)) != null), secs: 30);
    check('resumo do dia: miniaturas', motions.isNotEmpty && thumbsOk, '${motions.length} movimentos');
    await screen('5-resumo');
    nav.pop();
    await wait(800);
    unawaited(showMotions(h.context, app, h.thumbs));
    await wait(4000);
    await screen('6-movimentos');
    nav.pop();
    h.goLive();
    await until(() => playing(app.shown));
    await screen('7-ao-vivo');
    // deitado, com uma câmera ampliada
    h.toggleSingle(ch);
    await SystemChrome.setPreferredOrientations([DeviceOrientation.landscapeLeft]);
    await until(() => playing([ch]));
    await wait(2500);
    await screen('8-deitado');
    await SystemChrome.setPreferredOrientations([]);
    h.toggleSingle(ch);
    debugPrint('[teste] tempo total ${(sw.elapsedMilliseconds / 1000).round()} s; ${fails == 0 ? 'TUDO OK' : 'COM $fails FALHA(S)'}');
  } catch (e, st) {
    debugPrint('[teste] FALHOU erro $e ${st.toString().split('\n').take(4).join(' | ')}');
  }
  debugPrint('[teste] FIM ${max(0, fails)}');
}

/// Toques seguidos na linha do tempo (o que fechou o app no Redmi): 20 saltos, 0,6 a 1,5 s entre eles,
/// na grade e com uma câmera ampliada, em 1× e 4×.
Future<void> stressTest(HomePageState h) async {
  final app = h.app;
  final rnd = Random(7);
  Future<void> wait(int ms) => Future<void>.delayed(Duration(milliseconds: ms));
  for (var i = 0; i < 120 && app.recsLoading; i++) {
    await wait(250);
  }
  // horários já gravados (entre 0h30 e 2 min atrás); um em cada cinco vai para o ao vivo
  final t0 = app.day + 1800;
  final span = max(600, app.dvrNow().floor() - 120 - t0);
  final sw = Stopwatch()..start();
  for (final (label, single, speed) in [('grade 1x', false, 1), ('grade 4x', false, 4), ('ampliada 1x', true, 1), ('ampliada 16x', true, 16)]) {
    if (single && h.single == null) h.toggleSingle(app.shown.first);
    if (!single && h.single != null) h.toggleSingle(h.single!);
    h.setSpeed(speed);
    for (var i = 0; i < 20; i++) {
      await h.seek(i % 5 == 4 ? app.dvrNow() : (t0 + rnd.nextInt(span)).toDouble());
      await wait(600 + rnd.nextInt(900));
    }
    await wait(8000);
    final ok = h.visible.where((c) {
      final t = h.tiles[c]!;
      return t.active ? (!t.loading && t.player.state.width != null) : (t.message ?? '').contains('Sem gravação');
    }).length;
    debugPrint('[teste] estresse $label: 20 saltos, depois ${ok}/${h.visible.length} câmeras com imagem (${(sw.elapsedMilliseconds / 1000).round()} s)');
    debugPrint('[teste]   conexões ${app.media.open}, esperando DVR ${app.media.dvrPending}, erro "${app.media.lastError}"; '
        '${h.visible.map((c) { final t = h.tiles[c]!; return '$c:${t.active ? 'a' : '-'}${t.loading ? 'L' : ''}${t.failed ? 'F' : ''} ${t.message ?? ''} pos=${t.player.state.position.inSeconds} w=${t.player.state.width} erro="${t.lastError}"'; }).join(' | ')}');
  }
  debugPrint('[teste] FIM estresse sem fechar');
}
