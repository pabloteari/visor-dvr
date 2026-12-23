// Acha o DVR na rede de casa quando o IP muda (mesma ideia do app do computador).
// Cada DVR Dahua/Intelbras responde, sem senha, com um "realm" fixo ("Login to <código>").
// Procura esse realm nas redes /24 do celular e confirma pelo número de série, já com a senha.

import 'dart:async';
import 'dart:io';

import 'dahua.dart';

final _skip = RegExp(r'^(lo|dummy|rmnet|ccmni|pdp|tun|tap|wg|ppp|ipsec|utun|tailscale|docker|veth|br-|v4-)', caseSensitive: false);
bool _isPrivate(String ip) => RegExp(r'^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)').hasMatch(ip);

/// Realm do 401 (ou null se não for um DVR).
Future<String?> probeRealm(String host, {Duration timeout = const Duration(milliseconds: 900)}) async {
  final http = HttpClient()..connectionTimeout = timeout;
  try {
    final req = await http.getUrl(Uri.parse('http://$host/cgi-bin/magicBox.cgi?action=getSystemInfo')).timeout(timeout);
    final res = await req.close().timeout(timeout);
    final www = res.headers.value(HttpHeaders.wwwAuthenticateHeader) ?? '';
    await res.drain<void>().catchError((_) {});
    final m = RegExp(r'^Digest .*realm="([^"]*)"', caseSensitive: false).firstMatch(www);
    return res.statusCode == 401 && m != null ? m.group(1) : null;
  } catch (_) {
    return null;
  } finally {
    http.close(force: true);
  }
}

Future<List<String>> _candidates(String? lastHost) async {
  final nets = <String>{};
  final mine = <String>{};
  for (final itf in await NetworkInterface.list(type: InternetAddressType.IPv4)) {
    for (final a in itf.addresses) {
      mine.add(a.address);
      if (!_skip.hasMatch(itf.name) && !a.isLoopback && _isPrivate(a.address)) {
        nets.add(a.address.split('.').take(3).join('.'));
      }
    }
  }
  final out = <String>[
    for (final n in nets)
      for (var i = 1; i < 255; i++)
        if (!mine.contains('$n.$i')) '$n.$i',
  ];
  final last = int.tryParse((lastHost ?? '').split('.').last);
  if (last != null) {
    out.sort((a, b) => (int.parse(a.split('.').last) - last).abs().compareTo((int.parse(b.split('.').last) - last).abs()));
  }
  return out;
}

class FoundDvr {
  FoundDvr(this.host, this.realm, this.serial);
  final String host;
  final String realm;
  final String serial;
}

/// Aparelhos da rede que pedem login Digest: (endereço, realm). Não precisa de senha.
Future<List<(String, String)>> _scan(String? lastHost) async {
  final hosts = await _candidates(lastHost);
  final found = <(String, String)>[];
  var i = 0;
  await Future.wait(List.generate(48, (_) async {
    while (i < hosts.length) {
      final h = hosts[i++];
      final r = await probeRealm(h);
      if (r != null) found.add((h, r));
    }
  }));
  return found;
}

bool _isDvr((String, String) f) => f.$2.startsWith('Login to ');

/// Endereços dos DVRs da rede, sem precisar de usuário e senha (primeira vez).
Future<List<String>> scanDvrs() async => [for (final f in await _scan(null)) if (_isDvr(f)) f.$1];

/// Procura o DVR. realm/serial: identificação guardada da última conexão (podem faltar).
Future<FoundDvr?> findDvr({String? realm, String? serial, String? lastHost, required String user, required String pass}) async {
  final found = await _scan(lastHost);
  final same = found.where((f) => realm != null && f.$2 == realm).toList();
  final others = found.where((f) => !same.contains(f) && _isDvr(f)).toList();
  for (final (h, r) in [...same, ...others]) {
    final c = DahuaClient(host: h, user: user, pass: pass);
    try {
      final s = (await c.systemInfo())['serialNumber'];
      if (s == null || (serial != null && s != serial)) continue;
      return FoundDvr(h, r, s);
    } catch (_) {
      continue; // senha não bate: é outro aparelho
    } finally {
      c.close();
    }
  }
  return null;
}
