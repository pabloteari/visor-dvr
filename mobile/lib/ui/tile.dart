// Uma câmera na tela: o player (media_kit/mpv), a foto enquanto conecta e o nome.

import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:material_ui/material_ui.dart';
import 'package:media_kit/media_kit.dart';
import 'package:media_kit_video/media_kit_video.dart';

import '../dvr/media_server.dart';

const _protocols = ['udp', 'rtp', 'tcp', 'tls', 'data', 'file', 'http', 'https', 'crypto', 'rtsp'];

class TileCtl extends ChangeNotifier {
  TileCtl(this.channel) {
    player = Player(configuration: const PlayerConfiguration(muted: true, protocolWhitelist: _protocols, logLevel: MPVLogLevel.error));
    // No Android, o vídeo vai direto do decodificador do aparelho para a tela (menos bateria).
    video = VideoController(player,
        configuration: Platform.isAndroid
            ? const VideoControllerConfiguration(vo: 'mediacodec_embed', hwdec: 'mediacodec')
            : const VideoControllerConfiguration());
    _subs.add(player.stream.position.listen((p) {
      // Ao vivo, o vídeo começa entre dois quadros-chave e os primeiros quadros saem cinza:
      // a foto do DVR fica na tela até passarem os primeiros quadros-chave (a cada 2 s).
      if (loading && p > _readyAfter && player.state.width != null) {
        loading = false;
        message = null;
        notifyListeners();
      }
    }));
    _subs.add(player.stream.error.listen((e) {
      lastError = e;
      if (gen == _errGen) return;
      if (RegExp(r'Failed to open|Connection refused|recognize file format|Could not open codec|End of file').hasMatch(e)) {
        _errGen = gen;
        failed = true;
        notifyListeners();
      }
    }));
    _subs.add(player.stream.completed.listen((done) {
      if (done) {
        ended = true;
        notifyListeners();
      }
    }));
  }

  final int channel;
  late final Player player;
  late final VideoController video;
  final _subs = <StreamSubscription<Object?>>[];

  int gen = 0;
  int _errGen = -1;
  bool loading = false;
  bool failed = false;
  bool ended = false;
  bool active = false; // tem algo aberto no player
  String? message; // "Conectando…", "Sem gravação neste horário"…
  Uint8List? placeholder;
  PlaySession? session;
  Duration _lastPos = Duration.zero;
  Duration _readyAfter = Duration.zero;
  DateTime stallSince = DateTime.now();
  bool motionNow = false;
  bool problemNow = false;
  String? badge;
  String lastError = '';

  NativePlayer get _np => player.platform as NativePlayer;

  Future<void> _props(Map<String, String> p) async {
    for (final e in p.entries) {
      await _np.setProperty(e.key, e.value);
    }
  }

  // Antes de abrir outro vídeo, fecha o atual (o decodificador do aparelho não gosta de ser
  // desmontado no meio de um fluxo que acabou de ser cortado).
  Future<void> _closeCurrent() async {
    final s = session;
    session = null;
    if (active) await player.stop();
    s?.cancel();
  }

  void _begin(String msg) {
    gen++;
    loading = true;
    failed = false;
    ended = false;
    active = true;
    message = msg;
    stallSince = DateTime.now();
    _lastPos = Duration.zero;
    notifyListeners();
  }

  /// hq: versão principal (o decodificador do aparelho leva ~2 quadros-chave para sair do cinza).
  Future<void> openLive(String url, {bool hq = false}) async {
    await _closeCurrent();
    _begin('Conectando…');
    _readyAfter = Duration(milliseconds: hq ? 4100 : 2100);
    final g = gen;
    await _props({
      'rtsp-transport': 'tcp',
      'cache': 'no',
      // Sempre explícito: deixar vazio não desfaz o "mpegts" da gravação (o ao vivo falhava depois).
      'demuxer-lavf-format': 'rtsp',
      'demuxer-lavf-analyzeduration': '1',
      'demuxer-lavf-o': 'fflags=+nobuffer',
      'speed': '1',
    });
    if (g != gen) return;
    await player.open(Media(url), play: true);
  }

  Future<void> openPlayback(String url, PlaySession s, int rate, String msg) async {
    await _closeCurrent();
    _begin(msg);
    _readyAfter = Duration.zero;
    session = s;
    final g = gen;
    await _props({
      'cache': 'yes',
      'demuxer-lavf-format': 'mpegts',
      'demuxer-lavf-analyzeduration': '0.5',
      'demuxer-lavf-o': 'fflags=+genpts',
      'demuxer-readahead-secs': '30',
      'demuxer-max-bytes': '24MiB',
    });
    if (g != gen) return;
    await player.open(Media(url), play: true);
    if (g != gen) return;
    await player.setRate(rate.toDouble());
  }

  Future<void> stop({String? msg, bool keepPlaceholder = true}) async {
    gen++;
    loading = false;
    active = false;
    final s = session;
    session = null;
    message = msg;
    if (!keepPlaceholder) placeholder = null;
    notifyListeners();
    await player.stop();
    s?.cancel();
  }

  void setPlaceholder(Uint8List? jpg, int forGen) {
    if (forGen != gen || jpg == null) return;
    placeholder = jpg;
    notifyListeners();
  }

  /// Horário do DVR mostrado agora (gravação), ou null.
  double? dvrTime() {
    final s = session;
    if (s == null || loading) return null;
    return s.dvrTimeAt(player.state.position.inMicroseconds / 1e6);
  }

  /// true se a imagem não anda há mais de "limit".
  bool stalled(Duration limit) {
    if (!active) return false;
    final p = player.state.position;
    if (p != _lastPos) {
      _lastPos = p;
      stallSince = DateTime.now();
      return false;
    }
    return DateTime.now().difference(stallSince) > limit;
  }

  void setAlarm({bool? motion, bool? problem, String? text}) {
    if (motion != null) motionNow = motion;
    if (problem != null) problemNow = problem;
    if (text != null) badge = text;
    notifyListeners();
  }

  @override
  void dispose() {
    for (final s in _subs) {
      s.cancel();
    }
    player.dispose();
    super.dispose();
  }
}

/// A câmera desenhada: 16:9 (ou em pé, se girada), com o nome embaixo.
class CamTile extends StatelessWidget {
  const CamTile({super.key, required this.ctl, required this.name, required this.rotation, this.zoom = false, this.compact = false});

  final TileCtl ctl;
  final String name;
  final int rotation;
  final bool zoom;
  final bool compact;

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: ctl,
      builder: (context, _) {
        Widget picture = Stack(fit: StackFit.expand, children: [
          if (ctl.placeholder != null) Image.memory(ctl.placeholder!, fit: BoxFit.fill, gaplessPlayback: true),
          if (ctl.active)
            Opacity(
              opacity: ctl.loading ? 0 : 1,
              child: Video(controller: ctl.video, controls: NoVideoControls, fit: BoxFit.fill, fill: Colors.transparent),
            ),
        ]);
        // gira a imagem (câmera montada de lado) e encaixa sem esticar
        final q = (rotation ~/ 90) % 4;
        Widget content = q.isOdd
            ? (zoom ? RotatedBox(quarterTurns: q, child: picture)
                : Center(child: AspectRatio(aspectRatio: 9 / 16, child: RotatedBox(quarterTurns: q, child: picture))))
            : q == 2
                ? RotatedBox(quarterTurns: 2, child: picture)
                : picture;
        if (zoom) content = InteractiveViewer(maxScale: 8, child: content);
        return ClipRRect(
          borderRadius: BorderRadius.circular(compact ? 6 : 10),
          child: DecoratedBox(
            decoration: BoxDecoration(
              color: const Color(0xff050608),
              border: Border.all(
                color: ctl.motionNow ? const Color(0xffff453a) : ctl.problemNow ? const Color(0xffffd60a) : const Color(0x1fffffff),
                width: ctl.motionNow || ctl.problemNow ? 2 : 1,
              ),
              borderRadius: BorderRadius.circular(compact ? 6 : 10),
            ),
            child: Stack(fit: StackFit.expand, children: [
              content,
              if (ctl.loading || ctl.message != null)
                IgnorePointer(
                  child: Container(
                    color: ctl.placeholder != null ? Colors.black38 : Colors.transparent,
                    alignment: Alignment.center,
                    child: Column(mainAxisSize: MainAxisSize.min, children: [
                      if (ctl.loading) const SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2.2)),
                      if (ctl.message != null && !compact)
                        Padding(
                          padding: const EdgeInsets.only(top: 8),
                          child: Text(ctl.message!, style: const TextStyle(fontSize: 12, color: Colors.white70), textAlign: TextAlign.center),
                        ),
                    ]),
                  ),
                ),
              Positioned(left: 6, bottom: 6, child: _Pill(name, small: compact)),
              if ((ctl.motionNow || ctl.problemNow) && ctl.badge != null)
                Positioned(
                  left: 6,
                  top: 6,
                  child: _Pill(ctl.badge!, color: ctl.motionNow ? const Color(0xd9ff453a) : const Color(0xe6ffd60a), dark: ctl.problemNow && !ctl.motionNow, small: true),
                ),
            ]),
          ),
        );
      },
    );
  }
}

class _Pill extends StatelessWidget {
  const _Pill(this.text, {this.color = const Color(0x99181a22), this.dark = false, this.small = false});
  final String text;
  final Color color;
  final bool dark;
  final bool small;

  @override
  Widget build(BuildContext context) => Container(
        padding: EdgeInsets.symmetric(horizontal: small ? 7 : 9, vertical: 2),
        decoration: BoxDecoration(color: color, borderRadius: BorderRadius.circular(99)),
        child: Text(text,
            style: TextStyle(fontSize: small ? 10 : 11.5, fontWeight: FontWeight.w600, color: dark ? Colors.black : Colors.white)),
      );
}
