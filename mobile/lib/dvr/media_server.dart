// Servidor local (só 127.0.0.1, com token) que entrega a gravação do DVR ao player como MPEG-TS.
//
// - Baixa por HTTP (loadfile) em pedaços que crescem (30 s, 1, 2, 5 min × velocidade), porque o DVR
//   demora para começar um trecho longo, e pede o próximo uns segundos antes de o atual acabar.
// - Os pedaços se sobrepõem (cada um começa num quadro-chave até 2 s antes): quadros já enviados
//   são descartados pelo número do quadro, então o vídeo não volta no tempo.
// - Buracos na gravação viram um pulo curto (o player não fica parado esperando o tempo do buraco).
// - Guarda, para cada sessão, a relação "tempo do vídeo -> horário do DVR", usada para saber
//   onde a gravação está (e para a linha do tempo).
// - Em 8× e 16× manda só os quadros-chave (bem menos trabalho para o celular).

import 'dart:async';
import 'dart:io';
import 'dart:math';

import 'dahua.dart';
import 'dhav.dart';
import 'ts.dart';

const _pieces = [30, 60, 120, 300];
const _prefetch = 8.0; // segundos de relógio antes do fim do pedaço atual
const _limit = 6 * 3600;

class PlaySession {
  PlaySession(this.id, this.channel, this.start, this.speed, {this.keyOnly = false});
  final String id;
  final int channel;
  final int start;
  final int speed;
  final bool keyOnly; // só quadros-chave (acelerado)
  bool opened = false;
  bool ended = false;
  final _map = <(double, double)>[]; // (tempo do vídeo, horário do DVR), nos quadros-chave

  /// Horário do DVR para a posição do player (segundos desde o começo do vídeo).
  double? dvrTimeAt(double videoSecs) {
    if (_map.isEmpty) return null;
    // tempo do player começa no primeiro quadro (o player "rebaseia" para 0)
    final v = videoSecs + _map.first.$1;
    var lo = 0, hi = _map.length - 1;
    while (lo < hi) {
      final mid = (lo + hi + 1) >> 1;
      if (_map[mid].$1 <= v) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    final (pv, pt) = _map[lo];
    return pt + max(0, v - pv);
  }
}

class MediaServer {
  MediaServer(this.client);

  DahuaClient Function() client;
  late final HttpServer _srv;
  final _token = List.generate(16, (_) => Random.secure().nextInt(256).toRadixString(16).padLeft(2, '0')).join();
  final _sessions = <String, PlaySession>{};
  final _active = <int, void Function()>{}; // canal -> encerra a conexão em andamento
  int _fast = 0;
  int _n = 0;
  int bytesIn = 0; // total baixado do DVR (para medir a vazão)

  bool get fastActive => _fast > 0;

  Future<void> start() async {
    _srv = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    _srv.listen(_handle);
  }

  Future<void> close() async => _srv.close(force: true);

  /// Cria uma sessão de gravação e devolve (sessão, endereço para o player).
  (PlaySession, String) create(int channel, int start, int speed, {bool keyOnly = false}) {
    final id = '${DateTime.now().microsecondsSinceEpoch.toRadixString(36)}${_n++}';
    final s = PlaySession(id, channel, start, speed, keyOnly: keyOnly || speed >= 8);
    _sessions[id] = s;
    // sessões nunca abertas somem em 1 min
    Timer(const Duration(minutes: 1), () {
      if (!(_sessions[id]?.opened ?? true)) _sessions.remove(id);
    });
    if (_sessions.length > 40) _sessions.remove(_sessions.keys.first);
    return (s, 'http://127.0.0.1:${_srv.port}/$_token/$id.ts');
  }

  PlaySession? session(String id) => _sessions[id];

  Future<void> _handle(HttpRequest req) async {
    final m = RegExp(r'^/([0-9a-f]{32})/([0-9a-z]+)\.ts$').firstMatch(req.uri.path);
    final s = m != null && m.group(1) == _token ? _sessions[m.group(2)] : null;
    if (s == null || s.opened) {
      req.response.statusCode = 404;
      await req.response.close();
      return;
    }
    s.opened = true;
    // uma conexão por câmera: a anterior é encerrada já
    _active[s.channel]?.call();
    var stopped = false;
    HttpClientResponse? cur;
    Future<_Piece>? next;
    void stop() {
      stopped = true;
      abortResponse(cur);
      next?.then((p) => abortResponse(p.res), onError: (_) {});
    }

    _active[s.channel] = stop;
    final fast = s.speed >= 2;
    if (fast) _fast++;
    final res = req.response
      ..bufferOutput = false
      ..headers.contentType = ContentType('video', 'mp2t')
      ..headers.set(HttpHeaders.cacheControlHeader, 'no-store');
    final keyOnly = s.keyOnly;
    final end = s.start + _limit;
    TsMuxer? ts;
    double? outT; // tempo do último quadro enviado (no vídeo)
    double? lastDvr; // horário do DVR do último quadro enviado
    var lastFrame = -1;
    var k = 0;
    var misses = 0;

    Future<_Piece> piece(int from) {
      final int len = _pieces[min(k++, _pieces.length - 1)] * max(1, min(s.speed, 4));
      final int to = min(from + len, end);
      return client().openClip(s.channel, from, to).then(
            (r) => _Piece(from, to, r, int.tryParse(r.headers.value(HttpHeaders.contentLengthHeader) ?? '') ?? 0),
            onError: (Object e) => _Piece(from, to, null, 0, error: e),
          );
    }

    try {
      var p = piece(s.start);
      while (!stopped) {
        final pc = await p;
        if (stopped) break;
        if (pc.res == null) {
          if (++misses > 10 || pc.to >= end) break;
          p = piece(pc.to);
          continue;
        }
        misses = 0;
        cur = pc.res;
        next = null;
        final clock = DhavClock();
        var got = 0;
        await for (final pk in dhavPackets(pc.res!.map((c) {
          got += c.length;
          bytesIn += c.length;
          // perto do fim do pedaço: já pede o próximo
          if (next == null && pc.to < end) {
            final left = (pc.total > 0 ? 1 - got / pc.total : 0.5) * (pc.to - pc.from) / s.speed;
            if (left < _prefetch) next = piece(pc.to);
          }
          return c;
        }))) {
          if (stopped) break;
          if (!pk.isVideo) continue;
          final t = clock.time(pk);
          // já enviado (sobreposição entre pedaços)
          if (pk.frame <= lastFrame && lastDvr != null && t <= lastDvr + 1) continue;
          if (keyOnly && !pk.isKey) {
            lastFrame = max(lastFrame, pk.frame);
            continue;
          }
          ts ??= TsMuxer(hevc: isHevc(pk.payload) ?? true);
          if (outT == null) {
            outT = 1.0;
          } else {
            var d = t - lastDvr!;
            // buraco na gravação (ou volta do relógio): vira um passo curto
            if (d > (keyOnly ? 6 : 2.5) || d <= 0) d = keyOnly ? 0.5 : 1 / 15;
            outT = outT + d;
          }
          lastDvr = t;
          lastFrame = pk.frame;
          if (pk.isKey) s._map.add((outT, t));
          res.add(ts.frame(pk.payload, outT, pk.isKey));
          if (pk.isKey) await res.flush();
        }
        if (stopped || pc.to >= end) break;
        p = next ?? piece(pc.to);
      }
    } catch (_) {
      // player fechou a conexão ou o DVR caiu: encerra
    } finally {
      s.ended = true;
      if (fast) _fast--;
      if (_active[s.channel] == stop) _active.remove(s.channel);
      stop();
      await res.close().catchError((_) {});
    }
  }
}

class _Piece {
  _Piece(this.from, this.to, this.res, this.total, {this.error});
  final int from;
  final int to;
  final HttpClientResponse? res;
  final int total;
  final Object? error;
}
