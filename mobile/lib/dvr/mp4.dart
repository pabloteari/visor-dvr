// Gravação do DVR (.dav) -> MP4, sem recodificar e sem ffmpeg (o celular não tem).
// Escreve um MP4 simples: ftyp, mdat com os quadros e moov no fim. H.265 sai como "hvc1"
// (formato que o iPhone e a galeria do Android tocam) e H.264 como "avc1".
// O DVR grava 960x1080 para ser exibido em 16:9: o MP4 leva a proporção de pixel 2:1.

import 'dart:io';
import 'dart:typed_data';

import 'dhav.dart';

class _Bits {
  _Bits(this.b);
  final Uint8List b;
  int pos = 0;
  int bit() {
    final v = (b[pos >> 3] >> (7 - (pos & 7))) & 1;
    pos++;
    return v;
  }

  int bits(int n) {
    var v = 0;
    for (var i = 0; i < n; i++) {
      v = (v << 1) | bit();
    }
    return v;
  }

  int ue() {
    var zeros = 0;
    while (bit() == 0 && zeros < 32) {
      zeros++;
    }
    return (1 << zeros) - 1 + bits(zeros);
  }

  void skip(int n) => pos += n;
}

/// Tira os bytes de prevenção (00 00 03) da unidade NAL.
Uint8List _rbsp(Uint8List nal) {
  final out = BytesBuilder(copy: false);
  var zeros = 0;
  for (final v in nal) {
    if (zeros >= 2 && v == 3) { zeros = 0; continue; }
    out.addByte(v);
    zeros = v == 0 ? zeros + 1 : 0;
  }
  return out.takeBytes();
}

class _HevcInfo {
  late int profileSpace, tier, profile, level, chroma, depthLuma, depthChroma, subLayers, nesting, width, height;
  late Uint8List compat, constraint;
}

_HevcInfo _parseHevcSps(Uint8List sps) {
  final r = _Bits(_rbsp(sps));
  final o = _HevcInfo();
  r.skip(16); // cabeçalho NAL
  r.skip(4); // sps_video_parameter_set_id
  final maxSub = r.bits(3);
  o.subLayers = maxSub + 1;
  o.nesting = r.bit();
  o.profileSpace = r.bits(2);
  o.tier = r.bit();
  o.profile = r.bits(5);
  o.compat = Uint8List.fromList([for (var i = 0; i < 4; i++) r.bits(8)]);
  o.constraint = Uint8List.fromList([for (var i = 0; i < 6; i++) r.bits(8)]);
  o.level = r.bits(8);
  final profPresent = <int>[], levelPresent = <int>[];
  for (var i = 0; i < maxSub; i++) {
    profPresent.add(r.bit());
    levelPresent.add(r.bit());
  }
  if (maxSub > 0) {
    for (var i = maxSub; i < 8; i++) {
      r.skip(2);
    }
  }
  for (var i = 0; i < maxSub; i++) {
    if (profPresent[i] == 1) r.skip(88);
    if (levelPresent[i] == 1) r.skip(8);
  }
  r.ue(); // sps_seq_parameter_set_id
  o.chroma = r.ue();
  if (o.chroma == 3) r.skip(1);
  var w = r.ue(), h = r.ue();
  if (r.bit() == 1) {
    // janela de corte (em unidades de croma)
    final sub = o.chroma == 1 ? 2 : 1;
    final subH = o.chroma == 1 || o.chroma == 2 ? 2 : 1;
    final l = r.ue(), rr = r.ue(), t = r.ue(), bb = r.ue();
    w -= (l + rr) * subH;
    h -= (t + bb) * sub;
  }
  o.width = w;
  o.height = h;
  o.depthLuma = r.ue() + 8;
  o.depthChroma = r.ue() + 8;
  return o;
}

(int, int) _parseAvcSize(Uint8List sps) {
  final r = _Bits(_rbsp(sps));
  r.skip(8);
  final profile = r.bits(8);
  r.skip(16);
  r.ue();
  var chroma = 1;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].contains(profile)) {
    chroma = r.ue();
    if (chroma == 3) r.skip(1);
    r.ue();
    r.ue();
    r.skip(1);
    if (r.bit() == 1) {
      for (var i = 0; i < (chroma != 3 ? 8 : 12); i++) {
        if (r.bit() == 1) {
          var last = 8, next = 8;
          for (var j = 0; j < (i < 6 ? 16 : 64); j++) {
            if (next != 0) {
              final d = r.ue();
              final delta = (d & 1) == 1 ? (d + 1) >> 1 : -(d >> 1);
              next = (last + delta + 256) % 256;
            }
            last = next == 0 ? last : next;
          }
        }
      }
    }
  }
  r.ue();
  final poc = r.ue();
  if (poc == 0) {
    r.ue();
  } else if (poc == 1) {
    r.skip(1);
    r.ue();
    r.ue();
    final n = r.ue();
    for (var i = 0; i < n; i++) {
      r.ue();
    }
  }
  r.ue();
  r.skip(1);
  final wm = r.ue() + 1, hm = r.ue() + 1;
  final frameMbsOnly = r.bit();
  if (frameMbsOnly == 0) r.skip(1);
  r.skip(1);
  var w = wm * 16, h = hm * 16 * (2 - frameMbsOnly);
  if (r.bit() == 1) {
    final l = r.ue(), rr = r.ue(), t = r.ue(), b = r.ue();
    w -= (l + rr) * 2;
    h -= (t + b) * 2 * (2 - frameMbsOnly);
  }
  return (w, h);
}

class _Box {
  final _b = BytesBuilder();
  void u8(int v) => _b.addByte(v & 0xff);
  void u16(int v) { u8(v >> 8); u8(v); }
  void u32(int v) { u8(v >> 24); u8(v >> 16); u8(v >> 8); u8(v); }
  void u64(int v) { u32((v >> 32) & 0xffffffff); u32(v & 0xffffffff); }
  void bytes(List<int> v) => _b.add(v);
  void str(String s) => _b.add(s.codeUnits);
  void zeros(int n) => _b.add(Uint8List(n));
  Uint8List get data => _b.toBytes();
}

Uint8List box(String type, List<int> body) {
  final b = _Box()..u32(body.length + 8)..str(type)..bytes(body);
  return b.data;
}

Uint8List fullBox(String type, int version, int flags, List<int> body) =>
    box(type, [version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff, ...body]);

/// Matriz de exibição para o giro (graus no sentido horário), como o ffmpeg escreve.
List<int> _matrix(int rot, int w, int h) {
  const one = 0x10000, w1 = 0x40000000;
  int neg(int v) => (-v) & 0xffffffff;
  switch (rot) {
    case 90:
      return [0, one, 0, neg(one), 0, 0, h << 16, 0, w1];
    case 180:
      return [neg(one), 0, 0, 0, neg(one), 0, w << 16, h << 16, w1];
    case 270:
      return [0, neg(one), 0, one, 0, 0, 0, w << 16, w1];
    default:
      return [one, 0, 0, 0, one, 0, 0, 0, w1];
  }
}

class Mp4Writer {
  Mp4Writer(this.path, {this.rotation = 0, this.pixelAspect = (2, 1)});

  final String path;
  final int rotation;
  final (int, int) pixelAspect;
  late final RandomAccessFile _f;
  bool? _hevc;
  Uint8List? _vps, _sps, _pps;
  final _sizes = <int>[];
  final _times = <double>[];
  final _sync = <int>[];
  int _mdatStart = 0;
  int _written = 0;
  bool _started = false;

  int get samples => _sizes.length;
  double get duration => _times.length < 2 ? 0 : _times.last - _times.first + _avgDelta();

  Future<void> open() async {
    _f = await File(path).open(mode: FileMode.write);
    final ftyp = box('ftyp', [...'isom'.codeUnits, 0, 0, 2, 0, ...'isomiso2mp41'.codeUnits]);
    await _f.writeFrom(ftyp);
    _mdatStart = ftyp.length;
    // mdat com tamanho de 64 bits (preenchido no fim)
    await _f.writeFrom([0, 0, 0, 1, ...'mdat'.codeUnits, 0, 0, 0, 0, 0, 0, 0, 0]);
  }

  /// Um quadro (Annex B) no instante t (segundos). Antes do primeiro quadro-chave, nada entra.
  Future<void> add(Uint8List annexB, double t, bool key) async {
    if (!_started && !key) return;
    _hevc ??= isHevc(annexB);
    final out = BytesBuilder(copy: false);
    for (final n in splitNals(annexB)) {
      if (n.isEmpty) continue;
      if (_hevc == true) {
        final type = (n[0] >> 1) & 0x3f;
        if (type == 32) { _vps ??= Uint8List.fromList(n); continue; }
        if (type == 33) { _sps ??= Uint8List.fromList(n); continue; }
        if (type == 34) { _pps ??= Uint8List.fromList(n); continue; }
        if (type == 35) continue; // delimitador
      } else {
        final type = n[0] & 0x1f;
        if (type == 7) { _sps ??= Uint8List.fromList(n); continue; }
        if (type == 8) { _pps ??= Uint8List.fromList(n); continue; }
        if (type == 9) continue;
      }
      out.add([(n.length >> 24) & 0xff, (n.length >> 16) & 0xff, (n.length >> 8) & 0xff, n.length & 0xff]);
      out.add(n);
    }
    if (!_started) {
      if (_sps == null || _pps == null || (_hevc == true && _vps == null)) return; // espera os parâmetros
      _started = true;
    }
    final data = out.takeBytes();
    if (data.isEmpty) return;
    if (_times.isNotEmpty && t <= _times.last) t = _times.last + 0.001;
    await _f.writeFrom(data);
    _written += data.length;
    _sizes.add(data.length);
    _times.add(t);
    if (key) _sync.add(_sizes.length);
  }

  double _avgDelta() {
    if (_times.length < 2) return 1 / 15;
    return (_times.last - _times.first) / (_times.length - 1);
  }

  /// Fecha o arquivo. Devolve false se nenhum quadro foi gravado (o arquivo é apagado).
  Future<bool> finish() async {
    if (_sizes.isEmpty) {
      await _f.close();
      await File(path).delete().catchError((_) => File(path));
      return false;
    }
    const ts = 90000;
    final deltas = <int>[];
    for (var i = 0; i < _times.length; i++) {
      final d = i + 1 < _times.length ? _times[i + 1] - _times[i] : _avgDelta();
      deltas.add((d * ts).round().clamp(1, ts * 10));
    }
    final total = deltas.fold<int>(0, (a, b) => a + b);
    final ms = (total * 1000) ~/ ts;

    int cw, ch;
    Uint8List entry;
    if (_hevc == true) {
      final s = _parseHevcSps(_sps!);
      cw = s.width;
      ch = s.height;
      final c = _Box()
        ..u8(1)
        ..u8((s.profileSpace << 6) | (s.tier << 5) | s.profile)
        ..bytes(s.compat)
        ..bytes(s.constraint)
        ..u8(s.level)
        ..u16(0xf000)
        ..u8(0xfc)
        ..u8(0xfc | s.chroma)
        ..u8(0xf8 | (s.depthLuma - 8))
        ..u8(0xf8 | (s.depthChroma - 8))
        ..u16(0)
        ..u8((s.subLayers << 3) | (s.nesting << 2) | 3)
        ..u8(3);
      for (final (type, nal) in [(32, _vps!), (33, _sps!), (34, _pps!)]) {
        c
          ..u8(0x80 | type)
          ..u16(1)
          ..u16(nal.length)
          ..bytes(nal);
      }
      entry = _sampleEntry('hvc1', cw, ch, box('hvcC', c.data));
    } else {
      (cw, ch) = _parseAvcSize(_sps!);
      final c = _Box()
        ..u8(1)
        ..u8(_sps![1])
        ..u8(_sps![2])
        ..u8(_sps![3])
        ..u8(0xff)
        ..u8(0xe1)
        ..u16(_sps!.length)
        ..bytes(_sps!)
        ..u8(1)
        ..u16(_pps!.length)
        ..bytes(_pps!);
      entry = _sampleEntry('avc1', cw, ch, box('avcC', c.data));
    }
    // tamanho de exibição (com a proporção de pixel)
    final dw = (cw * pixelAspect.$1) ~/ pixelAspect.$2, dh = ch;

    final stts = _Box();
    final runs = <(int, int)>[];
    for (final d in deltas) {
      if (runs.isNotEmpty && runs.last.$2 == d) {
        runs[runs.length - 1] = (runs.last.$1 + 1, d);
      } else {
        runs.add((1, d));
      }
    }
    stts.u32(runs.length);
    for (final (n, d) in runs) {
      stts
        ..u32(n)
        ..u32(d);
    }
    final stss = _Box()..u32(_sync.length);
    for (final s in _sync) {
      stss.u32(s);
    }
    final stsz = _Box()
      ..u32(0)
      ..u32(_sizes.length);
    for (final s in _sizes) {
      stsz.u32(s);
    }
    final firstSample = _mdatStart + 16;
    final useCo64 = firstSample > 0xffffffff;
    final stbl = box('stbl', [
      ...fullBox('stsd', 0, 0, [0, 0, 0, 1, ...entry]),
      ...fullBox('stts', 0, 0, stts.data),
      ...fullBox('stss', 0, 0, stss.data),
      ...fullBox('stsc', 0, 0, (_Box()..u32(1)..u32(1)..u32(_sizes.length)..u32(1)).data),
      ...fullBox('stsz', 0, 0, stsz.data),
      ...(useCo64
          ? fullBox('co64', 0, 0, (_Box()..u32(1)..u64(firstSample)).data)
          : fullBox('stco', 0, 0, (_Box()..u32(1)..u32(firstSample)).data)),
    ]);
    final minf = box('minf', [
      ...fullBox('vmhd', 0, 1, Uint8List(8)),
      ...box('dinf', fullBox('dref', 0, 0, [0, 0, 0, 1, ...fullBox('url ', 0, 1, [])])),
      ...stbl,
    ]);
    final mdia = box('mdia', [
      ...fullBox('mdhd', 0, 0, (_Box()..u32(0)..u32(0)..u32(ts)..u32(total)..u16(0x55c4)..u16(0)).data),
      ...fullBox('hdlr', 0, 0, (_Box()..u32(0)..str('vide')..zeros(12)..str('VideoHandler')..u8(0)).data),
      ...minf,
    ]);
    final mx = _matrix(rotation, dw, dh);
    final tkhd = _Box()
      ..u32(0)
      ..u32(0)
      ..u32(1)
      ..u32(0)
      ..u32(ms)
      ..zeros(8)
      ..u16(0)
      ..u16(0)
      ..u16(0)
      ..u16(0);
    for (final v in mx) {
      tkhd.u32(v);
    }
    tkhd
      ..u32(dw << 16)
      ..u32(dh << 16);
    final mvhd = _Box()
      ..u32(0)
      ..u32(0)
      ..u32(1000)
      ..u32(ms)
      ..u32(0x00010000)
      ..u16(0x0100)
      ..zeros(10);
    for (final v in _matrix(0, 0, 0)) {
      mvhd.u32(v);
    }
    mvhd
      ..zeros(24)
      ..u32(2);
    final moov = box('moov', [
      ...fullBox('mvhd', 0, 0, mvhd.data),
      ...box('trak', [...fullBox('tkhd', 0, 3, tkhd.data), ...mdia]),
    ]);
    await _f.writeFrom(moov);
    // tamanho do mdat
    final mdatSize = 16 + _written;
    await _f.setPosition(_mdatStart + 8);
    await _f.writeFrom((_Box()..u64(mdatSize)).data);
    await _f.close();
    return true;
  }

  Uint8List _sampleEntry(String type, int w, int h, Uint8List config) {
    final e = _Box()
      ..zeros(6)
      ..u16(1)
      ..zeros(16)
      ..u16(w)
      ..u16(h)
      ..u32(0x00480000)
      ..u32(0x00480000)
      ..u32(0)
      ..u16(1)
      ..zeros(32)
      ..u16(0x0018)
      ..u16(0xffff)
      ..bytes(config);
    if (pixelAspect != (1, 1)) e.bytes(box('pasp', (_Box()..u32(pixelAspect.$1)..u32(pixelAspect.$2)).data));
    return box(type, e.data);
  }
}

/// Remuxa um fluxo .dav para MP4, até o instante "to" (segundos ingênuos). O começo é o do
/// download: o DVR já entrega a partir do quadro-chave anterior ao início pedido.
/// Devolve (quadros, duração) ou null se não veio vídeo.
Future<(int, double)?> davToMp4(Stream<List<int>> dav, String out,
    {int rotation = 0, double? to, void Function(int bytes)? onBytes}) async {
  final w = Mp4Writer(out, rotation: rotation);
  await w.open();
  final clock = DhavClock();
  final reader = DhavReader();
  var got = 0;
  var stop = false;
  await for (final chunk in dav) {
    got += chunk.length;
    onBytes?.call(got);
    for (final p in reader.add(chunk)) {
      if (!p.isVideo) continue;
      final t = clock.time(p);
      if (to != null && t > to + 0.001) { stop = true; break; }
      await w.add(p.payload, t, p.isKey);
    }
    if (stop) break;
  }
  final n = w.samples;
  final d = w.duration;
  return await w.finish() ? (n, d) : null;
}
