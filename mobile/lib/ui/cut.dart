// Recorte: baixa o intervalo do DVR, converte para MP4 no próprio celular (sem recodificar)
// e salva na galeria, no álbum "Visor DVR". Depois dá para compartilhar.

import 'dart:io';
import 'dart:math';

import 'package:gal/gal.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';
import 'package:share_plus/share_plus.dart';

import '../dvr/dahua.dart';
import '../dvr/mp4.dart';
import '../dvr/time.dart';
import '../state.dart';

const maxCut = 3600;

String _safe(String s) {
  const from = 'áàâãäéèêëíìîïóòôõöúùûüçÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇ';
  const to = 'aaaaaeeeeiiiiooooouuuucAAAAAEEEEIIIIOOOOOUUUUC';
  final b = StringBuffer();
  for (final ch in s.split('')) {
    final i = from.indexOf(ch);
    b.write(i >= 0 ? to[i] : ch);
  }
  return b.toString().replaceAll(RegExp(r'[^\w.-]+'), '_').replaceAll(RegExp(r'^_+|_+$'), '');
}

/// Baixa e converte um recorte. Devolve o caminho do MP4.
Future<String> exportClip(AppState app, int ch, int a, int b, void Function(int bytes) onBytes) async {
  final dir = await getTemporaryDirectory();
  final stamp = fromSec(a).replaceAll(':', '-').replaceAll(' ', '_');
  final out = '${dir.path}/${_safe(app.chName(ch))}_${stamp}_a_${fromSec(b).substring(11).replaceAll(':', '-')}.mp4';
  final res = await app.client.openClip(ch, a, b);
  final r = await davToMp4(res, out, rotation: app.rotationOf(ch), to: b.toDouble(), onBytes: onBytes);
  abortResponse(res);
  if (r == null) throw DvrError('não há gravação nesse intervalo');
  return out;
}

class CutSheet extends StatefulWidget {
  const CutSheet({super.key, required this.app, required this.start, required this.end, required this.channels, required this.position});
  final AppState app;
  final int start;
  final int end;
  final List<int> channels; // pré-marcadas
  final double Function() position;

  @override
  State<CutSheet> createState() => _CutSheetState();
}

class _CutSheetState extends State<CutSheet> {
  late int _a = widget.start;
  late int _b = widget.end;
  late final Set<int> _cams = widget.channels.toSet();
  final _status = <int, String>{};
  final _files = <String>[];
  bool _busy = false;

  AppState get app => widget.app;

  @override
  void dispose() {
    // os arquivos já foram para a galeria: tira as cópias temporárias
    for (final f in _files) {
      File(f).delete().catchError((_) => File(f));
    }
    super.dispose();
  }

  Future<void> _run() async {
    if (_b <= _a) return;
    setState(() { _busy = true; _status.clear(); });
    if (!await Gal.hasPermission(toAlbum: true)) await Gal.requestPermission(toAlbum: true);
    for (final ch in app.shown.where(_cams.contains)) {
      setState(() => _status[ch] = 'baixando…');
      try {
        final f = await exportClip(app, ch, _a, _b, (n) {
          if (mounted) setState(() => _status[ch] = 'baixando ${(n / 1048576).toStringAsFixed(1)} MB…');
        });
        await Gal.putVideo(f, album: 'Visor DVR');
        _files.add(f);
        if (mounted) setState(() => _status[ch] = 'salvo na galeria');
      } catch (e) {
        if (mounted) setState(() => _status[ch] = 'erro: $e');
      }
    }
    if (mounted) setState(() => _busy = false);
  }

  Widget _edge(String label, int v, void Function(int) set) => Row(children: [
        SizedBox(width: 44, child: Text(label, style: const TextStyle(color: Colors.white60))),
        IconButton(onPressed: _busy ? null : () => setState(() => set(v - 10)), icon: const Icon(Icons.replay_10), tooltip: '−10 s'),
        Expanded(child: Text(fmtBr(v), textAlign: TextAlign.center, style: const TextStyle(fontFeatures: [FontFeature.tabularFigures()]))),
        IconButton(onPressed: _busy ? null : () => setState(() => set(v + 10)), icon: const Icon(Icons.forward_10), tooltip: '+10 s'),
        TextButton(onPressed: _busy ? null : () => setState(() => set(widget.position().floor())), child: const Text('atual')),
      ]);

  @override
  Widget build(BuildContext context) {
    final len = _b - _a;
    final bad = len <= 0 ? 'O fim está antes do início.' : len > maxCut ? 'No celular, no máximo 1 hora por recorte.' : null;
    return SafeArea(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            const Text('Recorte', style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
            const Spacer(),
            Text(len > 0 ? dur(len) : '', style: const TextStyle(color: Colors.white60)),
          ]),
          const SizedBox(height: 4),
          _edge('Início', _a, (v) => _a = v),
          _edge('Fim', _b, (v) => _b = v),
          const Text('Dica: segure e arraste na linha do tempo para escolher o intervalo.', style: TextStyle(fontSize: 12, color: Colors.white54)),
          const SizedBox(height: 8),
          Wrap(spacing: 8, children: [
            for (final ch in app.shown)
              FilterChip(
                label: Text(app.chName(ch)),
                selected: _cams.contains(ch),
                onSelected: _busy ? null : (v) => setState(() => v ? _cams.add(ch) : _cams.remove(ch)),
              ),
          ]),
          for (final e in _status.entries)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text('${app.chName(e.key)}: ${e.value}',
                  style: TextStyle(fontSize: 12, color: e.value.startsWith('erro') ? const Color(0xffff6961) : e.value.startsWith('salvo') ? const Color(0xff30d158) : Colors.white70)),
            ),
          if (bad != null) Padding(padding: const EdgeInsets.only(top: 6), child: Text(bad, style: const TextStyle(color: Color(0xffff6961)))),
          const SizedBox(height: 10),
          Row(children: [
            const Expanded(
              child: Text('MP4 original (H.265), sem perda. Toca na galeria e no WhatsApp dos aparelhos atuais.',
                  style: TextStyle(fontSize: 11, color: Colors.white54)),
            ),
            if (_files.isNotEmpty && !_busy)
              TextButton.icon(
                onPressed: () => SharePlus.instance.share(ShareParams(files: [for (final f in _files) XFile(f, mimeType: 'video/mp4')])),
                icon: const Icon(Icons.share, size: 18),
                label: const Text('Compartilhar'),
              ),
            const SizedBox(width: 6),
            FilledButton(
              onPressed: _busy || bad != null || _cams.isEmpty ? null : _run,
              child: _busy ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)) : const Text('Salvar'),
            ),
          ]),
          SizedBox(height: max(0, MediaQuery.of(context).viewInsets.bottom)),
        ]),
      ),
    );
  }
}
