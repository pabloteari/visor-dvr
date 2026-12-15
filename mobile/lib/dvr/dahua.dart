// Cliente da API HTTP do DVR (padrão Dahua, usado pela Intelbras), com autenticação Digest.
// Mesma lógica do app do computador (src/main/dahua.js).

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';

import 'time.dart';

String _md5(String s) => md5.convert(utf8.encode(s)).toString();

Map<String, String> parseChallenge(String header) {
  final out = <String, String>{};
  for (final m in RegExp(r'(\w+)=(?:"([^"]*)"|([^,\s]+))').allMatches(header)) {
    out[m.group(1)!.toLowerCase()] = m.group(2) ?? m.group(3) ?? '';
  }
  return out;
}

Map<String, String> parseKv(String text) {
  final out = <String, String>{};
  for (final line in const LineSplitter().convert(text)) {
    final i = line.indexOf('=');
    if (i > 0) out[line.substring(0, i).trim()] = line.substring(i + 1).trim();
  }
  return out;
}

/// Encerra um download no meio (fecha a conexão com o DVR).
void abortResponse(HttpClientResponse? r) {
  if (r == null) return;
  try {
    r.detachSocket().then((s) => s.destroy(), onError: (_) {});
  } catch (_) {
    // já encerrada
  }
}

class DvrError implements Exception {
  DvrError(this.message, {this.status});
  final String message;
  final int? status;
  @override
  String toString() => message;
}

class Channel {
  Channel(this.channel, this.name);
  final int channel;
  String name;
}

class Rec {
  Rec(this.start, this.end, this.motion);
  final int start;
  final int end;
  final bool motion;
}

class DeviceInfo {
  DeviceInfo(this.type, this.channels, this.now);
  final String type;
  final List<Channel> channels;
  final int now;
}

class DahuaClient {
  DahuaClient({required this.host, required this.user, required this.pass, this.port = 80})
      : _http = HttpClient()
          ..connectionTimeout = const Duration(seconds: 6)
          ..idleTimeout = const Duration(seconds: 10)
          ..maxConnectionsPerHost = 8;

  final String host;
  final int port;
  final String user;
  final String pass;
  final HttpClient _http;
  final _rnd = Random.secure();
  int _pendingClips = 0;

  void close() => _http.close(force: true);

  // Neste DVR cada "nonce" do Digest vale para UMA requisição só: cada pedido pega o seu desafio.
  String _authHeader(String method, String uri, Map<String, String> c) {
    final ha1 = _md5('$user:${c['realm']}:$pass');
    final ha2 = _md5('$method:$uri');
    const nc = '00000001';
    final cnonce = List.generate(8, (_) => _rnd.nextInt(256).toRadixString(16).padLeft(2, '0')).join();
    final qop = c['qop']?.split(',').first.trim();
    final response = qop != null ? _md5('$ha1:${c['nonce']}:$nc:$cnonce:$qop:$ha2') : _md5('$ha1:${c['nonce']}:$ha2');
    var h = 'Digest username="$user", realm="${c['realm']}", nonce="${c['nonce']}", uri="$uri", '
        'response="$response", algorithm=MD5';
    if (qop != null) h += ', qop=$qop, nc=$nc, cnonce="$cnonce"';
    if (c.containsKey('opaque')) h += ', opaque="${c['opaque']}"';
    return h;
  }

  Future<HttpClientResponse> _send(String uri, Duration timeout, String? auth) async {
    final req = await _http.getUrl(Uri.parse('http://$host:$port$uri')).timeout(timeout);
    if (auth != null) req.headers.set(HttpHeaders.authorizationHeader, auth);
    return req.close().timeout(timeout, onTimeout: () {
      req.abort();
      throw DvrError('tempo esgotado falando com o DVR');
    });
  }

  /// GET autenticado. Uma tentativa só com a senha: se o DVR recusar, é usuário ou senha errados
  /// (insistir poderia bloquear a conta no DVR).
  Future<HttpClientResponse> rawGet(String uri, {Duration timeout = const Duration(seconds: 15)}) async {
    final first = await _send(uri, timeout, null);
    if (first.statusCode != 401) return first;
    final www = first.headers.value(HttpHeaders.wwwAuthenticateHeader) ?? '';
    await first.drain<void>().catchError((_) {});
    if (!www.toLowerCase().startsWith('digest')) throw DvrError('DVR pediu autenticação não suportada');
    final res = await _send(uri, timeout, _authHeader('GET', uri, parseChallenge(www)));
    if (res.statusCode == 401) {
      await res.drain<void>().catchError((_) {});
      throw DvrError('Usuário ou senha incorretos', status: 401);
    }
    return res;
  }

  Future<String> getText(String uri) async {
    final res = await rawGet(uri);
    final body = await res.transform(const Utf8Decoder(allowMalformed: true)).join();
    if (res.statusCode != 200) {
      throw DvrError('DVR respondeu ${res.statusCode}: ${body.trim().substring(0, min(200, body.trim().length))}', status: res.statusCode);
    }
    return body;
  }

  Future<Map<String, String>> systemInfo() async => parseKv(await getText('/cgi-bin/magicBox.cgi?action=getSystemInfo'));

  Future<int> currentTime() async =>
      toSec(parseKv(await getText('/cgi-bin/global.cgi?action=getCurrentTime'))['result'] ?? '');

  Future<DeviceInfo> deviceInfo() async {
    final type = parseKv(await getText('/cgi-bin/magicBox.cgi?action=getDeviceType'))['type'] ?? '';
    final titles = parseKv(await getText('/cgi-bin/configManager.cgi?action=getConfig&name=ChannelTitle'));
    final count = int.tryParse(parseKv(await getText('/cgi-bin/devVideoInput.cgi?action=getCollect'))['result'] ?? '') ?? 0;
    final chans = [for (var i = 0; i < count; i++) Channel(i + 1, titles['table.ChannelTitle[$i].Name'] ?? 'Canal ${i + 1}')];
    return DeviceInfo(type, chans, await currentTime());
  }

  // Vídeo primeiro: uma busca de gravações segura o início de um download por vários segundos.
  Future<void> _clipsIdle([int maxMs = 8000]) async {
    final t0 = DateTime.now();
    while (_pendingClips > 0 && DateTime.now().difference(t0).inMilliseconds < maxMs) {
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
  }

  /// Trechos gravados entre start e end. Em buscas longas o DVR às vezes responde "nada":
  /// busca em janelas de até 12 h e junta.
  Future<List<Rec>> findRecordings(int channel, int start, int end) async {
    const win = 12 * 3600;
    if (end - start <= win + 3600) return _findOnce(channel, start, end);
    final out = <Rec>[];
    for (var a = start; a < end; a += win) {
      for (final r in await _findOnce(channel, a, min(end, a + win))) {
        if (out.isNotEmpty && out.last.start == r.start && out.last.end == r.end) continue;
        out.add(r);
      }
    }
    return out;
  }

  Future<List<Rec>> _findOnce(int channel, int start, int end) async {
    await _clipsIdle();
    String enc(int s) => Uri.encodeQueryComponent(fromSec(s)).replaceAll('+', '%20');
    final obj = parseKv(await getText('/cgi-bin/mediaFileFind.cgi?action=factory.create'))['result'];
    if (obj == null || obj.isEmpty) throw DvrError('DVR não criou a busca de gravações');
    final out = <Rec>[];
    try {
      String ok;
      try {
        ok = await getText('/cgi-bin/mediaFileFind.cgi?action=findFile&object=$obj'
            '&condition.Channel=$channel&condition.StartTime=${enc(start)}&condition.EndTime=${enc(end)}');
      } on DvrError catch (e) {
        if (e.status == 400) return out; // canal sem nada gravado
        rethrow;
      }
      if (!ok.contains('OK')) return out;
      for (var guard = 0; guard < 100; guard++) {
        final kv = parseKv(await getText('/cgi-bin/mediaFileFind.cgi?action=findNextFile&object=$obj&count=100'));
        final found = int.tryParse(kv['found'] ?? '') ?? 0;
        for (var i = 0; i < found; i++) {
          final s = kv['items[$i].StartTime'];
          final e = kv['items[$i].EndTime'];
          if (s == null || e == null) continue;
          var motion = false;
          for (var j = 0; j < 8; j++) {
            if (kv['items[$i].Events[$j]'] == 'VideoMotion' || kv['items[$i].Flags[$j]'] == 'Event') motion = true;
          }
          out.add(Rec(toSec(s), toSec(e), motion));
        }
        if (found < 100) break;
      }
    } finally {
      await getText('/cgi-bin/mediaFileFind.cgi?action=close&object=$obj').catchError((_) => '');
      await getText('/cgi-bin/mediaFileFind.cgi?action=destroy&object=$obj').catchError((_) => '');
    }
    out.sort((a, b) => a.start.compareTo(b.start));
    return out;
  }

  /// Foto instantânea do ao vivo (JPEG, chega em ~0,2 s).
  Future<List<int>> snapshotJpeg(int channel) async {
    final res = await rawGet('/cgi-bin/snapshot.cgi?channel=$channel', timeout: const Duration(seconds: 8));
    final b = BytesBuilder(copy: false);
    await for (final c in res) {
      b.add(c);
    }
    if (res.statusCode != 200) throw DvrError('DVR respondeu ${res.statusCode} à foto');
    return b.takeBytes();
  }

  Future<({int total, int used})> storage() async {
    final kv = parseKv(await getText('/cgi-bin/storageDevice.cgi?action=getDeviceAllInfo'));
    var total = 0, used = 0;
    kv.forEach((k, v) {
      if (k.endsWith('.TotalBytes')) total += double.tryParse(v)?.round() ?? 0;
      if (k.endsWith('.UsedBytes')) used += double.tryParse(v)?.round() ?? 0;
    });
    return (total: total, used: used);
  }

  /// Download do intervalo gravado (arquivo .dav). sub: 0 = principal, 1 = versão leve.
  Future<HttpClientResponse> openClip(int channel, int start, int end, {int sub = 0}) async {
    String enc(int s) => Uri.encodeQueryComponent(fromSec(s)).replaceAll('+', '%20');
    _pendingClips++;
    HttpClientResponse res;
    try {
      res = await rawGet('/cgi-bin/loadfile.cgi?action=startLoad&channel=$channel&subtype=${sub == 1 ? 1 : 0}'
          '&startTime=${enc(start)}&endTime=${enc(end)}', timeout: const Duration(seconds: 60));
    } finally {
      _pendingClips--;
    }
    if (res.statusCode != 200) {
      await res.drain<void>().catchError((_) {});
      throw DvrError('DVR recusou o download (HTTP ${res.statusCode})', status: res.statusCode);
    }
    return res;
  }

  String liveUrl(int channel, int subtype) {
    final u = Uri.encodeComponent(user);
    final p = Uri.encodeComponent(pass);
    return 'rtsp://$u:$p@$host:554/cam/realmonitor?channel=$channel&subtype=$subtype';
  }
}
