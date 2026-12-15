// Miniaturas da gravação (lista de movimentos, resumo do dia, prévia da linha do tempo).
// Poucas por vez, para não sobrecarregar o DVR, e guardadas na memória.

import 'dart:async';
import 'dart:collection';
import 'dart:typed_data';

import 'dvr/frames.dart';
import 'state.dart';

class Thumbs {
  Thumbs(this.app);
  final AppState app;
  final _cache = <String, Uint8List>{};
  final _waiting = <String, Completer<Uint8List?>>{};
  final _queue = Queue<(String, int, int)>();
  int _running = 0;
  static const parallel = 2;

  Uint8List? cached(int ch, int t) => _cache['$ch:$t'];

  Future<Uint8List?> get(int ch, int t) {
    final key = '$ch:$t';
    final c = _cache[key];
    if (c != null) return Future.value(c);
    final w = _waiting[key];
    if (w != null) return w.future;
    final done = Completer<Uint8List?>();
    _waiting[key] = done;
    _queue.add((key, ch, t));
    _pump();
    return done.future;
  }

  /// Esquece pedidos que ainda não começaram (a tela que pediu foi fechada).
  void cancelPending() {
    while (_queue.isNotEmpty) {
      final (key, _, _) = _queue.removeFirst();
      _waiting.remove(key)?.complete(null);
    }
  }

  void _pump() {
    while (_running < parallel && _queue.isNotEmpty) {
      final (key, ch, t) = _queue.removeFirst();
      _running++;
      recordedFrame(app.client, ch, t, width: 320, height: 360, quality: 75).then((jpg) {
        if (jpg != null) {
          _cache[key] = jpg;
          if (_cache.length > 400) _cache.remove(_cache.keys.first);
        }
        _waiting.remove(key)?.complete(jpg);
      }, onError: (_) {
        _waiting.remove(key)?.complete(null);
      }).whenComplete(() {
        _running--;
        _pump();
      });
    }
  }
}
