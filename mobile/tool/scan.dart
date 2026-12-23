// Mostra os DVRs da rede (mesma busca do app, sem senha): dart run tool/scan.dart
import 'package:visor_dvr/dvr/discovery.dart';

Future<void> main() async {
  final t = Stopwatch()..start();
  final l = await scanDvrs();
  print('${l.isEmpty ? 'nenhum DVR' : l.join(', ')} (${t.elapsedMilliseconds} ms)');
}
