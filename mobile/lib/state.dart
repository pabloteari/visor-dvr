// Estado do app: conexão com o DVR, preferências e gravações do dia exibido.

import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'dvr/dahua.dart';
import 'dvr/discovery.dart';
import 'dvr/media_server.dart';
import 'dvr/time.dart';

// Só para testes de desenvolvimento (APK de teste com --dart-define): nunca no app publicado.
const _devHost = kReleaseMode ? '' : String.fromEnvironment('DVR_HOST');
const _devUser = kReleaseMode ? '' : String.fromEnvironment('DVR_USER');
const _devPass = kReleaseMode ? '' : String.fromEnvironment('DVR_PASS');

const _netErr = r'SocketException|Connection refused|No route|Network is unreachable|tempo esgotado|timed out|Connection reset|HandshakeException|Host unreachable';

/// Um movimento (trechos marcados separados por até 1 min contam como um só).
class MotionEvent {
  MotionEvent(this.channel, this.start, this.end);
  final int channel;
  final int start;
  int end;
}

class AppState extends ChangeNotifier {
  final _secure = const FlutterSecureStorage();
  late SharedPreferences _prefs;

  String host = '';
  String user = 'admin';
  String pass = '';
  String? realm;
  String? serial;
  bool liteGrid = true; // ao vivo na grade: versão leve (bem menos rede e bateria)
  int gridCols = 0; // câmeras por linha na grade (0 = automático)
  Map<int, int> rotation = {};
  List<int>? order; // ordem salva das câmeras
  Set<int> hidden = {};

  DahuaClient? _client;
  late final MediaServer media = MediaServer(() => client);
  List<Channel> channels = [];
  double clockOffset = 0;
  String? error;
  bool connecting = false;

  int day = 0;
  Map<int, List<Rec>> recs = {};
  bool recsLoading = false;
  Set<int> hadRec = {};

  bool get configured => host.isNotEmpty && pass.isNotEmpty;

  DahuaClient get client {
    if (_client == null) {
      if (!configured) throw DvrError('Configure o endereço, usuário e senha do DVR.');
      _client = DahuaClient(host: host, user: user, pass: pass);
    }
    return _client!;
  }

  double dvrNow() => DateTime.now().millisecondsSinceEpoch / 1000 + clockOffset;
  String chName(int ch) => channels.firstWhere((c) => c.channel == ch, orElse: () => Channel(ch, 'Canal $ch')).name;
  int rotationOf(int ch) => rotation[ch] ?? 0;

  Future<void> load() async {
    _prefs = await SharedPreferences.getInstance();
    host = _prefs.getString('host') ?? '';
    user = _prefs.getString('user') ?? 'admin';
    realm = _prefs.getString('realm');
    serial = _prefs.getString('serial');
    liteGrid = _prefs.getBool('liteGrid') ?? true;
    gridCols = (_prefs.getInt('gridCols') ?? 0).clamp(0, 3);
    pass = await _secure.read(key: 'pass') ?? '';
    final rot = _prefs.getString('rotation');
    if (rot != null) {
      rotation = (jsonDecode(rot) as Map<String, dynamic>).map((k, v) => MapEntry(int.parse(k), v as int));
    }
    order = _prefs.getStringList('order')?.map(int.parse).toList();
    hidden = (_prefs.getStringList('hidden') ?? []).map(int.parse).toSet();
    hadRec = (_prefs.getStringList('hadRec') ?? []).map(int.parse).toSet();
    if (host.isEmpty && _devHost.isNotEmpty) {
      host = _devHost;
      user = _devUser;
      pass = _devPass;
    }
    await media.start();
  }

  Future<void> saveConnection(String h, String u, String p) async {
    final changed = h != host;
    host = h;
    user = u;
    if (p.isNotEmpty) pass = p;
    if (changed) {
      realm = null;
      serial = null;
    }
    await _prefs.setString('host', host);
    await _prefs.setString('user', user);
    await _secure.write(key: 'pass', value: pass);
    _client?.close();
    _client = null;
    notifyListeners();
  }

  Future<void> setLiteGrid(bool v) async {
    liteGrid = v;
    await _prefs.setBool('liteGrid', v);
    notifyListeners();
  }

  Future<void> setGridCols(int v) async {
    gridCols = v;
    await _prefs.setInt('gridCols', v);
    notifyListeners();
  }

  Future<void> setRotation(int ch, int deg) async {
    if (deg == 0) {
      rotation.remove(ch);
    } else {
      rotation[ch] = deg;
    }
    await _prefs.setString('rotation', jsonEncode(rotation.map((k, v) => MapEntry('$k', v))));
    notifyListeners();
  }

  Future<void> setLayout(List<int> ord, Set<int> hid) async {
    order = ord;
    hidden = hid;
    await _prefs.setStringList('order', ord.map((e) => '$e').toList());
    await _prefs.setStringList('hidden', hid.map((e) => '$e').toList());
    notifyListeners();
  }

  Future<void> resetLayout() async {
    order = null;
    hidden = {};
    await _prefs.remove('order');
    await _prefs.remove('hidden');
    notifyListeners();
  }

  /// Câmeras na grade, na ordem. Sem preferência salva: as que gravam.
  List<int> get shown {
    final all = channels.map((c) => c.channel).toList();
    final withRec = all.where(hasRecordings).toList();
    if (order == null) return withRec.isNotEmpty ? withRec : all.take(4).toList();
    final ord = [...order!.where(all.contains), ...all.where((c) => !order!.contains(c))];
    final s = ord.where((c) => !hidden.contains(c) && (order!.contains(c) || withRec.contains(c))).toList();
    return s.isNotEmpty ? s : (withRec.isNotEmpty ? withRec : all.take(4).toList());
  }

  int recSeconds(int ch) => (recs[ch] ?? []).fold(0, (t, r) => t + (r.end - r.start));
  bool hasRecordings(int ch) => hadRec.contains(ch) || recSeconds(ch) >= 60;

  /// Conecta (ou reconecta). Se o DVR não responde no endereço salvo, procura na rede.
  Future<bool> connect() async {
    connecting = true;
    error = null;
    notifyListeners();
    try {
      await _connectOnce();
      return true;
    } catch (e) {
      if (configured && RegExp(_netErr).hasMatch('$e') && await relocate()) {
        try {
          await _connectOnce();
          return true;
        } catch (e2) {
          error = '$e2';
        }
      } else {
        error = '$e';
      }
      return false;
    } finally {
      connecting = false;
      notifyListeners();
    }
  }

  Future<void> _connectOnce() async {
    final info = await client.deviceInfo();
    channels = info.channels;
    clockOffset = info.now - DateTime.now().millisecondsSinceEpoch / 1000;
    unawaited(_rememberDvr());
  }

  Future<void> _rememberDvr() async {
    try {
      final r = await probeRealm(host, timeout: const Duration(seconds: 3));
      final s = (await client.systemInfo())['serialNumber'];
      if (r == null || s == null) return;
      realm = r;
      serial = s;
      await _prefs.setString('realm', r);
      await _prefs.setString('serial', s);
    } catch (_) {/* fica para a próxima */}
  }

  /// Procura o DVR na rede de casa (IP mudou). true se achou num endereço novo.
  Future<bool> relocate() async {
    if (!configured) return false;
    final f = await findDvr(realm: realm, serial: serial, lastHost: host, user: user, pass: pass);
    if (f == null) return false;
    final changed = f.host != host;
    host = f.host;
    realm = f.realm;
    serial = f.serial;
    await _prefs.setString('host', host);
    await _prefs.setString('realm', f.realm);
    await _prefs.setString('serial', f.serial);
    if (changed) {
      _client?.close();
      _client = null;
    }
    return changed;
  }

  /// Gravações do dia (todas as câmeras), 3 câmeras por vez.
  Future<Map<int, List<Rec>>> recordings(List<int> chans, int start, int end) async {
    final out = <int, List<Rec>>{};
    var next = 0;
    await Future.wait(List.generate(3, (_) async {
      while (next < chans.length) {
        final ch = chans[next++];
        try {
          out[ch] = await client.findRecordings(ch, start, end);
        } catch (_) {
          out[ch] = [];
        }
      }
    }));
    return out;
  }

  Future<void> loadDay(int d) async {
    day = d;
    recsLoading = true;
    recs = {};
    notifyListeners();
    final chans = channels.map((c) => c.channel).toList();
    final today = await recordings(chans, d, d + 86399);
    if (day != d) return;
    recs = today;
    // Câmera que gravou ontem mas não hoje continua contando como "grava".
    final has = chans.where((c) => recSeconds(c) >= 60).toSet();
    final missing = chans.where((c) => !has.contains(c)).toList();
    if (missing.isNotEmpty && d == dayOf(dvrNow())) {
      final y = await recordings(missing, d - 86400, d - 1);
      for (final c in missing) {
        if ((y[c] ?? []).fold<int>(0, (t, r) => t + (r.end - r.start)) >= 60) has.add(c);
      }
    }
    if (d == dayOf(dvrNow())) {
      hadRec = has;
      await _prefs.setStringList('hadRec', has.map((e) => '$e').toList());
    }
    recsLoading = false;
    notifyListeners();
  }

  /// Só os últimos minutos de hoje (novos trechos e movimentos).
  Future<void> refreshToday() async {
    if (recsLoading || day != dayOf(dvrNow())) return;
    final chans = channels.map((c) => c.channel).toList();
    var from = day;
    for (final l in recs.values) {
      for (final r in l) {
        from = max(from, r.end);
      }
    }
    from = max(day, min(from, dvrNow().floor()) - 600);
    final d = day;
    final fresh = await recordings(chans, from, min(d + 86399, dvrNow().floor() + 60));
    if (d != day) return;
    for (final c in chans) {
      final keep = (recs[c] ?? []).where((r) => r.end < from);
      final add = (fresh[c] ?? []).where((r) => r.end >= from);
      recs[c] = [...keep, ...add]..sort((a, b) => a.start.compareTo(b.start));
    }
    notifyListeners();
  }

  bool covered(int ch, num t) {
    final l = recs[ch];
    if (l == null || l.isEmpty) return recsLoading;
    return l.any((r) => t >= r.start - 2 && t < r.end + 2);
  }

  /// Movimentos do dia exibido, mais recentes por último.
  List<MotionEvent> motions({int? only, List<int>? chans}) {
    final out = <MotionEvent>[];
    for (final ch in chans ?? shown) {
      if (only != null && ch != only) continue;
      MotionEvent? last;
      for (final s in recs[ch] ?? <Rec>[]) {
        if (!s.motion) continue;
        if (last != null && s.start - last.end <= 60) {
          last.end = max(last.end, s.end);
          continue;
        }
        last = MotionEvent(ch, max(s.start, day), min(s.end, day + 86400));
        out.add(last);
      }
    }
    out.sort((a, b) => a.start.compareTo(b.start));
    return out;
  }
}
