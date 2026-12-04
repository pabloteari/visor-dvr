'use strict';
// Acha o DVR na rede local quando o IP muda (o roteador dá outro endereço depois de uma queda).
// Cada DVR Dahua/Intelbras responde, sem senha, com um "realm" fixo ("Login to <código>").
// Procuramos esse realm nas redes locais do computador e confirmamos pelo número de série,
// já com usuário e senha. A senha só é usada com aparelhos que se identificam como DVR.
const http = require('node:http');
const os = require('node:os');
const { DahuaClient } = require('./dahua');

// Interfaces virtuais e VPNs ficam de fora (Docker, máquinas virtuais, VPN do trabalho etc.).
const SKIP_IF = /^(lo|docker|br-|veth|virbr|vmnet|vboxnet|tun|tap|wg|utun|tailscale|zt|vEthernet)/i;
const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);

// Pede uma página sem senha e devolve o realm do 401 (ou null se não for um DVR).
function probe(host, timeout = 900) {
  return new Promise((resolve) => {
    const req = http.get({ host, port: 80, path: '/cgi-bin/magicBox.cgi?action=getSystemInfo', timeout }, (res) => {
      res.resume();
      const m = /^Digest .*realm="([^"]*)"/i.exec(res.headers['www-authenticate'] || '');
      resolve(res.statusCode === 401 && m ? m[1] : null);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

// Endereços das redes /24 do computador (Wi-Fi e cabo), começando pelos vizinhos do IP antigo.
function candidates(lastHost) {
  const nets = new Set();
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (SKIP_IF.test(name)) continue;
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal && isPrivate(a.address)) nets.add(a.address.split('.').slice(0, 3).join('.'));
    }
  }
  const mine = new Set(Object.values(os.networkInterfaces()).flat().map((a) => a?.address));
  const out = [];
  for (const net of nets) for (let i = 1; i < 255; i++) if (!mine.has(`${net}.${i}`)) out.push(`${net}.${i}`);
  const last = Number(String(lastHost || '').split('.')[3]);
  if (Number.isFinite(last)) out.sort((a, b) => Math.abs(+a.split('.')[3] - last) - Math.abs(+b.split('.')[3] - last));
  return out;
}

async function pool(items, size, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (i < items.length) await fn(items[i++]); }));
}

// Confirma com usuário e senha e lê o número de série.
async function identify(host, user, pass) {
  try {
    const kv = await new DahuaClient({ host, user, pass }).systemInfo();
    return kv.serialNumber || null;
  } catch { return null; }
}

// Procura o DVR. id = { realm, serial } guardado da última conexão (pode faltar em configurações antigas).
// Devolve { host, realm, serial } ou null.
async function findDvr({ id = {}, lastHost, user, pass }) {
  const found = [];
  await pool(candidates(lastHost), 64, async (host) => {
    const realm = await probe(host);
    if (realm) found.push({ host, realm });
  });
  // Primeiro os que têm o mesmo realm; se nenhum (ex.: firmware atualizado), qualquer DVR Dahua.
  const same = found.filter((f) => id.realm && f.realm === id.realm);
  const others = found.filter((f) => !same.includes(f) && /^Login to /.test(f.realm));
  for (const f of [...same, ...others]) {
    const serial = await identify(f.host, user, pass);
    if (!serial) continue; // senha não bate: é outro aparelho
    if (id.serial && serial !== id.serial) continue;
    return { host: f.host, realm: f.realm, serial };
  }
  return null;
}

module.exports = { findDvr, probe };
