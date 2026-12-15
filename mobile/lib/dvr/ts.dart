// Quadros do DVR -> MPEG-TS, em tempo real, para o player do celular (o ffmpeg do media_kit
// não lê o .dav do DVR). Só vídeo, sem recodificar: H.265 (tipo 0x24) ou H.264 (0x1B).

import 'dart:typed_data';

const _pidPmt = 0x1000;
const _pidVideo = 0x100;

final _crcTable = List<int>.generate(256, (i) {
  var c = i << 24;
  for (var k = 0; k < 8; k++) {
    c = (c & 0x80000000) != 0 ? ((c << 1) ^ 0x04c11db7) : (c << 1);
  }
  return c & 0xffffffff;
});

int _crc32(List<int> data) {
  var crc = 0xffffffff;
  for (final b in data) {
    crc = ((crc << 8) & 0xffffffff) ^ _crcTable[((crc >> 24) ^ b) & 0xff];
  }
  return crc;
}

class TsMuxer {
  TsMuxer({required this.hevc});

  final bool hevc;
  final _cc = <int, int>{};

  int _next(int pid) {
    final v = _cc[pid] ?? 0;
    _cc[pid] = (v + 1) & 0xf;
    return v;
  }

  Uint8List _section(int pid, List<int> section) {
    final p = Uint8List(188)..fillRange(0, 188, 0xff);
    p[0] = 0x47;
    p[1] = 0x40 | ((pid >> 8) & 0x1f);
    p[2] = pid & 0xff;
    p[3] = 0x10 | _next(pid);
    p[4] = 0; // pointer field
    p.setRange(5, 5 + section.length, section);
    return p;
  }

  List<int> _withCrc(List<int> s) {
    final c = _crc32(s);
    return [...s, (c >> 24) & 0xff, (c >> 16) & 0xff, (c >> 8) & 0xff, c & 0xff];
  }

  Uint8List _pat() => _section(0, _withCrc([
        0x00, 0xb0, 13, 0x00, 0x01, 0xc1, 0x00, 0x00, //
        0x00, 0x01, 0xe0 | (_pidPmt >> 8), _pidPmt & 0xff,
      ]));

  Uint8List _pmt() => _section(_pidPmt, _withCrc([
        0x02, 0xb0, 18, 0x00, 0x01, 0xc1, 0x00, 0x00, //
        0xe0 | (_pidVideo >> 8), _pidVideo & 0xff, 0xf0, 0x00,
        hevc ? 0x24 : 0x1b, 0xe0 | (_pidVideo >> 8), _pidVideo & 0xff, 0xf0, 0x00,
      ]));

  /// Um quadro (Annex B) com horário pts (segundos, >= 0). Devolve os pacotes TS.
  Uint8List frame(Uint8List annexB, double pts, bool key) {
    final out = BytesBuilder(copy: false);
    if (key) {
      out.add(_pat());
      out.add(_pmt());
    }
    final p90 = (pts * 90000).round() & 0x1ffffffff;
    final pes = BytesBuilder(copy: false)
      ..add([0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5])
      ..add([
        0x21 | ((p90 >> 29) & 0x0e),
        (p90 >> 22) & 0xff,
        0x01 | ((p90 >> 14) & 0xfe),
        (p90 >> 7) & 0xff,
        0x01 | ((p90 << 1) & 0xfe),
      ]);
    // Delimitador de quadro: ajuda o leitor a separar os quadros sem esperar o próximo.
    pes.add(hevc ? const [0, 0, 0, 1, 0x46, 0x01, 0x50] : const [0, 0, 0, 1, 0x09, 0xf0]);
    pes.add(annexB);
    final data = pes.takeBytes();
    var i = 0;
    var first = true;
    while (i < data.length) {
      final pkt = Uint8List(188);
      pkt[0] = 0x47;
      pkt[1] = (first ? 0x40 : 0) | ((_pidVideo >> 8) & 0x1f);
      pkt[2] = _pidVideo & 0xff;
      var pos = 4;
      final left = data.length - i;
      // Campo de adaptação: no primeiro pacote leva o relógio (PCR); no último, o enchimento.
      final needPcr = first;
      final afMin = needPcr ? 8 : 0; // 1 (tamanho) + 1 (flags) + 6 (PCR)
      var room = 184 - afMin;
      if (left < room || needPcr) {
        final payload = left < room ? left : room;
        var afLen = 184 - payload - 1; // bytes depois do byte de tamanho
        if (afLen < 0) afLen = 0;
        pkt[3] = 0x30 | _next(_pidVideo);
        pkt[pos++] = afLen;
        if (afLen > 0) {
          var flags = 0;
          if (needPcr) flags |= 0x10;
          if (first && key) flags |= 0x40;
          pkt[pos++] = flags;
          var used = 1;
          if (needPcr) {
            final pcr = ((pts - 0.2 < 0 ? 0 : pts - 0.2) * 90000).round() & 0x1ffffffff;
            pkt[pos++] = (pcr >> 25) & 0xff;
            pkt[pos++] = (pcr >> 17) & 0xff;
            pkt[pos++] = (pcr >> 9) & 0xff;
            pkt[pos++] = (pcr >> 1) & 0xff;
            pkt[pos++] = ((pcr & 1) << 7) | 0x7e;
            pkt[pos++] = 0;
            used += 6;
          }
          for (; used < afLen; used++) {
            pkt[pos++] = 0xff;
          }
        }
        room = 188 - pos;
      } else {
        pkt[3] = 0x10 | _next(_pidVideo);
        room = 184;
      }
      final n = left < room ? left : room;
      pkt.setRange(pos, pos + n, data, i);
      i += n;
      first = false;
      out.add(pkt);
    }
    return out.takeBytes();
  }
}
