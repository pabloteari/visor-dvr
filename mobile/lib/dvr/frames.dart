// Fotos da gravação sem ffmpeg: baixa 2 s, pega o quadro-chave, monta um MP4 de um quadro só e
// pede ao próprio sistema (Android/iOS) para transformar em imagem.

import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:fc_native_video_thumbnail/fc_native_video_thumbnail.dart';
import 'package:image/image.dart' as img;
import 'package:path_provider/path_provider.dart';

import 'dahua.dart';
import 'dhav.dart';
import 'mp4.dart';

final _thumbs = FcNativeVideoThumbnail();
int _n = 0;

/// Quadro-chave mais perto (antes) de t, como JPEG do tamanho pedido. null se não houver gravação.
/// O resultado vem com a proporção gravada (960x1080): quem mostra estica para 16:9.
Future<Uint8List?> recordedFrame(DahuaClient c, int channel, int t, {int width = 480, int height = 540, int quality = 80}) async {
  HttpClientResponse res;
  try {
    res = await c.openClip(channel, t, t + 2);
  } catch (_) {
    return null;
  }
  final dir = await getTemporaryDirectory();
  final file = '${dir.path}/quadro-${DateTime.now().microsecondsSinceEpoch}-${_n++}.mp4';
  final w = Mp4Writer(file);
  await w.open();
  final reader = DhavReader();
  var done = false;
  try {
    await for (final chunk in res.timeout(const Duration(seconds: 10))) {
      for (final p in reader.add(chunk)) {
        if (p.isVideo && p.isKey) {
          await w.add(p.payload, 0, true);
          if (w.samples > 0) { done = true; break; }
        }
      }
      if (done) break;
    }
  } catch (_) {
    // sem dados a tempo
  } finally {
    abortResponse(res);
  }
  if (!await w.finish()) return null;
  try {
    return await _thumbs.saveThumbnailToBytes(srcFile: file, width: width, height: height, format: 'jpeg', quality: quality);
  } catch (_) {
    return null;
  } finally {
    File(file).delete().catchError((_) => File(file));
  }
}

/// Foto para salvar: 16:9 (ou em pé, se a câmera estiver girada), JPEG de boa qualidade.
Uint8List finishPhoto(Uint8List jpg, {int rotation = 0, int width = 1920}) {
  var im = img.decodeJpg(jpg);
  if (im == null) return jpg;
  final h = (width * 9 / 16).round();
  if ((im.width / im.height - 16 / 9).abs() > 0.02 || im.width != width) {
    im = img.copyResize(im, width: width, height: h, interpolation: img.Interpolation.average);
  }
  if (rotation != 0) im = img.copyRotate(im, angle: rotation);
  return Uint8List.fromList(img.encodeJpg(im, quality: 92));
}
