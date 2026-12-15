// Linha do tempo do dia: uma faixa por câmera, movimento em vermelho e a posição atual.
// Toque: vai para o horário. Arrastar: anda no tempo (com zoom). Pinça: zoom.
// Segurar e arrastar: escolhe o intervalo do recorte.

import 'dart:math';

import 'package:material_ui/material_ui.dart';

import '../dvr/dahua.dart';
import '../dvr/time.dart';

const tlColors = [
  Color(0xff30d158), Color(0xffffd60a), Color(0xff64d2ff), Color(0xffff9f0a),
  Color(0xffbf5af2), Color(0xffff6482), Color(0xffa4e65a), Color(0xff40c8c0),
];

class TimelineRow {
  TimelineRow(this.name, this.color, this.segs);
  final String name;
  final Color color;
  final List<Rec> segs;
}

class TimelineView extends StatefulWidget {
  const TimelineView({
    super.key,
    required this.day,
    required this.rows,
    required this.position,
    required this.now,
    required this.onSeek,
    this.selection,
    this.onSelect,
  });

  final int day;
  final List<TimelineRow> rows;
  final ValueNotifier<double> position;
  final double Function() now;
  final void Function(double t) onSeek;
  final (double, double)? selection;
  final void Function(double a, double b)? onSelect;

  @override
  State<TimelineView> createState() => TimelineViewState();
}

class TimelineViewState extends State<TimelineView> {
  double _start = 0; // início da janela visível (segundos desde o começo do dia)
  double _span = 86400;
  double _scaleStartSpan = 86400;
  double _focusT = 0;
  double? _selA;
  bool _selecting = false;

  @override
  void didUpdateWidget(TimelineView oldWidget) {
    final old = oldWidget;
    super.didUpdateWidget(old);
    if (old.day != widget.day) {
      _start = 0;
      _span = 86400;
    }
  }

  double _tAt(double x, double w) => widget.day + _start + (x / w) * _span;

  void _clamp() {
    _span = _span.clamp(300, 86400);
    _start = _start.clamp(0, 86400 - _span);
  }

  void showDay() => setState(() { _start = 0; _span = 86400; });

  /// Aproxima em torno da posição atual (botões + e −).
  void zoomBy(double f) {
    final pos = widget.position.value - widget.day;
    setState(() {
      final c = (pos >= 0 && pos <= 86400) ? pos : _start + _span / 2;
      _span *= f;
      _clamp();
      _start = c - _span / 2;
      _clamp();
    });
  }

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(builder: (context, box) {
      final w = box.maxWidth;
      return GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTapUp: (d) => widget.onSeek(_tAt(d.localPosition.dx, w)),
        onScaleStart: (d) {
          _scaleStartSpan = _span;
          _focusT = _start + (d.localFocalPoint.dx / w) * _span;
        },
        onScaleUpdate: (d) {
          if (_selecting) return;
          setState(() {
            if (d.pointerCount >= 2) {
              _span = _scaleStartSpan / d.horizontalScale.clamp(0.05, 20);
              _clamp();
              _start = _focusT - (d.localFocalPoint.dx / w) * _span;
            } else {
              _start -= d.focalPointDelta.dx / w * _span;
            }
            _clamp();
          });
        },
        onLongPressStart: (d) {
          _selecting = true;
          _selA = _tAt(d.localPosition.dx, w);
          widget.onSelect?.call(_selA!, _selA!);
        },
        onLongPressMoveUpdate: (d) {
          final b = _tAt(d.localPosition.dx, w);
          widget.onSelect?.call(min(_selA!, b), max(_selA!, b));
        },
        onLongPressEnd: (_) => _selecting = false,
        child: ValueListenableBuilder<double>(
          valueListenable: widget.position,
          builder: (context, pos, _) => CustomPaint(
            size: Size(w, box.maxHeight),
            painter: _Painter(
              day: widget.day, start: _start, span: _span, rows: widget.rows,
              pos: pos, now: widget.now(), sel: widget.selection,
            ),
          ),
        ),
      );
    });
  }
}

class _Painter extends CustomPainter {
  _Painter({required this.day, required this.start, required this.span, required this.rows, required this.pos, required this.now, this.sel});
  final int day;
  final double start, span, pos, now;
  final List<TimelineRow> rows;
  final (double, double)? sel;

  static const _ticks = [60, 300, 600, 900, 1800, 3600, 7200, 10800];

  @override
  void paint(Canvas canvas, Size size) {
    final w = size.width;
    double x(num t) => (t - day - start) / span * w;
    const top = 16.0;
    final rowH = rows.isEmpty ? 10.0 : min(12.0, (size.height - top - 2) / rows.length);
    final grid = Paint()..color = const Color(0x14ffffff);
    // marcas de hora
    final step = _ticks.firstWhere((s) => span / s <= 7, orElse: () => 10800);
    final tp = TextPainter(textDirection: TextDirection.ltr);
    for (var t = (start ~/ step) * step; t <= start + span; t += step) {
      final xx = x(day + t);
      if (xx < 0) continue;
      canvas.drawRect(Rect.fromLTWH(xx, top - 2, 1, size.height - top + 2), grid);
      tp.text = TextSpan(text: fmtHm(day + t), style: const TextStyle(fontSize: 9.5, color: Color(0x99ebebf5)));
      tp.layout();
      if (xx + tp.width < w) tp.paint(canvas, Offset(xx + 2, 0));
    }
    // futuro (ainda não gravado)
    if (now < day + 86400) {
      final nx = max(0.0, x(now));
      canvas.drawRect(Rect.fromLTWH(nx, top, w - nx, size.height - top), Paint()..color = const Color(0x0affffff));
    }
    for (var i = 0; i < rows.length; i++) {
      final y = top + i * rowH + 1;
      final r = rows[i];
      canvas.drawRRect(RRect.fromRectAndRadius(Rect.fromLTWH(0, y, w, rowH - 3), const Radius.circular(3)), Paint()..color = const Color(0x0dffffff));
      final p = Paint()..color = r.color.withValues(alpha: 0.75);
      final m = Paint()..color = const Color(0xffff453a);
      for (final s in r.segs) {
        final a = max(0.0, x(s.start)), b = min(w, x(s.end));
        if (b < 0 || a > w || b - a <= 0) continue;
        canvas.drawRect(Rect.fromLTRB(a, y, max(a + 1, b), y + rowH - 3), s.motion ? m : p);
      }
    }
    if (sel != null) {
      final a = x(sel!.$1), b = x(sel!.$2);
      canvas.drawRect(Rect.fromLTRB(a, top - 2, max(a + 2, b), size.height), Paint()..color = const Color(0x400a84ff));
      final edge = Paint()..color = const Color(0xff0a84ff)..strokeWidth = 1.5;
      canvas.drawLine(Offset(a, top - 2), Offset(a, size.height), edge);
      canvas.drawLine(Offset(b, top - 2), Offset(b, size.height), edge);
    }
    final px = x(pos);
    if (px >= 0 && px <= w) {
      final ph = Paint()..color = Colors.white..strokeWidth = 2;
      canvas.drawLine(Offset(px, top - 3), Offset(px, size.height), ph);
      canvas.drawCircle(Offset(px, top - 3), 3.5, ph);
    }
  }

  @override
  bool shouldRepaint(_Painter o) =>
      o.pos != pos || o.start != start || o.span != span || o.rows != rows || o.sel != sel || o.day != day || o.now ~/ 30 != now ~/ 30;
}
