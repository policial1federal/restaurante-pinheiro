// Notificação de verdade no celular do entregador (Web Push), sem serviço pago.
// Chega mesmo com o app fechado e o celular bloqueado.
//
// Chaves (VAPID), configuradas uma vez como segredos da Cloudflare:
//   VAPID_PUBLICO  -> chave pública (o app usa para se inscrever)
//   VAPID_PRIVADO  -> chave privada (só a API conhece; assina os avisos)
// Criptografia do aviso: padrão "aes128gcm" (RFC 8291 e RFC 8188).

const enc = new TextEncoder();

function b64url(bytes) {
  let s = '';
  new Uint8Array(bytes).forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function deB64url(txt) {
  const s = atob(String(txt).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(txt).length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}
function juntar(...partes) {
  const total = partes.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let i = 0;
  partes.forEach((p) => { out.set(p, i); i += p.length; });
  return out;
}
async function hmac(chave, dados) {
  const k = await crypto.subtle.importKey('raw', chave, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, dados));
}

// Assinatura VAPID: diz ao serviço de push (Google, Apple, Mozilla) que o aviso vem do restaurante
async function cabecalhoVapid(env, endpoint) {
  const pub = deB64url(env.VAPID_PUBLICO);
  const chave = await crypto.subtle.importKey('jwk', {
    kty: 'EC', crv: 'P-256', d: env.VAPID_PRIVADO, x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33, 65)), ext: true
  }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const cab = b64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const corpo = b64url(enc.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: 'https://restaurante-pinheiro.pages.dev'
  })));
  const assinatura = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, chave, enc.encode(cab + '.' + corpo));
  return 'vapid t=' + cab + '.' + corpo + '.' + b64url(assinatura) + ', k=' + env.VAPID_PUBLICO;
}

// Criptografa o aviso só para aquele celular (ninguém no caminho consegue ler)
async function criptografar(inscricao, texto) {
  const uaPub = deB64url(inscricao.p256dh);
  const segredo = deB64url(inscricao.auth);
  const efemera = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', efemera.publicKey));
  const uaChave = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaChave }, efemera.privateKey, 256));

  const prkChave = await hmac(segredo, ecdh);
  const ikm = await hmac(prkChave, juntar(enc.encode('WebPush: info\0'), uaPub, asPub, new Uint8Array([1])));
  const sal = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(sal, ikm);
  const cek = (await hmac(prk, enc.encode('Content-Encoding: aes128gcm\0\x01'))).slice(0, 16);
  const nonce = (await hmac(prk, enc.encode('Content-Encoding: nonce\0\x01'))).slice(0, 12);

  const chaveAes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const claro = juntar(enc.encode(texto), new Uint8Array([2])); // 2 = último (e único) bloco
  const cifrado = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, chaveAes, claro));

  const rs = new Uint8Array([0, 0, 16, 0]); // tamanho do bloco: 4096
  return juntar(sal, rs, new Uint8Array([asPub.length]), asPub, cifrado);
}

// Manda um aviso para um celular. Devolve o código HTTP do serviço de push (201 = entregue ao serviço).
export async function enviarPush(env, inscricao, aviso) {
  const corpo = await criptografar(inscricao, JSON.stringify(aviso));
  const r = await fetch(inscricao.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await cabecalhoVapid(env, inscricao.endpoint),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '3600',
      Urgency: 'high'
    },
    body: corpo
  });
  return r.status;
}

// Avisa todos os celulares de um entregador. Inscrições que expiraram (404/410) são apagadas.
export async function avisarEntregador(env, entregadorId, aviso) {
  if (!env.VAPID_PUBLICO || !env.VAPID_PRIVADO) return { enviados: 0, erro: 'chaves de aviso não configuradas' };
  const r = await env.DB.prepare('SELECT id, endpoint, p256dh, auth FROM push_inscricoes WHERE entregador_id = ?').bind(entregadorId).all();
  let enviados = 0;
  await Promise.all(r.results.map(async (i) => {
    try {
      const st = await enviarPush(env, i, aviso);
      if (st === 404 || st === 410) await env.DB.prepare('DELETE FROM push_inscricoes WHERE id = ?').bind(i.id).run();
      else if (st >= 200 && st < 300) enviados++;
    } catch (e) { /* um celular com problema não atrapalha os outros */ }
  }));
  return { enviados, celulares: r.results.length };
}
