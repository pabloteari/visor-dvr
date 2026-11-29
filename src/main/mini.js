'use strict';
// Mini janela flutuante: uma câmera ao vivo, sempre por cima dos outros programas.

const path = require('node:path');
const { BrowserWindow, screen } = require('electron');

const W = 400;
const H = 225;

// A posição salva só vale se ainda estiver visível em algum monitor.
function visibleBounds(b) {
  if (b && screen.getAllDisplays().some(({ workArea: a }) =>
    b.x < a.x + a.width - 40 && b.x + b.width > a.x + 40 && b.y >= a.y - 10 && b.y < a.y + a.height - 40)) return b;
  const a = screen.getPrimaryDisplay().workArea;
  return { x: a.x + a.width - W - 16, y: a.y + 16, width: W, height: H };
}

class MiniWindow {
  constructor({ getConfig, saveConfig }) {
    this.getConfig = getConfig;
    this.saveConfig = saveConfig;
    this.win = null;
  }

  open(channel) {
    const saved = this.getConfig().mini || {};
    const ch = channel || saved.channel || 1;
    this.remember({ channel: ch });
    if (this.win) {
      this.win.webContents.send('mini:channel', ch);
      this.win.show();
      return;
    }
    const mac = process.platform === 'darwin';
    const win = new BrowserWindow({
      ...visibleBounds(saved.bounds),
      minWidth: 240,
      minHeight: 135,
      frame: false,
      alwaysOnTop: true,
      fullscreenable: false,
      maximizable: false,
      minimizable: false,
      skipTaskbar: true,
      show: false,
      backgroundColor: '#000000',
      title: 'Visor DVR (mini)',
      ...(mac ? { type: 'panel' } : {}),
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    this.win = win;
    win.setAlwaysOnTop(true, 'floating');
    // Acompanha a troca de área de trabalho e aparece sobre apps em tela cheia.
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.setAspectRatio(16 / 9);
    win.loadFile(path.join(__dirname, '..', 'renderer', 'mini.html'), { query: { channel: String(ch) } });
    win.once('ready-to-show', () => win.showInactive());
    win.on('close', () => this.remember({ bounds: win.getBounds() }));
    win.on('closed', () => { this.win = null; });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
  }

  remember(patch) {
    const cfg = this.getConfig();
    cfg.mini = { ...cfg.mini, ...patch };
    try { this.saveConfig(cfg); } catch { /* sem permissão para salvar: ignora */ }
  }
}

module.exports = { MiniWindow };
