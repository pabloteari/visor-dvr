// Configurações: conexão com o DVR, câmeras da grade (quais, ordem e giro) e qualidade.

import 'package:material_ui/material_ui.dart';

import '../dvr/dahua.dart';
import '../dvr/discovery.dart';
import '../state.dart';

class SettingsPage extends StatefulWidget {
  const SettingsPage({super.key, required this.app, this.first = false});
  final AppState app;
  final bool first; // primeira vez: sem DVR configurado

  @override
  State<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends State<SettingsPage> {
  late final _host = TextEditingController(text: widget.app.host);
  late final _user = TextEditingController(text: widget.app.user);
  final _pass = TextEditingController();
  String? _msg;
  bool _err = false;
  bool _busy = false;
  late List<int> _order;
  late Set<int> _hidden;
  bool _layoutChanged = false;

  AppState get app => widget.app;

  @override
  void initState() {
    super.initState();
    final all = app.channels.map((c) => c.channel).toList();
    final shown = app.shown;
    _order = [...shown, ...all.where((c) => !shown.contains(c))];
    _hidden = all.where((c) => !shown.contains(c)).toSet();
    if (widget.first && app.host.isEmpty) _autoFind();
  }

  @override
  void dispose() {
    _host.dispose();
    _user.dispose();
    _pass.dispose();
    super.dispose();
  }

  /// Primeira vez: acha o endereço sozinho, sem senha. Repete porque, no iPhone, a rede
  /// fica bloqueada até a pessoa responder à pergunta sobre a rede local.
  Future<void> _autoFind() async {
    _msg = 'Procurando o DVR na rede de casa…';
    bool stop() => !mounted || _busy || _host.text.trim().isNotEmpty;
    for (var n = 0; n < 8; n++) {
      final l = await scanDvrs();
      if (stop()) return;
      if (l.isNotEmpty) { _showFound(l); return; }
      await Future<void>.delayed(const Duration(seconds: 2));
      if (stop()) return;
    }
    _say(_notFound, err: true);
  }

  static const _notFound = 'Nenhum DVR encontrado. Confira se o celular está no Wi-Fi de casa e, no iPhone, '
      'se o Visor DVR está ligado em Ajustes > Privacidade e Segurança > Rede Local.';

  void _showFound(List<String> l) {
    if (l.length == 1) {
      _host.text = l.first;
      _say('DVR encontrado em ${l.first}.${app.pass.isEmpty && _pass.text.isEmpty ? ' Agora digite a senha.' : ''}');
    } else {
      _say('Encontrei ${l.length} DVRs: ${l.join(', ')}. Digite a senha e toque em Procurar na rede para eu achar o seu.');
    }
  }

  void _say(String m, {bool err = false}) => setState(() { _msg = m; _err = err; });

  Future<void> _find() async {
    final pass = _pass.text.isNotEmpty ? _pass.text : app.pass;
    setState(() => _busy = true);
    _say('Procurando o DVR na rede de casa…');
    if (pass.isEmpty) {
      final l = await scanDvrs();
      if (!mounted) return;
      setState(() => _busy = false);
      l.isEmpty ? _say(_notFound, err: true) : _showFound(l);
      return;
    }
    final f = await findDvr(realm: app.realm, serial: app.serial, lastHost: _host.text, user: _user.text.trim(), pass: pass);
    if (!mounted) return;
    setState(() => _busy = false);
    if (f == null) {
      _say('Nenhum DVR encontrado. Confira a senha, se o celular está no Wi-Fi de casa e, no iPhone, a permissão de Rede Local.', err: true);
    } else {
      _host.text = f.host;
      _say('DVR encontrado em ${f.host}.');
    }
  }

  Future<void> _save() async {
    final h = _host.text.trim(), u = _user.text.trim(), p = _pass.text.isNotEmpty ? _pass.text : app.pass;
    if (!RegExp(r'^[a-zA-Z0-9.-]{1,253}$').hasMatch(h)) { _say('Endereço inválido.', err: true); return; }
    if (p.isEmpty) { _say('Digite a senha.', err: true); return; }
    setState(() => _busy = true);
    _say('Testando a conexão…');
    final c = DahuaClient(host: h, user: u, pass: p);
    try {
      final info = await c.deviceInfo();
      await app.saveConnection(h, u, _pass.text);
      if (!mounted) return;
      _say('Conectado: ${info.type} (${info.channels.length} câmeras).');
      Navigator.pop(context, true);
    } catch (e) {
      _say('$e', err: true);
    } finally {
      c.close();
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return PopScope(
      canPop: !widget.first || app.configured,
      onPopInvokedWithResult: (didPop, _) {
        if (didPop && _layoutChanged) app.setLayout(_order, _hidden);
      },
      child: Scaffold(
        backgroundColor: const Color(0xff101218),
        appBar: AppBar(backgroundColor: const Color(0xff101218), title: Text(widget.first ? 'Conectar ao DVR' : 'Configurações'),
            automaticallyImplyLeading: !widget.first || app.configured),
        body: ListView(padding: const EdgeInsets.all(16), children: [
          const _Head('DVR'),
          TextField(controller: _host, decoration: const InputDecoration(labelText: 'Endereço (IP)', hintText: '192.168.0.10'), keyboardType: TextInputType.url),
          TextField(controller: _user, decoration: const InputDecoration(labelText: 'Usuário'), autocorrect: false),
          TextField(
            controller: _pass,
            obscureText: true,
            autocorrect: false,
            enableSuggestions: false,
            decoration: InputDecoration(labelText: 'Senha', hintText: app.pass.isNotEmpty ? '(senha salva, deixe em branco para manter)' : null),
          ),
          const SizedBox(height: 12),
          if (_msg != null) Text(_msg!, style: TextStyle(color: _err ? const Color(0xffff6961) : Colors.white70)),
          const SizedBox(height: 8),
          Row(children: [
            OutlinedButton.icon(onPressed: _busy ? null : _find, icon: const Icon(Icons.wifi_find), label: const Text('Procurar na rede')),
            const Spacer(),
            FilledButton(onPressed: _busy ? null : _save, child: const Text('Testar e salvar')),
          ]),
          const Padding(
            padding: EdgeInsets.only(top: 6),
            child: Text('O celular fala direto com o DVR. Funciona no Wi-Fi de casa. A senha fica guardada no cofre do aparelho.',
                style: TextStyle(fontSize: 12, color: Colors.white54)),
          ),
          if (app.channels.isNotEmpty) ...[
            const _Head('Grade ao vivo'),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Qualidade leve na grade'),
              subtitle: const Text('Gasta bem menos rede e bateria. Ao tocar numa câmera, ela abre em alta qualidade.', style: TextStyle(fontSize: 12)),
              value: app.liteGrid,
              onChanged: (v) => setState(() => app.setLiteGrid(v)),
            ),
            Row(children: [
              const Expanded(child: _Head('Câmeras')),
              TextButton(
                onPressed: () async {
                  await app.resetLayout();
                  if (!mounted) return;
                  setState(() {
                    final all = app.channels.map((c) => c.channel).toList();
                    final shown = app.shown;
                    _order = [...shown, ...all.where((c) => !shown.contains(c))];
                    _hidden = all.where((c) => !shown.contains(c)).toSet();
                    _layoutChanged = false;
                  });
                },
                child: const Text('Padrão'),
              ),
            ]),
            const Text('Marque as que aparecem na grade. Segure e arraste para mudar a ordem. O giro vale para fotos e recortes.',
                style: TextStyle(fontSize: 12, color: Colors.white54)),
            ReorderableListView(
              shrinkWrap: true,
              physics: const NeverScrollableScrollPhysics(),
              buildDefaultDragHandles: false,
              onReorderItem: (a, b) => setState(() {
                _order.insert(b, _order.removeAt(a));
                _layoutChanged = true;
              }),
              children: [
                for (var i = 0; i < _order.length; i++)
                  ListTile(
                    key: ValueKey(_order[i]),
                    contentPadding: EdgeInsets.zero,
                    leading: Checkbox(
                      value: !_hidden.contains(_order[i]),
                      onChanged: (v) => setState(() {
                        if (v == true) {
                          _hidden.remove(_order[i]);
                        } else if (_hidden.length < _order.length - 1) {
                          _hidden.add(_order[i]);
                        }
                        _layoutChanged = true;
                      }),
                    ),
                    title: Text('${_order[i]}. ${app.chName(_order[i])}'),
                    subtitle: app.hasRecordings(_order[i]) ? null : const Text('sem gravação, só ao vivo', style: TextStyle(fontSize: 12)),
                    trailing: Row(mainAxisSize: MainAxisSize.min, children: [
                      TextButton.icon(
                        onPressed: () => setState(() => app.setRotation(_order[i], (app.rotationOf(_order[i]) + 90) % 360)),
                        icon: const Icon(Icons.rotate_right, size: 18),
                        label: Text('${app.rotationOf(_order[i])}°'),
                      ),
                      ReorderableDragStartListener(index: i, child: const Padding(padding: EdgeInsets.all(8), child: Icon(Icons.drag_handle))),
                    ]),
                  ),
              ],
            ),
          ],
        ]),
      ),
    );
  }
}

class _Head extends StatelessWidget {
  const _Head(this.text);
  final String text;
  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(top: 18, bottom: 6),
        child: Text(text.toUpperCase(), style: const TextStyle(fontSize: 12, letterSpacing: .6, color: Colors.white54, fontWeight: FontWeight.w600)),
      );
}
