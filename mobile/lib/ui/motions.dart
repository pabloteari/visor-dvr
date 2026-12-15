// Lista de movimentos e Resumo do dia (miniaturas por hora e por câmera).
// Tocar num movimento volta para a tela principal e toca o trecho com a câmera ampliada.

import 'dart:math';
import 'dart:typed_data';

import 'package:material_ui/material_ui.dart';

import '../dvr/time.dart';
import '../state.dart';
import '../thumbs.dart';
import 'timeline.dart';

int thumbTime(MotionEvent e) => min(e.start + 1, max(e.start, e.end - 1));

/// Miniatura de um instante da gravação, na proporção certa (16:9, ou em pé se a câmera é girada).
class ThumbImage extends StatefulWidget {
  const ThumbImage({super.key, required this.thumbs, required this.channel, required this.t, this.rotation = 0});
  final Thumbs thumbs;
  final int channel;
  final int t;
  final int rotation;

  @override
  State<ThumbImage> createState() => _ThumbImageState();
}

class _ThumbImageState extends State<ThumbImage> {
  Uint8List? _img;
  bool _failed = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void didUpdateWidget(ThumbImage oldWidget) {
    final old = oldWidget;
    super.didUpdateWidget(old);
    if (old.channel != widget.channel || old.t != widget.t) {
      _img = null;
      _failed = false;
      _load();
    }
  }

  void _load() {
    _img = widget.thumbs.cached(widget.channel, widget.t);
    if (_img != null) return;
    widget.thumbs.get(widget.channel, widget.t).then((v) {
      if (!mounted) return;
      setState(() {
        _img = v;
        _failed = v == null;
      });
    });
  }

  @override
  Widget build(BuildContext context) {
    final q = (widget.rotation ~/ 90) % 4;
    Widget pic = _img != null
        ? Image.memory(_img!, fit: BoxFit.fill, gaplessPlayback: true)
        : Center(child: _failed ? const Icon(Icons.image_not_supported_outlined, size: 18, color: Colors.white24) : const SizedBox.shrink());
    if (q.isOdd) {
      pic = Center(child: AspectRatio(aspectRatio: 9 / 16, child: RotatedBox(quarterTurns: q, child: pic)));
    } else if (q == 2) {
      pic = RotatedBox(quarterTurns: 2, child: pic);
    }
    return AspectRatio(aspectRatio: 16 / 9, child: ColoredBox(color: const Color(0x66000000), child: pic));
  }
}

Color colorOf(AppState app, int ch) => tlColors[max(0, app.shown.indexOf(ch)) % tlColors.length];

/// Lista de movimentos do dia (mais recentes primeiro), numa folha que sobe de baixo.
Future<MotionEvent?> showMotions(BuildContext context, AppState app, Thumbs thumbs) {
  return showModalBottomSheet<MotionEvent>(
    context: context,
    isScrollControlled: true,
    backgroundColor: const Color(0xff1c1e26),
    builder: (context) => DraggableScrollableSheet(
      expand: false,
      initialChildSize: 0.7,
      maxChildSize: 0.95,
      builder: (context, scroll) => ListenableBuilder(
        listenable: app,
        builder: (context, _) {
          final list = app.motions().reversed.toList();
          return Column(children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 12, 16, 6),
              child: Row(children: [
                Text('Movimentos ${fmtDay(app.day).substring(0, 5)}', style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
                const Spacer(),
                Text('${list.length}', style: const TextStyle(color: Colors.white54)),
              ]),
            ),
            Expanded(
              child: list.isEmpty
                  ? Center(child: Text(app.recsLoading ? 'Buscando gravações…' : 'Nenhum movimento marcado neste dia.', style: const TextStyle(color: Colors.white54)))
                  : ListView.builder(
                      controller: scroll,
                      itemCount: list.length,
                      itemBuilder: (context, i) {
                        final e = list[i];
                        return InkWell(
                          onTap: () => Navigator.pop(context, e),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 5),
                            child: Row(children: [
                              SizedBox(
                                width: 128,
                                child: ClipRRect(
                                  borderRadius: BorderRadius.circular(8),
                                  child: ThumbImage(thumbs: thumbs, channel: e.channel, t: thumbTime(e), rotation: app.rotationOf(e.channel)),
                                ),
                              ),
                              const SizedBox(width: 12),
                              Expanded(
                                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                                  Text(fmtHms(e.start), style: const TextStyle(fontSize: 15, fontFeatures: [FontFeature.tabularFigures()])),
                                  const SizedBox(height: 2),
                                  Row(children: [
                                    _Dot(colorOf(app, e.channel)),
                                    const SizedBox(width: 6),
                                    Flexible(
                                      child: Text('${app.chName(e.channel)} · ${dur(max(1, e.end - e.start))}',
                                          overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 12, color: Colors.white60)),
                                    ),
                                  ]),
                                ]),
                              ),
                            ]),
                          ),
                        );
                      },
                    ),
            ),
          ]);
        },
      ),
    ),
  ).whenComplete(thumbs.cancelPending);
}

class _Dot extends StatelessWidget {
  const _Dot(this.color);
  final Color color;
  @override
  Widget build(BuildContext context) => Container(width: 8, height: 8, decoration: BoxDecoration(color: color, shape: BoxShape.circle));
}

/// Resumo do dia: contagem por câmera, gráfico por hora e todas as miniaturas.
class SummaryPage extends StatefulWidget {
  const SummaryPage({super.key, required this.app, required this.thumbs});
  final AppState app;
  final Thumbs thumbs;

  @override
  State<SummaryPage> createState() => _SummaryPageState();
}

class _SummaryPageState extends State<SummaryPage> {
  int? _only;
  final _scroll = ScrollController();
  final _hourKeys = <int, GlobalKey>{};

  AppState get app => widget.app;

  @override
  void dispose() {
    widget.thumbs.cancelPending();
    _scroll.dispose();
    super.dispose();
  }

  String _recorded(int ch) {
    final secs = (app.recs[ch] ?? []).fold<int>(0, (t, r) => t + max(0, min(r.end, app.day + 86400) - max(r.start, app.day)));
    if (secs < 60) return 'sem gravação';
    final h = secs ~/ 3600, m = (secs % 3600) ~/ 60;
    return h > 0 ? '${h}h${m.toString().padLeft(2, '0')} gravadas' : '${m}min gravados';
  }

  void _day(int d) {
    _scroll.jumpTo(0);
    app.loadDay(d);
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: app,
      builder: (context, _) {
        final all = app.motions();
        final list = _only == null ? all : all.where((e) => e.channel == _only).toList();
        final byHour = <int, List<MotionEvent>>{};
        for (final e in list) {
          byHour.putIfAbsent((e.start - app.day) ~/ 3600, () => []).add(e);
        }
        final canNext = app.day + 86400 <= app.dvrNow();
        return Scaffold(
          backgroundColor: const Color(0xff101218),
          appBar: AppBar(
            backgroundColor: const Color(0xff101218),
            title: const Text('Resumo do dia'),
            actions: [
              IconButton(onPressed: () => _day(app.day - 86400), icon: const Icon(Icons.chevron_left), tooltip: 'Dia anterior'),
              Center(child: Text(fmtDay(app.day), style: const TextStyle(fontFeatures: [FontFeature.tabularFigures()]))),
              IconButton(onPressed: canNext ? () => _day(app.day + 86400) : null, icon: const Icon(Icons.chevron_right), tooltip: 'Próximo dia'),
            ],
          ),
          body: CustomScrollView(controller: _scroll, slivers: [
            SliverPadding(
              padding: const EdgeInsets.fromLTRB(12, 4, 12, 8),
              sliver: SliverToBoxAdapter(
                child: Wrap(spacing: 8, runSpacing: 8, children: [
                  for (final ch in app.shown)
                    FilterChip(
                      selected: _only == ch,
                      showCheckmark: false,
                      avatar: _Dot(colorOf(app, ch)),
                      label: Text('${app.chName(ch)} · ${all.where((e) => e.channel == ch).length} · ${_recorded(ch)}', style: const TextStyle(fontSize: 12)),
                      onSelected: (v) => setState(() => _only = v ? ch : null),
                    ),
                ]),
              ),
            ),
            SliverPadding(
              padding: const EdgeInsets.symmetric(horizontal: 12),
              sliver: SliverToBoxAdapter(child: _Hours(app: app, list: list, onHour: (h) {
                final ctx = _hourKeys[h]?.currentContext;
                if (ctx != null) Scrollable.ensureVisible(ctx, duration: const Duration(milliseconds: 300));
              })),
            ),
            if (list.isEmpty)
              SliverFillRemaining(
                hasScrollBody: false,
                child: Center(
                  child: Padding(
                    padding: const EdgeInsets.all(24),
                    child: Text(
                      app.recsLoading ? 'Buscando gravações…' : 'Nenhum movimento marcado neste dia. (Só aparecem as câmeras com a detecção de movimento ligada e com área marcada.)',
                      textAlign: TextAlign.center,
                      style: const TextStyle(color: Colors.white54),
                    ),
                  ),
                ),
              ),
            for (final h in byHour.keys) ...[
              SliverToBoxAdapter(
                child: Padding(
                  key: _hourKeys.putIfAbsent(h, GlobalKey.new),
                  padding: const EdgeInsets.fromLTRB(14, 14, 14, 6),
                  child: Text('${h.toString().padLeft(2, '0')}h · ${byHour[h]!.length} ${byHour[h]!.length == 1 ? 'movimento' : 'movimentos'}',
                      style: const TextStyle(fontWeight: FontWeight.w600)),
                ),
              ),
              SliverPadding(
                padding: const EdgeInsets.symmetric(horizontal: 12),
                sliver: SliverGrid(
                  gridDelegate: const SliverGridDelegateWithMaxCrossAxisExtent(maxCrossAxisExtent: 220, mainAxisSpacing: 8, crossAxisSpacing: 8, childAspectRatio: 1.25),
                  delegate: SliverChildBuilderDelegate(
                    (context, i) {
                      final e = byHour[h]![i];
                      return Material(
                        color: const Color(0x14ffffff),
                        borderRadius: BorderRadius.circular(10),
                        clipBehavior: Clip.antiAlias,
                        child: InkWell(
                          onTap: () => Navigator.pop(context, e),
                          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                            ThumbImage(thumbs: widget.thumbs, channel: e.channel, t: thumbTime(e), rotation: app.rotationOf(e.channel)),
                            Padding(
                              padding: const EdgeInsets.fromLTRB(8, 5, 8, 0),
                              child: Text(fmtHms(e.start), style: const TextStyle(fontFeatures: [FontFeature.tabularFigures()])),
                            ),
                            Padding(
                              padding: const EdgeInsets.fromLTRB(8, 1, 8, 0),
                              child: Row(children: [
                                _Dot(colorOf(app, e.channel)),
                                const SizedBox(width: 5),
                                Flexible(
                                  child: Text('${app.chName(e.channel)} · ${dur(max(1, e.end - e.start))}',
                                      overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 11, color: Colors.white60)),
                                ),
                              ]),
                            ),
                          ]),
                        ),
                      );
                    },
                    childCount: byHour[h]!.length,
                  ),
                ),
              ),
            ],
            const SliverToBoxAdapter(child: SizedBox(height: 24)),
          ]),
        );
      },
    );
  }
}

class _Hours extends StatelessWidget {
  const _Hours({required this.app, required this.list, required this.onHour});
  final AppState app;
  final List<MotionEvent> list;
  final void Function(int h) onHour;

  @override
  Widget build(BuildContext context) {
    final counts = List.generate(24, (_) => <int, int>{});
    for (final e in list) {
      final h = (e.start - app.day) ~/ 3600;
      if (h >= 0 && h < 24) counts[h][e.channel] = (counts[h][e.channel] ?? 0) + 1;
    }
    final maxN = max(1, counts.map((m) => m.values.fold(0, (a, b) => a + b)).reduce(max));
    return SizedBox(
      height: 70,
      child: Row(crossAxisAlignment: CrossAxisAlignment.end, children: [
        for (var h = 0; h < 24; h++)
          Expanded(
            child: GestureDetector(
              onTap: counts[h].isEmpty ? null : () => onHour(h),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 1),
                child: Column(mainAxisAlignment: MainAxisAlignment.end, children: [
                  Expanded(
                    child: Container(
                      decoration: BoxDecoration(color: const Color(0x0fffffff), borderRadius: BorderRadius.circular(3)),
                      alignment: Alignment.bottomCenter,
                      clipBehavior: Clip.hardEdge,
                      child: OverflowBox(alignment: Alignment.bottomCenter, maxHeight: double.infinity, child: Column(mainAxisSize: MainAxisSize.min, children: [
                        for (final ch in app.shown.reversed)
                          if ((counts[h][ch] ?? 0) > 0)
                            FractionallySizedBox(
                              widthFactor: 0.8,
                              child: Container(height: max(2.0, 50.0 * counts[h][ch]! / maxN), color: colorOf(app, ch)),
                            ),
                      ])),
                    ),
                  ),
                  SizedBox(
                    height: 13,
                    child: Text(h % 6 == 0 ? '${h.toString().padLeft(2, '0')}h' : '', style: const TextStyle(fontSize: 9, color: Colors.white54)),
                  ),
                ]),
              ),
            ),
          ),
      ]),
    );
  }
}
