// Visor DVR para celular: fala direto com o DVR Intelbras/Dahua da rede de casa.

import 'package:material_ui/material_ui.dart';
import 'package:media_kit/media_kit.dart';

import 'state.dart';
import 'ui/home.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  MediaKit.ensureInitialized();
  setupSystemUi();
  final app = AppState();
  await app.load();
  runApp(VisorApp(app: app));
}

class VisorApp extends StatelessWidget {
  const VisorApp({super.key, required this.app});
  final AppState app;

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Visor DVR',
      debugShowCheckedModeBanner: false,
      themeMode: ThemeMode.dark,
      darkTheme: ThemeData(
        brightness: Brightness.dark,
        colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xff0a84ff), brightness: Brightness.dark),
        scaffoldBackgroundColor: const Color(0xff101218),
        useMaterial3: true,
      ),
      home: HomePage(app: app),
    );
  }
}
