'use strict';
// "Abrir ao iniciar o computador". Nos três sistemas o app é aberto com --hidden,
// para ficar só no ícone da barra (sem janela e sem conectar as câmeras).
//   Mac: LaunchAgent do usuário (o item de início comum não aceita argumentos).
//   Linux: ~/.config/autostart. Windows: chave de início do registro (via Electron).

const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const HIDDEN = '--hidden';
const LABEL = 'br.local.visordvr';

const file = () => (process.platform === 'darwin'
  ? path.join(app.getPath('home'), 'Library', 'LaunchAgents', `${LABEL}.plist`)
  : path.join(app.getPath('appData'), 'autostart', 'visor-dvr.desktop'));

const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function content() {
  if (process.platform === 'darwin') {
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(process.execPath)}</string>
    <string>${HIDDEN}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
`;
  }
  // No AppImage, execPath aponta para uma pasta temporária: usa o próprio arquivo .AppImage.
  const exe = process.env.APPIMAGE || process.execPath;
  const sandbox = process.argv.includes('--no-sandbox') ? ' --no-sandbox' : '';
  return `[Desktop Entry]
Type=Application
Name=Visor DVR
Exec="${exe}"${sandbox} ${HIDDEN}
Icon=visor-dvr
Terminal=false
X-GNOME-Autostart-enabled=true
X-GNOME-Autostart-Delay=10
`;
}

// Só faz sentido no app instalado (em desenvolvimento o executável é o próprio Electron).
const supported = () => app.isPackaged;

function isEnabled() {
  if (process.platform === 'win32') return app.getLoginItemSettings({ args: [HIDDEN] }).openAtLogin;
  return fs.existsSync(file());
}

function setEnabled(on) {
  if (process.platform === 'win32') {
    app.setLoginItemSettings({ openAtLogin: on, args: [HIDDEN] });
  } else if (on) {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), content());
  } else {
    fs.rmSync(file(), { force: true });
  }
}

const startedHidden = () => process.argv.includes(HIDDEN);

module.exports = { supported, isEnabled, setEnabled, startedHidden };
