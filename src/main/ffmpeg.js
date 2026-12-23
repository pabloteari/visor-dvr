'use strict';
const ffmpegStatic = require('ffmpeg-static');

// No app empacotado o binário fica fora do .asar (ver "asarUnpack" no package.json).
const FFMPEG = ffmpegStatic.replace('app.asar', 'app.asar.unpacked');

// Entrada RTSP sem expor a senha: a linha de comando é visível para outros programas do computador,
// então o endereço (que leva a senha) vai pela entrada padrão, numa lista "ffconcat" de um item.
// Devolve { args, stdin }: `stdin` é o texto a escrever na entrada padrão do ffmpeg.
function rtspInput(url, { nobuffer = false } = {}) {
  if (/[\r\n]/.test(url)) throw new Error('Endereço do DVR inválido.');
  const flags = '+genpts+discardcorrupt' + (nobuffer ? '+nobuffer' : '');
  return {
    args: ['-protocol_whitelist', 'pipe,rtsp,rtp,tcp,udp', '-fflags', flags, '-f', 'concat', '-safe', '0', '-i', 'pipe:0'],
    stdin: `ffconcat version 1.0\nfile '${url.replace(/'/g, '%27')}'\noption rtsp_transport tcp\noption fflags ${flags}\n`,
  };
}

// Tira usuário e senha de endereços nas mensagens do ffmpeg.
const redact = (text) => text.replace(/(rtsp:\/\/)[^\s/]*@/gi, '$1');

module.exports = { FFMPEG, rtspInput, redact };
