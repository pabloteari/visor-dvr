// Teste no computador: .dav -> .ts com o mesmo código do app.
import 'dart:io';
import 'package:visor_dvr/dvr/dhav.dart';
import 'package:visor_dvr/dvr/ts.dart';

Future<void> main(List<String> args) async {
  final out = File(args[1]).openWrite();
  final clock = DhavClock();
  TsMuxer? ts;
  double? t0;
  await for (final p in dhavPackets(File(args[0]).openRead())) {
    if (!p.isVideo) continue;
    final t = clock.time(p);
    t0 ??= t;
    ts ??= TsMuxer(hevc: isHevc(p.payload) ?? true);
    out.add(ts.frame(p.payload, t - t0 + 1, p.isKey));
  }
  await out.close();
}
