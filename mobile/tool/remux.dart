// Teste no computador: .dav -> .mp4 com o mesmo código do app.
// Uso: dart run tool/remux.dart entrada.dav saida.mp4 [giro]
import 'dart:io';

import 'package:visor_dvr/dvr/mp4.dart';

Future<void> main(List<String> args) async {
  final r = await davToMp4(File(args[0]).openRead(), args[1], rotation: args.length > 2 ? int.parse(args[2]) : 0);
  stdout.writeln(r == null ? 'sem vídeo' : 'quadros ${r.$1}, duração ${r.$2.toStringAsFixed(2)} s');
}
