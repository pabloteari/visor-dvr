// Horários do DVR: "segundos ingênuos", ou seja, o horário local do aparelho tratado como UTC.
// Assim não há fuso nem horário de verão no meio das contas (igual ao app do computador).

String _p2(int n) => n.toString().padLeft(2, '0');

DateTime _utc(int t) => DateTime.fromMillisecondsSinceEpoch(t * 1000, isUtc: true);

/// "2026-12-14 08:30:00" -> segundos.
int toSec(String s) {
  final m = RegExp(r'^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})').firstMatch(s.trim());
  if (m == null) throw FormatException('data inválida: $s');
  final v = [for (var i = 1; i <= 6; i++) int.parse(m.group(i)!)];
  return DateTime.utc(v[0], v[1], v[2], v[3], v[4], v[5]).millisecondsSinceEpoch ~/ 1000;
}

/// Segundos -> "2026-12-14 08:30:00" (formato da API do DVR).
String fromSec(int t) {
  final d = _utc(t);
  return '${d.year}-${_p2(d.month)}-${_p2(d.day)} ${_p2(d.hour)}:${_p2(d.minute)}:${_p2(d.second)}';
}

/// "14/12/2026 08:30:00"
String fmtBr(num t) {
  final d = _utc(t.floor());
  return '${_p2(d.day)}/${_p2(d.month)}/${d.year} ${_p2(d.hour)}:${_p2(d.minute)}:${_p2(d.second)}';
}

String fmtDay(num t) => fmtBr(t).substring(0, 10);
String fmtHms(num t) => fmtBr(t).substring(11);
String fmtHm(num t) => fmtBr(t).substring(11, 16);

int dayOf(num t) => (t ~/ 86400) * 86400;

/// Duração curta: "1h05m03s", "4m10s", "12s".
String dur(num secs) {
  final s = secs.round();
  final h = s ~/ 3600, m = (s % 3600) ~/ 60, r = s % 60;
  if (h > 0) return '${h}h${_p2(m)}m${_p2(r)}s';
  if (m > 0) return '${m}m${_p2(r)}s';
  return '${r}s';
}

/// Aceita "dd/mm/aaaa hh:mm[:ss]", "dd/mm/aaaa" ou "hh:mm[:ss]" (no dia informado).
int? parseBr(String str, {int? day}) {
  final s = str.trim();
  var m = RegExp(r'^(\d{1,2})/(\d{1,2})/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$').firstMatch(s);
  if (m != null) {
    final d = int.parse(m.group(1)!), mo = int.parse(m.group(2)!), y = int.parse(m.group(3)!);
    final h = int.parse(m.group(4) ?? '0'), mi = int.parse(m.group(5) ?? '0'), se = int.parse(m.group(6) ?? '0');
    if (h > 23 || mi > 59 || se > 59) return null;
    final dt = DateTime.utc(y, mo, d, h, mi, se);
    if (dt.day != d || dt.month != mo) return null;
    return dt.millisecondsSinceEpoch ~/ 1000;
  }
  m = RegExp(r'^(\d{1,2}):(\d{2})(?::(\d{2}))?$').firstMatch(s);
  if (m != null && day != null) {
    final h = int.parse(m.group(1)!), mi = int.parse(m.group(2)!), se = int.parse(m.group(3) ?? '0');
    if (h > 23 || mi > 59 || se > 59) return null;
    return day + h * 3600 + mi * 60 + se;
  }
  return null;
}
