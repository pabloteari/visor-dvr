// Tela principal: grade (ou uma câmera), linha do tempo e controles.
// Mesmo comportamento do app do computador: ao vivo, voltar no tempo, velocidades, movimentos.

import 'dart:async';
import 'dart:math';

import 'package:flutter/services.dart';
import 'package:gal/gal.dart';
import 'package:material_ui/material_ui.dart';

import '../dvr/frames.dart';
import '../dvr/time.dart';
import '../state.dart';
import '../thumbs.dart';
import '../selftest.dart';
import 'cut.dart';
import 'motions.dart';
import 'settings.dart';
import 'tile.dart';
import 'timeline.dart';

const speeds = [1, 2, 4, 8, 16];

class HomePage extends StatefulWidget {
  const HomePage({super.key, required this.app});
  final AppState app;

  @override
  State<HomePage> createState() => HomePageState();
}

class HomePageState extends State<HomePage> with WidgetsBindingObserver {
  AppState get app => widget.app;
  late final Thumbs thumbs = Thumbs(app);
  final tiles = <int, TileCtl>{};
  final position = ValueNotifier<double>(0);
  final _tl = GlobalKey<TimelineViewState>();

  String mode = 'live'; // 'live' | 'playback'
  bool paused = false;
  double pausedAt = 0;
  int pbStart = 0;
  int pbSpeed = 1;
  int speed = 1;
  int? single;
  int _startGen = 0;
  (double, double)? selection;
  bool _overlay = true; // controles por cima do vídeo (deitado)
  Timer? _tick, _watch, _refresh, _overlayTimer;
  bool _ready = false;
  String? _resumeMode;
  List<int> _shownKey = [];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    app.addListener(_onApp);
    _tick = Timer.periodic(const Duration(milliseconds: 250), (_) => position.value = pos());
    _watch = Timer.periodic(const Duration(seconds: 2), (_) => _watchdog());
    _refresh = Timer.periodic(const Duration(minutes: 1), (_) {
      if (app.channels.isNotEmpty && !(mode == 'playback' && pbSpeed >= 4 && !paused)) app.refreshToday();
    });
    WidgetsBinding.instance.addPostFrameCallback((_) => init());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    app.removeListener(_onApp);
    for (final t in [_tick, _watch, _refresh, _overlayTimer]) {
      t?.cancel();
    }
    for (final t in tiles.values) {
      t.dispose();
    }
    super.dispose();
  }

  // App em segundo plano: desconecta as câmeras (rede e bateria) e volta como estava.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final s = state;
    if (!_ready) return;
    if (s == AppLifecycleState.paused || s == AppLifecycleState.hidden) {
      if (_resumeMode == null && !paused) {
        _resumeMode = mode;
        togglePause();
      }
    } else if (s == AppLifecycleState.resumed && _resumeMode != null) {
      final m = _resumeMode;
      _resumeMode = null;
      if (m == 'live') {
        goLive();
      } else if (paused) {
        togglePause();
      }
      if (app.day == dayOf(app.dvrNow())) app.refreshToday();
    }
  }

  void _onApp() {
    if (!mounted) return;
    // câmeras da grade mudaram (gravações carregadas, configuração): monta de novo
    final s = app.shown;
    if (_ready && s.join(',') != _shownKey.join(',')) {
      _shownKey = s;
      _syncTiles();
      if (mode == 'live' && !paused) {
        startAll();
      } else if (!paused) {
        startAll(pos());
      }
    }
    setState(() {});
  }

  Future<void> init() async {
    if (!app.configured) {
      await _openSettings(first: true);
      return;
    }
    if (!await app.connect()) {
      if (!mounted) return;
      toast(app.error ?? 'Sem conexão com o DVR');
      setState(() {});
      return;
    }
    _ready = true;
    _shownKey = app.shown;
    _syncTiles();
    goLive(load: false);
    await app.loadDay(dayOf(app.dvrNow()));
    if (selfTest && !_tested) {
      _tested = true;
      unawaited(runSelfTest(this));
    }
  }

  bool _tested = false;

  void _syncTiles() {
    final want = app.shown.toSet();
    for (final ch in tiles.keys.toList()) {
      if (!want.contains(ch)) tiles.remove(ch)!.dispose();
    }
    for (final ch in want) {
      tiles.putIfAbsent(ch, () => TileCtl(ch));
    }
    if (single != null && !want.contains(single)) single = null;
  }

  List<int> get visible => single != null ? [single!] : app.shown;

  void toast(String m) {
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(m), duration: const Duration(seconds: 3)));
  }

  // ---------- posição ----------
  double pos() {
    if (!_ready) return app.dvrNow();
    if (mode == 'live' && !paused) return app.dvrNow();
    if (paused) return pausedAt;
    for (final ch in visible) {
      final t = tiles[ch]?.dvrTime();
      if (t != null) return t;
    }
    return pbStart.toDouble();
  }

  // ---------- abrir câmeras ----------
  Future<void> startTile(int ch, [int? start]) async {
    final t = tiles[ch];
    if (t == null) return;
    final live = mode == 'live';
    try {
      if (live) {
        final hi = single == ch || !app.liteGrid;
        final f = t.openLive(app.client.liveUrl(ch, hi ? 0 : 1), hq: hi);
        final g = t.gen;
        // foto atual do DVR (~0,2 s) enquanto o vídeo conecta
        app.client.snapshotJpeg(ch).then((j) => t.setPlaceholder(Uint8List.fromList(j), g), onError: (_) {});
        await f;
      } else {
        final at = start ?? pbStart;
        // Em 4× na grade, só quadros-chave: o celular decodifica bem menos (várias câmeras juntas).
        final (s, url) = app.media.create(ch, at, pbSpeed, keyOnly: pbSpeed >= 4 && single == null);
        // Sem miniatura aqui: ela usa o decodificador de vídeo do aparelho, o mesmo das câmeras, e com
        // vários saltos seguidos o Android travava (e o app fechava). Fica o último quadro, escurecido.
        final cached = thumbs.cached(ch, at);
        if (cached != null) t.placeholder = cached;
        await t.openPlayback(url, s, pbSpeed, 'Carregando ${fmtHms(at)}…');
      }
    } catch (e) {
      t.stop(msg: '$e');
    }
  }

  void startAll([double? start]) {
    if (mode == 'playback') {
      pbStart = (start ?? pbStart.toDouble()).floor();
      pbSpeed = speed;
    }
    final gen = ++_startGen;
    // em 4× ou mais, abre uma câmera de cada vez (o DVR fica no limite)
    final stagger = mode == 'playback' && pbSpeed >= 4 ? 300 : 0;
    var n = 0;
    for (final ch in app.shown) {
      final t = tiles[ch]!;
      if (!visible.contains(ch)) {
        t.stop(keepPlaceholder: false);
      } else if (mode == 'playback' && !app.covered(ch, pbStart)) {
        t.stop(msg: 'Sem gravação neste horário', keepPlaceholder: false);
      } else if (stagger == 0 || n == 0) {
        n++;
        startTile(ch, pbStart);
      } else {
        final at = pbStart;
        Timer(Duration(milliseconds: stagger * n++), () {
          if (gen == _startGen) startTile(ch, at);
        });
      }
    }
    if (mounted) setState(() {});
  }

  void _watchdog() {
    if (!_ready || paused) return;
    for (final ch in visible) {
      final t = tiles[ch];
      if (t == null) continue;
      if (t.failed || t.stalled(const Duration(seconds: 15))) {
        t.failed = false;
        t.stallSince = DateTime.now();
        if (mode == 'live') {
          startTile(ch);
        } else {
          final at = pos().floor();
          if (app.covered(ch, at)) startTile(ch, at);
        }
        if (mode == 'playback') return;
      }
    }
    // gravação chegou ao fim do trecho baixado: continua de onde parou
    if (mode == 'playback') {
      final playing = visible.where((c) => tiles[c]?.active ?? false).toList();
      if (playing.isNotEmpty && tiles[playing.first]!.ended) startAll(pos());
    }
  }

  // ---------- navegação ----------
  bool _coveredAny(num t) => app.shown.any((ch) => (app.recs[ch] ?? []).any((s) => t >= s.start && t < s.end));
  int? _nextRec(num t) {
    int? best;
    for (final ch in app.shown) {
      for (final s in app.recs[ch] ?? []) {
        if (s.start > t && (best == null || s.start < best)) best = s.start;
      }
    }
    return best;
  }

  // Toques seguidos na linha do tempo: vale o último, no máximo um salto a cada 0,7 s.
  DateTime _lastSeek = DateTime(2000);
  Timer? _seekTimer;
  double? _seekWanted;

  Future<void> seek(double t) async {
    if (!_ready) return;
    final since = DateTime.now().difference(_lastSeek).inMilliseconds;
    if (since < 700) {
      _seekWanted = t;
      _seekTimer ??= Timer(Duration(milliseconds: 700 - since), () {
        _seekTimer = null;
        final w = _seekWanted;
        _seekWanted = null;
        if (w != null) seek(w);
      });
      position.value = t;
      return;
    }
    _lastSeek = DateTime.now();
    if (t >= app.dvrNow() - 5) { goLive(); return; }
    if (dayOf(t) != app.day) await app.loadDay(dayOf(t));
    if (!_coveredAny(t) && !app.recsLoading) {
      final n = _nextRec(t);
      if (n == null || n > app.dvrNow() - 5) { toast('Não há gravação nesse horário.'); return; }
      toast('Sem gravação nesse horário. Indo para ${fmtHms(n)}.');
      t = n.toDouble();
    }
    mode = 'playback';
    paused = false;
    startAll(t);
  }

  void goLive({bool load = true}) {
    mode = 'live';
    paused = false;
    startAll();
    if (load && dayOf(app.dvrNow()) != app.day) app.loadDay(dayOf(app.dvrNow()));
  }

  void togglePause() {
    if (paused) {
      paused = false;
      if (mode == 'live') {
        startAll();
      } else {
        startAll(pausedAt);
      }
    } else {
      pausedAt = pos();
      if (mode == 'live') mode = 'playback';
      paused = true;
      for (final t in tiles.values) {
        t.stop();
      }
    }
    setState(() {});
  }

  void step(int d) {
    final base = pos();
    paused = false;
    seek(max(0, base + d));
  }

  void setSpeed(int x) {
    speed = x;
    if (mode == 'playback' && !paused) {
      startAll(pos());
    } else if (mode == 'live' && x != 1) {
      toast('A velocidade vale para as gravações. Volte no tempo para usar.');
    }
    setState(() {});
  }

  void jumpMotion(int dir) {
    final p = pos();
    final starts = app.motions().map((e) => e.start).toList();
    final t = dir > 0 ? starts.where((s) => s > p + 1).firstOrNull : starts.reversed.where((s) => s < p - 3).firstOrNull;
    if (t == null) {
      toast(starts.isEmpty ? 'Nenhum movimento marcado em ${fmtDay(app.day)}.' : 'Nenhum movimento ${dir > 0 ? 'depois' : 'antes'} deste horário.');
      return;
    }
    seek(max(t - 3, dayOf(t)).toDouble());
  }

  void toggleSingle(int ch) {
    final at = pos();
    single = single == ch ? null : ch;
    if (paused) {
      paused = false;
      startAll(at);
    } else {
      startAll(mode == 'live' ? null : at);
    }
  }

  void playMotion(MotionEvent e) {
    single = e.channel;
    seek(max(e.start - 3, dayOf(e.start)).toDouble());
  }

  // ---------- foto ----------
  Future<bool> photo(int ch) async {
    final live = mode == 'live' && !paused;
    final t = pos().floor();
    toast('Salvando foto…');
    try {
      Uint8List? jpg;
      if (live) {
        jpg = Uint8List.fromList(await app.client.snapshotJpeg(ch));
      } else {
        jpg = await recordedFrame(app.client, ch, t, width: 1920, height: 2160, quality: 95);
      }
      if (jpg == null) { toast('Não veio imagem do DVR.'); return false; }
      final out = finishPhoto(jpg, rotation: app.rotationOf(ch));
      if (!await Gal.hasPermission(toAlbum: true)) await Gal.requestPermission(toAlbum: true);
      final name = '${app.chName(ch)}_${fromSec(live ? app.dvrNow().floor() : t).replaceAll(':', '-').replaceAll(' ', '_')}';
      await Gal.putImageBytes(out, album: 'Visor DVR', name: name);
      toast('Foto salva na galeria (álbum Visor DVR).');
      return true;
    } catch (e) {
      toast('Erro na foto: $e');
      return false;
    }
  }

  Future<void> rotate(int ch) async {
    final next = (app.rotationOf(ch) + 90) % 360;
    await app.setRotation(ch, next);
    toast(next == 0 ? 'Imagem na posição original.' : 'Imagem girada $next°.');
  }

  // ---------- telas ----------
  Future<void> _openSettings({bool first = false}) async {
    final changed = await Navigator.push<bool>(context, MaterialPageRoute(builder: (_) => SettingsPage(app: app, first: first)));
    if (changed == true) {
      for (final t in tiles.values) {
        t.dispose();
      }
      tiles.clear();
      _ready = false;
      await init();
    } else {
      setState(() {});
    }
  }

  Future<void> _openSummary() async {
    final was = paused ? null : mode;
    if (!paused) togglePause(); // o resumo cobre a grade: as miniaturas chegam mais rápido
    final e = await Navigator.push<MotionEvent>(context, MaterialPageRoute(builder: (_) => SummaryPage(app: app, thumbs: thumbs)));
    if (e != null) {
      playMotion(e);
    } else if (was == 'live') {
      goLive();
    } else if (was == 'playback' && paused) {
      if (dayOf(pausedAt) != app.day) app.loadDay(dayOf(pausedAt));
      togglePause();
    }
  }

  Future<void> _openMotions() async {
    // a lista cobre a grade: pausa (as miniaturas usam o mesmo decodificador das câmeras)
    final was = paused ? null : mode;
    if (!paused) togglePause();
    final e = await showMotions(context, app, thumbs);
    if (e != null) {
      playMotion(e);
    } else if (was == 'live') {
      goLive();
    } else if (was == 'playback' && paused) {
      togglePause();
    }
  }

  void _openCut() {
    final p = pos().floor();
    final sel = selection;
    final a = sel != null && sel.$2 - sel.$1 >= 1 ? sel.$1.floor() : p - 60;
    final b = sel != null && sel.$2 - sel.$1 >= 1 ? sel.$2.floor() : p;
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: const Color(0xff1c1e26),
      builder: (_) => CutSheet(app: app, start: a, end: b, channels: single != null ? [single!] : app.shown, position: pos),
    );
  }

  // ---------- desenho ----------
  @override
  Widget build(BuildContext context) {
    final land = MediaQuery.of(context).orientation == Orientation.landscape;
    return PopScope(
      // Voltar do Android: sai da câmera ampliada em vez de fechar o app.
      canPop: single == null,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && single != null) toggleSingle(single!);
      },
      child: Scaffold(
      backgroundColor: const Color(0xff101218),
      body: SafeArea(
        child: !_ready
            ? _Waiting(app: app, onRetry: init, onSettings: () => _openSettings(first: !app.configured))
            : land
                ? _landscape()
                : Column(children: [
                    _topBar(),
                    Expanded(child: _cams()),
                    _player(),
                  ]),
      ),
      ),
    );
  }

  Widget _modeChip() {
    final label = paused ? 'PAUSADO' : mode == 'live' ? 'AO VIVO' : 'GRAVAÇÃO${pbSpeed > 1 ? ' $pbSpeed×' : ''}';
    final c = paused ? Colors.white54 : mode == 'live' ? const Color(0xffff453a) : const Color(0xff0a84ff);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 3),
      decoration: BoxDecoration(color: c.withValues(alpha: .17), borderRadius: BorderRadius.circular(99), border: Border.all(color: c.withValues(alpha: .4))),
      child: Text(label, style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w700, letterSpacing: .5, color: c)),
    );
  }

  Widget _topBar() => Padding(
        padding: const EdgeInsets.fromLTRB(12, 6, 4, 2),
        child: Row(children: [
          _modeChip(),
          const SizedBox(width: 8),
          ValueListenableBuilder<double>(
            valueListenable: position,
            builder: (_, p, _) => Expanded(
              child: FittedBox(
                fit: BoxFit.scaleDown,
                alignment: Alignment.centerLeft,
                // sem o ano, para caber (a data completa fica na linha do tempo)
                child: Text('${fmtDay(p).substring(0, 5)} ${fmtHms(p)}',
                    style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600, fontFeatures: [FontFeature.tabularFigures()])),
              ),
            ),
          ),
          _gridMenu(),
          IconButton(visualDensity: VisualDensity.compact, onPressed: _openSummary, icon: const Icon(Icons.dashboard_outlined), tooltip: 'Resumo do dia'),
          IconButton(visualDensity: VisualDensity.compact, onPressed: _openMotions, icon: const Icon(Icons.directions_run), tooltip: 'Movimentos'),
          IconButton(visualDensity: VisualDensity.compact, onPressed: () => _openSettings(), icon: const Icon(Icons.tune), tooltip: 'Configurações'),
        ]),
      );

  int _cols(double width) {
    final n = app.shown.length;
    if (app.gridCols > 0) return min(app.gridCols, max(1, n));
    return n <= 1 ? 1 : n <= 4 ? 2 : width > 700 ? 3 : 2;
  }

  // Tamanho das câmeras na grade (por linha) e qualidade.
  Widget _gridMenu() {
    final cols = _cols(MediaQuery.of(context).size.width);
    return PopupMenuButton<int>(
      tooltip: 'Tamanho das câmeras',
      padding: EdgeInsets.zero,
      style: const ButtonStyle(visualDensity: VisualDensity.compact),
      icon: Icon(cols == 1 ? Icons.view_agenda_outlined : Icons.grid_view),
      onSelected: (v) {
        if (v > 0) {
          if (single != null) toggleSingle(single!);
          app.setGridCols(v);
        } else {
          app.setLiteGrid(!app.liteGrid);
          if (mode == 'live' && !paused && single == null) startAll();
        }
      },
      itemBuilder: (_) => [
        for (final (n, label) in const [(1, 'Uma por linha (grande)'), (2, 'Duas por linha'), (3, 'Três por linha (pequena)')])
          CheckedPopupMenuItem(value: n, checked: cols == n, child: Text(label)),
        const PopupMenuDivider(),
        CheckedPopupMenuItem(value: 0, checked: !app.liteGrid, child: const Text('Alta qualidade na grade')),
      ],
    );
  }

  Widget _tile(int ch, {bool big = false}) {
    final t = tiles[ch]!;
    final tile = GestureDetector(
      key: ValueKey('tile$ch'),
      onTap: big ? null : () => toggleSingle(ch),
      child: CamTile(ctl: t, name: app.chName(ch), rotation: app.rotationOf(ch), zoom: big),
    );
    if (!big) return tile;
    // ampliada: ocupa o espaço que tiver, sem sair da proporção (16:9, ou em pé se girada)
    final upright = (app.rotationOf(ch) ~/ 90).isOdd;
    return Center(child: AspectRatio(aspectRatio: upright ? 9 / 16 : 16 / 9, child: tile));
  }

  Widget _cams() {
    if (single != null && tiles[single] != null) {
      final ch = single!;
      return Column(children: [
        Row(children: [
          TextButton.icon(onPressed: () => toggleSingle(ch), icon: const Icon(Icons.arrow_back), label: const Text('Voltar', style: TextStyle(fontSize: 16))),
          Expanded(
            child: Padding(
              padding: const EdgeInsets.only(right: 14),
              child: Text(app.chName(ch), textAlign: TextAlign.right, overflow: TextOverflow.ellipsis, style: const TextStyle(color: Colors.white70)),
            ),
          ),
        ]),
        Expanded(child: Padding(padding: const EdgeInsets.symmetric(horizontal: 6), child: _tile(ch, big: true))),
        Row(mainAxisAlignment: MainAxisAlignment.center, children: [
          TextButton.icon(onPressed: () => photo(ch), icon: const Icon(Icons.photo_camera_outlined, size: 18), label: const Text('Foto')),
          TextButton.icon(onPressed: () => rotate(ch), icon: const Icon(Icons.rotate_right, size: 18), label: const Text('Girar')),
        ]),
      ]);
    }
    final shown = app.shown;
    return LayoutBuilder(builder: (context, box) {
      final cols = _cols(box.maxWidth);
      if (cols == 1) {
        // Uma por linha: largura toda, sem passar da altura da tela (deitado). Girada ganha mais altura.
        final w = box.maxWidth - 12, maxH = max(120.0, box.maxHeight - 12);
        return ListView.separated(
          padding: const EdgeInsets.all(6),
          itemCount: shown.length,
          separatorBuilder: (_, _) => const SizedBox(height: 6),
          itemBuilder: (_, i) {
            final upright = (app.rotationOf(shown[i]) ~/ 90).isOdd;
            final h = min(upright ? w : w * 9 / 16, maxH);
            return SizedBox(
              height: h,
              child: Center(child: SizedBox(width: min(w, upright ? h : h * 16 / 9), child: _tile(shown[i]))),
            );
          },
        );
      }
      return GridView.count(
        padding: const EdgeInsets.all(6),
        crossAxisCount: cols,
        mainAxisSpacing: 6,
        crossAxisSpacing: 6,
        childAspectRatio: 16 / 9,
        children: [for (final ch in shown) _tile(ch)],
      );
    });
  }

  List<TimelineRow> _rows() => [
        for (var i = 0; i < app.shown.length; i++)
          TimelineRow(app.chName(app.shown[i]), tlColors[i % tlColors.length], app.recs[app.shown[i]] ?? []),
      ];

  Widget _player() {
    final canNext = app.day + 86400 <= app.dvrNow();
    return Container(
      margin: const EdgeInsets.fromLTRB(6, 2, 6, 6),
      padding: const EdgeInsets.fromLTRB(8, 6, 8, 6),
      decoration: BoxDecoration(color: const Color(0x0effffff), borderRadius: BorderRadius.circular(14), border: Border.all(color: const Color(0x1affffff))),
      child: Column(mainAxisSize: MainAxisSize.min, children: [
        Row(children: [
          IconButton(visualDensity: VisualDensity.compact, onPressed: () => app.loadDay(app.day - 86400), icon: const Icon(Icons.chevron_left), tooltip: 'Dia anterior'),
          Text(fmtDay(app.day), style: const TextStyle(fontFeatures: [FontFeature.tabularFigures()])),
          IconButton(visualDensity: VisualDensity.compact, onPressed: canNext ? () => app.loadDay(app.day + 86400) : null, icon: const Icon(Icons.chevron_right), tooltip: 'Próximo dia'),
          if (app.recsLoading) const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 1.6)),
          const Spacer(),
          IconButton(visualDensity: VisualDensity.compact, onPressed: () => _tl.currentState?.zoomBy(2), icon: const Icon(Icons.zoom_out), tooltip: 'Afastar'),
          IconButton(visualDensity: VisualDensity.compact, onPressed: () => _tl.currentState?.showDay(), icon: const Icon(Icons.calendar_view_day), tooltip: 'Dia inteiro'),
          IconButton(visualDensity: VisualDensity.compact, onPressed: () => _tl.currentState?.zoomBy(0.5), icon: const Icon(Icons.zoom_in), tooltip: 'Aproximar'),
        ]),
        SizedBox(
          height: 16 + max(1, app.shown.length) * 11.0 + 4,
          child: TimelineView(
            key: _tl,
            day: app.day,
            rows: _rows(),
            position: position,
            now: app.dvrNow,
            onSeek: seek,
            selection: selection,
            onSelect: (a, b) => setState(() => selection = (a, b)),
          ),
        ),
        const SizedBox(height: 4),
        Row(children: [
          _small('−1m', () => step(-60)),
          _small('−10s', () => step(-10)),
          IconButton.filled(
            onPressed: togglePause,
            icon: Icon(paused ? Icons.play_arrow : Icons.pause),
            tooltip: paused ? 'Continuar' : 'Pausar',
          ),
          _small('+10s', () => step(10)),
          _small('+1m', () => step(60)),
          const Spacer(),
          PopupMenuButton<int>(
            tooltip: 'Velocidade',
            initialValue: speed,
            onSelected: setSpeed,
            itemBuilder: (_) => [for (final s in speeds) PopupMenuItem(value: s, child: Text('$s×'))],
            child: Padding(padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 10), child: Text('$speed×', style: const TextStyle(fontWeight: FontWeight.w600))),
          ),
        ]),
        Row(children: [
          IconButton(visualDensity: VisualDensity.compact, onPressed: () => jumpMotion(-1), icon: const Icon(Icons.skip_previous), tooltip: 'Movimento anterior'),
          const Text('Movimento', style: TextStyle(fontSize: 12, color: Colors.white60)),
          IconButton(visualDensity: VisualDensity.compact, onPressed: () => jumpMotion(1), icon: const Icon(Icons.skip_next), tooltip: 'Próximo movimento'),
          const Spacer(),
          TextButton.icon(onPressed: _openCut, icon: const Icon(Icons.content_cut, size: 18), label: const Text('Recorte')),
          const SizedBox(width: 4),
          OutlinedButton.icon(
            onPressed: mode == 'live' && !paused ? null : goLive,
            style: OutlinedButton.styleFrom(foregroundColor: const Color(0xffff8079), visualDensity: VisualDensity.compact),
            icon: const Icon(Icons.circle, size: 9, color: Color(0xffff453a)),
            label: const Text('Ao vivo'),
          ),
        ]),
      ]),
    );
  }

  Widget _small(String label, VoidCallback onTap) => InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(99),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 10),
          child: Text(label, style: const TextStyle(fontSize: 12.5, fontFeatures: [FontFeature.tabularFigures()])),
        ),
      );

  // Deitado: só o vídeo; tocar mostra/esconde os controles.
  Widget _landscape() {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: () {
        setState(() => _overlay = !_overlay);
        _overlayTimer?.cancel();
        if (_overlay) _overlayTimer = Timer(const Duration(seconds: 4), () { if (mounted) setState(() => _overlay = false); });
      },
      child: Stack(children: [
        Positioned.fill(child: single != null ? Padding(padding: const EdgeInsets.all(2), child: _tile(single!, big: true)) : _cams()),
        // Voltar fica sempre visível, mesmo com os controles escondidos.
        if (single != null)
          Positioned(
            left: 8,
            top: 6,
            child: IconButton(
              onPressed: () => toggleSingle(single!),
              style: IconButton.styleFrom(backgroundColor: Colors.black54, foregroundColor: Colors.white),
              icon: const Icon(Icons.arrow_back),
              tooltip: 'Voltar',
            ),
          ),
        if (_overlay)
          Positioned(
            left: single != null ? 64 : 8,
            right: 8,
            top: 6,
            child: Row(children: [
              _modeChip(),
              const SizedBox(width: 8),
              ValueListenableBuilder<double>(valueListenable: position, builder: (_, p, _) => Text(fmtBr(p), style: const TextStyle(fontWeight: FontWeight.w600))),
              const Spacer(),
              if (single == null) _gridMenu(),
              if (single != null) IconButton(onPressed: () => photo(single!), icon: const Icon(Icons.photo_camera_outlined), tooltip: 'Foto'),
              IconButton(onPressed: () => step(-10), icon: const Icon(Icons.replay_10), tooltip: '−10 s'),
              IconButton(onPressed: togglePause, icon: Icon(paused ? Icons.play_arrow : Icons.pause)),
              IconButton(onPressed: () => step(10), icon: const Icon(Icons.forward_10), tooltip: '+10 s'),
              IconButton(onPressed: mode == 'live' && !paused ? null : goLive, icon: const Icon(Icons.live_tv), tooltip: 'Ao vivo'),
            ]),
          ),
      ]),
    );
  }
}

class _Waiting extends StatelessWidget {
  const _Waiting({required this.app, required this.onRetry, required this.onSettings});
  final AppState app;
  final VoidCallback onRetry;
  final VoidCallback onSettings;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          if (app.connecting) ...[
            const CircularProgressIndicator(),
            const SizedBox(height: 16),
            Text(app.host.isEmpty ? 'Conectando…' : 'Conectando ao DVR (${app.host})…', style: const TextStyle(color: Colors.white70)),
          ] else ...[
            const Icon(Icons.videocam_off_outlined, size: 40, color: Colors.white38),
            const SizedBox(height: 12),
            Text(app.error ?? 'Sem conexão com o DVR.', textAlign: TextAlign.center, style: const TextStyle(color: Colors.white70)),
            const SizedBox(height: 6),
            const Text('O celular precisa estar no Wi-Fi de casa.', style: TextStyle(fontSize: 12, color: Colors.white54)),
            const SizedBox(height: 16),
            Row(mainAxisSize: MainAxisSize.min, children: [
              OutlinedButton(onPressed: onSettings, child: const Text('Configurações')),
              const SizedBox(width: 10),
              FilledButton(onPressed: onRetry, child: const Text('Tentar de novo')),
            ]),
          ],
        ]),
      ),
    );
  }
}

/// Mantém a tela em pé/deitada livre e o sistema com barras escuras.
void setupSystemUi() {
  SystemChrome.setSystemUIOverlayStyle(const SystemUiOverlayStyle(
    statusBarColor: Colors.transparent,
    systemNavigationBarColor: Color(0xff101218),
    statusBarIconBrightness: Brightness.light,
  ));
}
