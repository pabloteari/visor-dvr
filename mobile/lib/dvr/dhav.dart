// Leitura do formato de gravação do DVR (.dav, "DHAV"), sem ffmpeg.
//
// Cada pacote: "DHAV" + tipo (0xFD quadro-chave, 0xFC quadro P, 0xF0 áudio, 0xF1 auxiliar) +
// número do quadro (u32) + tamanho total (u32) + data/hora (u32, campos em bits) + contador de
// milissegundos (u16, dá a volta em 65536) + extensões + conteúdo + "dhav" + tamanho.
// O conteúdo do vídeo é H.265 (ou H.264) no formato Annex B (00 00 00 01 + unidade NAL).
// Medido no MHDX 1208-C: dois downloads que se sobrepõem trazem os mesmos quadros, com o mesmo
// número e os mesmos bytes, o que permite emendar pedaços sem repetir quadros.

import 'dart:async';
import 'dart:typed_data';

class DhavPacket {
  DhavPacket(this.type, this.frame, this.dateSec, this.ms, this.payload, this.ext);

  final int type;
  final int frame;
  final int dateSec; // segundos ingênuos (horário do DVR tratado como UTC)
  final int ms; // contador de milissegundos (0..65535)
  final Uint8List payload;
  final Uint8List ext;

  bool get isVideo => type == 0xFD || type == 0xFC || type == 0xFB;
  bool get isKey => type == 0xFD;

  /// Largura e altura gravadas na extensão 0x80 (só nos quadros-chave).
  (int, int)? get size {
    for (var i = 0; i + 4 <= ext.length;) {
      final tag = ext[i];
      if (tag == 0x80) return (ext[i + 2] * 8, ext[i + 3] * 8);
      final l = _extLen(tag);
      if (l == 0) return null;
      i += l;
    }
    return null;
  }

  /// Quadros por segundo (extensão 0x81).
  int? get fps {
    for (var i = 0; i + 4 <= ext.length;) {
      final tag = ext[i];
      if (tag == 0x81) return ext[i + 3];
      final l = _extLen(tag);
      if (l == 0) return null;
      i += l;
    }
    return null;
  }

  static int _extLen(int tag) {
    switch (tag) {
      case 0x80:
      case 0x81:
      case 0x83:
      case 0x8a:
      case 0x8b:
      case 0x8c:
      case 0x93:
      case 0x94:
      case 0x95:
      case 0x96:
      case 0x98:
      case 0x9a:
      case 0x9b:
      case 0x9c:
      case 0x9d:
      case 0x9e:
      case 0xa0:
        return 4;
      case 0x82:
      case 0x88:
      case 0x91:
      case 0x92:
      case 0xb2:
        return 8;
      default:
        return 0;
    }
  }
}

int _u32(Uint8List b, int i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);

int _dateToSec(int v) {
  final sec = v & 0x3f, min = (v >> 6) & 0x3f, hour = (v >> 12) & 0x1f;
  final day = (v >> 17) & 0x1f, mon = (v >> 22) & 0xf, year = 2000 + ((v >> 26) & 0x3f);
  if (mon == 0 || day == 0) return 0;
  return DateTime.utc(year, mon, day, hour, min, sec).millisecondsSinceEpoch ~/ 1000;
}

/// Separa um fluxo de bytes .dav em pacotes. Bytes fora de um pacote válido são pulados.
class DhavReader {
  final _buf = BytesBuilder(copy: false);
  Uint8List _pending = Uint8List(0);

  List<DhavPacket> add(List<int> chunk) {
    if (_pending.isNotEmpty) _buf.add(_pending);
    _buf.add(chunk is Uint8List ? chunk : Uint8List.fromList(chunk));
    final b = _buf.takeBytes();
    final out = <DhavPacket>[];
    var i = 0;
    while (true) {
      // procura "DHAV"
      while (i + 4 <= b.length && !(b[i] == 0x44 && b[i + 1] == 0x48 && b[i + 2] == 0x41 && b[i + 3] == 0x56)) {
        i++;
      }
      if (i + 24 > b.length) break;
      final len = _u32(b, i + 12);
      if (len < 32 || len > 16 * 1024 * 1024) { i++; continue; }
      if (i + len > b.length) break;
      final t = i + len - 8;
      if (!(b[t] == 0x64 && b[t + 1] == 0x68 && b[t + 2] == 0x61 && b[t + 3] == 0x76)) { i++; continue; }
      final extLen = b[i + 22];
      final start = i + 24 + extLen;
      if (start > t) { i++; continue; }
      out.add(DhavPacket(
        b[i + 4],
        _u32(b, i + 8),
        _dateToSec(_u32(b, i + 16)),
        b[i + 20] | (b[i + 21] << 8),
        Uint8List.sublistView(b, start, t),
        Uint8List.sublistView(b, i + 24, start),
      ));
      i += len;
    }
    _pending = Uint8List.sublistView(b, i < b.length ? i : b.length);
    return out;
  }
}

/// Fluxo de bytes -> fluxo de pacotes.
Stream<DhavPacket> dhavPackets(Stream<List<int>> bytes) async* {
  final r = DhavReader();
  await for (final chunk in bytes) {
    for (final p in r.add(chunk)) {
      yield p;
    }
  }
}

/// Relógio dos quadros: usa o contador de milissegundos (preciso) e corrige pela data/hora
/// quando os dois discordam (buraco na gravação, arquivo novo).
class DhavClock {
  int? _lastMs;
  double? _t;

  /// Horário do pacote, em segundos ingênuos com fração.
  double time(DhavPacket p) {
    if (_t == null || _lastMs == null) {
      _t = p.dateSec.toDouble();
    } else {
      final d = ((p.ms - _lastMs!) & 0xffff) / 1000.0;
      final next = _t! + d;
      _t = (p.dateSec > 0 && (next - p.dateSec).abs() > 2.5) ? p.dateSec.toDouble() : next;
    }
    _lastMs = p.ms;
    return _t!;
  }
}

/// Unidades NAL de um quadro Annex B (sem o código de início).
List<Uint8List> splitNals(Uint8List data) {
  final out = <Uint8List>[];
  var i = 0;
  int? start;
  while (i + 3 <= data.length) {
    if (data[i] == 0 && data[i + 1] == 0 && (data[i + 2] == 1 || (data[i + 2] == 0 && i + 3 < data.length && data[i + 3] == 1))) {
      final sc = data[i + 2] == 1 ? 3 : 4;
      if (start != null) {
        var end = i;
        while (end > start && data[end - 1] == 0) {
          end--;
        }
        out.add(Uint8List.sublistView(data, start, end));
      }
      i += sc;
      start = i;
    } else {
      i++;
    }
  }
  if (start != null && start < data.length) out.add(Uint8List.sublistView(data, start));
  return out;
}

/// true = H.265, false = H.264, null = não deu para saber.
bool? isHevc(Uint8List payload) {
  for (final n in splitNals(payload)) {
    if (n.isEmpty) continue;
    final h265 = (n[0] >> 1) & 0x3f;
    final h264 = n[0] & 0x1f;
    if (h265 == 32 || h265 == 33 || h265 == 34) return true; // VPS, SPS, PPS
    if (h264 == 7 || h264 == 8) return false; // SPS, PPS
  }
  return null;
}
