// Gestão do Restaurante Pinheiro: pedidos, fiado, clientes, empresas, pagamentos e lembretes.
//
// Público (o site usa):
//   POST /pedidos           -> o site registra o pedido que o cliente montou
//   GET  /cardapio-dia      -> o que acabou hoje (o site desativa esses itens)
//
// Só com usuário e senha do admin:
//   GET   /gestao/dados             -> tudo que a página de gestão precisa
//   POST  /gestao/clientes          -> cadastra cliente (pelo WhatsApp e/ou CPF)
//   PATCH /gestao/clientes/<id>     -> muda fiado, limite, acerto, autorização…
//   POST  /gestao/empresas          -> cadastra empresa
//   PATCH /gestao/empresas/<id>
//   POST  /gestao/pedidos           -> pedido anotado pelo gerente (telefone, balcão…)
//   PATCH /gestao/pedidos/<id>      -> status da cozinha, forma de pagamento, confirmar, cancelar
//   POST  /gestao/pagamentos        -> recebi (quita os almoços mais antigos primeiro)
//   POST  /gestao/lembretes         -> registra um lembrete enviado
//   PUT   /gestao/cardapio-dia      -> o que acabou hoje e quantos receberam o cardápio
//   POST  /gestao/entregadores      -> cadastra entregador (devolve o código de acesso UMA vez)
//   PATCH /gestao/entregadores/<id> -> ativa/desativa ou gera código novo
//   DELETE /gestao/entregadores/<id> -> exclui (o histórico das entregas dele continua guardado)
//
// App do entregador (WhatsApp + código de 6 números no cabeçalho "Authorization: Entregador <base64>"):
//   POST  /entregador/entrar               -> confere o acesso
//   GET   /entregador/pedidos              -> as entregas dele de hoje
//   POST  /entregador/pedidos/<id>/entregue -> marca entregue (e, se ele cobrou, registra o pagamento)
//   POST  /entregador/avisos               -> inscreve este celular para receber notificação de entrega nova
//   DELETE /entregador/avisos              -> desliga a notificação neste celular
//   POST  /entregador/avisos/teste         -> manda uma notificação de teste para ele mesmo
//
// Dinheiro sempre em centavos. Horário de Recife (UTC-3, sem horário de verão).

import { avisarEntregador } from './push.js';

const FUSO_MS = 3 * 60 * 60 * 1000;
const FORMAS_NA_HORA = ['pix', 'cartao', 'dinheiro'];
const FORMAS = FORMAS_NA_HORA.concat(['fiado', 'empresa']);
const CANAIS = ['site', 'telefone', 'whatsapp', 'balcao'];
const RECEBER = ['entrega', 'retirada', 'local'];
const STATUS = ['novo', 'montando', 'pronto', 'saiu', 'entregue'];
const TONS = ['amigavel', 'prazo', 'ultimo'];

export function agoraLocal(ms = Date.now()) {
  const iso = new Date(ms - FUSO_MS).toISOString();
  return { data: iso.slice(0, 10), hora: iso.slice(11, 16), carimbo: iso.slice(0, 10) + ' ' + iso.slice(11, 16) };
}
function somaDias(data, n) {
  const d = new Date(data + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const diaDaSemana = (data) => new Date(data + 'T12:00:00Z').getUTCDay();

const soDigitos = (v) => String(v == null ? '' : v).replace(/\D/g, '');
const texto = (v, max = 120) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
export function cpfValido(v) {
  const d = soDigitos(v);
  if (d.length !== 11 || /^(\d)\1+$/.test(d)) return false;
  for (let t = 9; t < 11; t++) {
    let s = 0;
    for (let i = 0; i < t; i++) s += Number(d[i]) * (t + 1 - i);
    if (((s * 10) % 11) % 10 !== Number(d[t])) return false;
  }
  return true;
}
// WhatsApp guardado só com números, com DDD (10 ou 11 dígitos); tira o 55 do Brasil se vier
function telefoneLimpo(v) {
  let d = soDigitos(v);
  if (d.length > 11 && d.startsWith('55')) d = d.slice(2);
  return d.length === 10 || d.length === 11 ? d : '';
}
const centavos = (reais) => Math.round(Number(reais) * 100);
const listaTexto = (v, maxItens = 20, maxTam = 80) => (Array.isArray(v) ? v : []).slice(0, maxItens).map((x) => texto(x, maxTam)).filter(Boolean);

async function lerJSON(request, max = 20000) {
  const corpo = await request.text();
  if (corpo.length > max) return { erro: 'Dados grandes demais.' };
  try {
    const dados = JSON.parse(corpo);
    if (!dados || typeof dados !== 'object' || Array.isArray(dados)) return { erro: 'Formato inválido.' };
    return { dados };
  } catch { return { erro: 'Os dados enviados não são um JSON válido.' }; }
}

async function hashCurto(valor) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(valor));
  return Array.from(new Uint8Array(b)).slice(0, 8).map((x) => x.toString(16).padStart(2, '0')).join('');
}

// Extras do site: sucos com sabor e tamanho viram um item por combinação (mesma regra do index.html)
function slug(s) { return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-'); }
function extrasDaConfig(config) {
  const lista = [];
  ((config && config.montador && config.montador.extras) || []).forEach((ex) => {
    if (ex.sabores) {
      const tamanhos = ex.tamanhos || [{ id: 'un', preco: ex.preco }];
      ex.sabores.forEach((s) => tamanhos.forEach((t) => lista.push({ id: ex.id + '-' + slug(s) + '-' + t.id, preco: Number(t.preco) || 0 })));
    } else lista.push({ id: ex.id, preco: Number(ex.preco) || 0 });
  });
  return lista;
}

// Valor do pedido calculado com os preços guardados (não confia no total que veio do navegador)
function calcularValor(config, itens, receber, totalInformado) {
  const m = config && config.montador;
  const tam = m && (m.tamanhos || []).find((t) => t.id === itens.tamanhoId);
  if (!tam) return centavos(totalInformado) || 0;
  const precos = extrasDaConfig(config);
  let total = centavos(tam.preco) * itens.qtd;
  for (const e of itens.extras) {
    const ref = precos.find((p) => p.id === e.id);
    total += centavos(ref ? ref.preco : e.preco) * e.qtd;
  }
  if (receber === 'entrega') total += centavos(m.taxaEntrega || 0);
  return total;
}

function itensDoCorpo(p) {
  const extras = (Array.isArray(p.extras) ? p.extras : []).slice(0, 20).map((e) => ({
    id: texto(e && e.id, 60), nome: texto(e && e.nome, 80),
    qtd: Math.min(20, Math.max(1, Math.round(Number(e && e.qtd) || 1))),
    preco: Math.max(0, Math.min(500, Number(e && e.preco) || 0))
  })).filter((e) => e.nome);
  return {
    tamanhoId: texto(p.tamanhoId, 20),
    tamanho: texto(p.tamanho, 60),
    qtd: Math.min(20, Math.max(1, Math.round(Number(p.qtd) || 1))),
    misturas: listaTexto(p.misturas, 4),
    acomp: listaTexto(p.acomp, 12),
    verduras: listaTexto(p.verduras, 12),
    extras,
    obs: texto(p.obs, 400)
  };
}

async function proximoNumero(env, data) {
  const r = await env.DB.prepare('SELECT COALESCE(MAX(num), 0) + 1 AS n FROM pedidos WHERE data = ?').bind(data).first();
  return r.n;
}

async function carregarConfig(env) {
  const linha = await env.DB.prepare('SELECT dados FROM configuracao WHERE id = ?').bind('site').first();
  if (!linha) return null;
  try { return JSON.parse(linha.dados); } catch { return null; }
}

// Data do almoço: hoje, ou o próximo dia da semana escolhido no site (1 = segunda … 5 = sexta)
function dataDoAlmoco(hoje, dia) {
  const d = Number(dia);
  if (!(d >= 1 && d <= 5)) return hoje;
  for (let i = 0; i < 7; i++) { const x = somaDias(hoje, i); if (diaDaSemana(x) === d) return x; }
  return hoje;
}

/* ===================== PÚBLICO ===================== */

async function pedidoDoSite(request, env, json) {
  const { dados, erro } = await lerJSON(request);
  if (erro) return json({ erro }, 400);
  const c = dados.cliente || {};
  const p = dados.pedido || {};
  const nome = texto(c.nome, 80);
  const telefone = telefoneLimpo(c.telefone);
  const cpf = cpfValido(c.cpf) ? soDigitos(c.cpf) : '';
  if (!nome) return json({ erro: 'Falta o nome.' }, 400);
  if (!telefone) return json({ erro: 'Telefone inválido.' }, 400);
  const receber = RECEBER.includes(dados.receber) ? dados.receber : 'retirada';
  const pedirConta = dados.pagamento === 'conta';
  const forma = FORMAS_NA_HORA.includes(dados.pagamento) ? dados.pagamento : (pedirConta ? 'fiado' : 'pix');
  const itens = itensDoCorpo(p);
  if (!itens.misturas.length || !itens.tamanho) return json({ erro: 'Pedido incompleto.' }, 400);

  // Freio contra abuso: no máximo 6 pedidos do mesmo endereço de internet em 15 minutos
  const agora = agoraLocal();
  const ip = await hashCurto((request.headers.get('CF-Connecting-IP') || '') + '|pinheiro');
  const limiteTempo = agoraLocal(Date.now() - 15 * 60 * 1000).carimbo;
  const recentes = await env.DB.prepare("SELECT COUNT(*) AS n FROM pedidos WHERE ip_hash = ? AND canal = 'site' AND criado_em >= ?").bind(ip, limiteTempo).first();
  if (recentes.n >= 6) return json({ erro: 'Muitos pedidos seguidos. Tente de novo em alguns minutos.' }, 429);

  // Acha o cliente pelo CPF ou pelo WhatsApp; se não existir, cria o cadastro (sem fiado)
  let cli = null;
  if (cpf) cli = await env.DB.prepare('SELECT * FROM clientes WHERE cpf = ?').bind(cpf).first();
  if (!cli) cli = await env.DB.prepare('SELECT * FROM clientes WHERE telefone = ?').bind(telefone).first();
  const endereco = texto(c.endereco, 200);
  if (!cli) {
    const r = await env.DB.prepare('INSERT INTO clientes (nome, telefone, cpf, endereco, criado_em) VALUES (?, ?, ?, ?, ?)')
      .bind(nome, telefone, cpf, endereco, agora.carimbo).run();
    cli = { id: r.meta.last_row_id, fiado: 0, empresa_id: null, autorizado: 1 };
  }

  // "Anotar na conta": fica para o gerente confirmar, porque qualquer um pode digitar o número de outra pessoa
  let pagamento = forma, aviso = '', confirmar = 0;
  if (pedirConta) {
    confirmar = 1;
    if (cli.empresa_id && cli.autorizado) pagamento = 'empresa';
    else if (cli.empresa_id) { pagamento = 'fiado'; aviso = 'CPF bloqueado na conta da empresa'; }
    else if (!cli.fiado) aviso = 'Cliente sem fiado liberado';
  }

  const config = await carregarConfig(env);
  const valor = calcularValor(config, itens, receber, dados.total);
  if (!(valor > 0) || valor > 500000) return json({ erro: 'Valor do pedido inválido.' }, 400);
  const data = dataDoAlmoco(agora.data, p.dia);
  const num = await proximoNumero(env, data);
  await env.DB.prepare(
    'INSERT INTO pedidos (data, num, criado_em, cliente_id, nome, telefone, itens, canal, receber, endereco, pagamento, valor, pago, status, confirmar, aviso, ip_hash) ' +
    "VALUES (?, ?, ?, ?, ?, ?, ?, 'site', ?, ?, ?, ?, 0, 'novo', ?, ?, ?)"
  ).bind(data, num, agora.carimbo, cli.id, nome, telefone, JSON.stringify(itens), receber, endereco, pagamento, valor, confirmar, aviso, ip).run();
  return json({ ok: true, num, data });
}

async function cardapioDoDia(env, json) {
  const { data } = agoraLocal();
  const linha = await env.DB.prepare('SELECT acabou FROM cardapio_dia WHERE data = ?').bind(data).first();
  let acabou = [];
  try { acabou = linha ? JSON.parse(linha.acabou) : []; } catch { acabou = []; }
  return json({ data, acabou });
}

/* ===================== GESTÃO (admin) ===================== */

async function dados(env, json) {
  const agora = agoraLocal();
  const desde = somaDias(agora.data, -8);
  const desdeHist = somaDias(agora.data, -120);
  const [clientes, empresas, pedidos, pagamentos, lembretes, cardapio, entregadores, entregas] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM clientes ORDER BY nome'),
    env.DB.prepare('SELECT * FROM empresas ORDER BY nome'),
    env.DB.prepare('SELECT id, data, num, criado_em, cliente_id, nome, telefone, itens, canal, receber, endereco, pagamento, valor, pago, status, confirmar, aviso FROM pedidos WHERE cancelado = 0 AND (data >= ? OR pago < valor) ORDER BY criado_em').bind(desde),
    env.DB.prepare('SELECT * FROM pagamentos WHERE data >= ? ORDER BY criado_em').bind(desdeHist),
    env.DB.prepare('SELECT * FROM lembretes WHERE data >= ? ORDER BY criado_em').bind(desdeHist),
    env.DB.prepare('SELECT * FROM cardapio_dia WHERE data = ?').bind(agora.data),
    env.DB.prepare('SELECT id, nome, telefone, ativo, criado_em FROM entregadores ORDER BY ativo DESC, nome'),
    env.DB.prepare('SELECT e.* FROM entregas e JOIN pedidos p ON p.id = e.pedido_id WHERE p.data >= ?').bind(desde)
  ]);
  const card = cardapio.results[0];
  return json({
    agora,
    clientes: clientes.results,
    empresas: empresas.results,
    pedidos: pedidos.results.map((p) => { let itens = {}; try { itens = JSON.parse(p.itens); } catch { /* pedido antigo sem itens */ } return Object.assign({}, p, { itens }); }),
    pagamentos: pagamentos.results,
    lembretes: lembretes.results,
    entregadores: entregadores.results,
    entregas: entregas.results,
    cardapio: card ? { acabou: JSON.parse(card.acabou || '[]'), enviados: card.enviados, enviado_em: card.enviado_em } : { acabou: [], enviados: 0, enviado_em: '' }
  });
}

// Confere se o WhatsApp ou o CPF já pertence a outro cadastro
async function duplicado(env, telefone, cpf, ignorarId) {
  if (cpf) {
    const r = await env.DB.prepare('SELECT id, nome FROM clientes WHERE cpf = ? AND id <> ?').bind(cpf, ignorarId || 0).first();
    if (r) return 'Já existe cadastro com esse CPF: ' + r.nome + '.';
  }
  if (telefone) {
    const r = await env.DB.prepare('SELECT id, nome FROM clientes WHERE telefone = ? AND id <> ?').bind(telefone, ignorarId || 0).first();
    if (r) return 'Já existe cadastro com esse WhatsApp: ' + r.nome + '.';
  }
  return '';
}

function camposCliente(d, parcial) {
  const out = {};
  const tem = (k) => Object.prototype.hasOwnProperty.call(d, k);
  if (!parcial || tem('nome')) out.nome = texto(d.nome, 80);
  if (!parcial || tem('telefone')) out.telefone = d.telefone ? telefoneLimpo(d.telefone) : '';
  if (!parcial || tem('cpf')) out.cpf = d.cpf ? soDigitos(d.cpf) : '';
  if (!parcial || tem('endereco')) out.endereco = texto(d.endereco, 200);
  if (!parcial || tem('fiado')) out.fiado = d.fiado ? 1 : 0;
  if (!parcial || tem('limite')) out.limite = Math.max(0, Math.min(1000000, Math.round(Number(d.limite) || 0)));
  if (!parcial || tem('acerto')) out.acerto = d.acerto === 'sexta' ? 'sexta' : '';
  if (!parcial || tem('empresa_id')) out.empresa_id = d.empresa_id ? Math.round(Number(d.empresa_id)) : null;
  if (!parcial || tem('setor')) out.setor = texto(d.setor, 60);
  if (!parcial || tem('andar')) out.andar = texto(d.andar, 30);
  if (!parcial || tem('autorizado')) out.autorizado = d.autorizado === false || d.autorizado === 0 ? 0 : 1;
  if (!parcial || tem('obs')) out.obs = texto(d.obs, 200);
  return out;
}
function validarCliente(c, d) {
  if ('nome' in c && !c.nome) return 'Digite o nome do cliente.';
  if (d.telefone && !c.telefone) return 'WhatsApp incompleto. Use DDD e número, como (81) 99999-9999.';
  if (d.cpf && !cpfValido(c.cpf)) return 'Esse CPF não é válido. Confira os 11 números.';
  return '';
}

async function criarCliente(request, env, json) {
  const { dados: d, erro } = await lerJSON(request);
  if (erro) return json({ erro }, 400);
  const c = camposCliente(d, false);
  const problema = validarCliente(c, d) || (!c.telefone && !c.cpf ? 'Informe o WhatsApp ou o CPF. Um dos dois identifica o cliente.' : '') ||
    (c.empresa_id && !c.cpf ? 'Funcionário de empresa precisa do CPF.' : '');
  if (problema) return json({ erro: problema }, 400);
  const dup = await duplicado(env, c.telefone, c.cpf, 0);
  if (dup) return json({ erro: dup }, 409);
  if (c.empresa_id && !(await env.DB.prepare('SELECT id FROM empresas WHERE id = ?').bind(c.empresa_id).first())) return json({ erro: 'Empresa não encontrada.' }, 400);
  const r = await env.DB.prepare(
    'INSERT INTO clientes (nome, telefone, cpf, endereco, fiado, limite, acerto, empresa_id, setor, andar, autorizado, obs, criado_em) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(c.nome, c.telefone, c.cpf, c.endereco, c.fiado, c.limite, c.acerto, c.empresa_id, c.setor, c.andar, c.autorizado, c.obs, agoraLocal().carimbo).run();
  return json({ ok: true, id: r.meta.last_row_id });
}

async function mudarCliente(request, env, json, id) {
  const atual = await env.DB.prepare('SELECT * FROM clientes WHERE id = ?').bind(id).first();
  if (!atual) return json({ erro: 'Cliente não encontrado.' }, 404);
  const { dados: d, erro } = await lerJSON(request);
  if (erro) return json({ erro }, 400);
  const c = camposCliente(d, true);
  const problema = validarCliente(c, d);
  if (problema) return json({ erro: problema }, 400);
  const tel = 'telefone' in c ? c.telefone : atual.telefone, cpf = 'cpf' in c ? c.cpf : atual.cpf;
  if (!tel && !cpf) return json({ erro: 'O cliente precisa ficar com WhatsApp ou CPF.' }, 400);
  const dup = await duplicado(env, 'telefone' in c ? c.telefone : '', 'cpf' in c ? c.cpf : '', id);
  if (dup) return json({ erro: dup }, 409);
  const chaves = Object.keys(c);
  if (!chaves.length) return json({ ok: true });
  await env.DB.prepare('UPDATE clientes SET ' + chaves.map((k) => k + ' = ?').join(', ') + ' WHERE id = ?').bind(...chaves.map((k) => c[k]), id).run();
  return json({ ok: true });
}

function camposEmpresa(d, parcial) {
  const out = {};
  const tem = (k) => Object.prototype.hasOwnProperty.call(d, k);
  if (!parcial || tem('nome')) out.nome = texto(d.nome, 100);
  if (!parcial || tem('cnpj')) out.cnpj = texto(d.cnpj, 20);
  if (!parcial || tem('responsavel')) out.responsavel = texto(d.responsavel, 80);
  if (!parcial || tem('telefone')) out.telefone = d.telefone ? telefoneLimpo(d.telefone) : '';
  if (!parcial || tem('endereco')) out.endereco = texto(d.endereco, 200);
  if (!parcial || tem('limite')) out.limite = Math.max(0, Math.min(5000000, Math.round(Number(d.limite) || 0)));
  if (!parcial || tem('acerto')) out.acerto = d.acerto === 'sexta' ? 'sexta' : '';
  return out;
}
async function criarEmpresa(request, env, json) {
  const { dados: d, erro } = await lerJSON(request);
  if (erro) return json({ erro }, 400);
  const e = camposEmpresa(d, false);
  if (!e.nome) return json({ erro: 'Digite o nome da empresa.' }, 400);
  if (d.telefone && !e.telefone) return json({ erro: 'WhatsApp do responsável incompleto.' }, 400);
  const r = await env.DB.prepare('INSERT INTO empresas (nome, cnpj, responsavel, telefone, endereco, limite, acerto, criado_em) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(e.nome, e.cnpj, e.responsavel, e.telefone, e.endereco, e.limite, e.acerto, agoraLocal().carimbo).run();
  return json({ ok: true, id: r.meta.last_row_id });
}
async function mudarEmpresa(request, env, json, id) {
  if (!(await env.DB.prepare('SELECT id FROM empresas WHERE id = ?').bind(id).first())) return json({ erro: 'Empresa não encontrada.' }, 404);
  const { dados: d, erro } = await lerJSON(request);
  if (erro) return json({ erro }, 400);
  const e = camposEmpresa(d, true);
  if ('nome' in e && !e.nome) return json({ erro: 'Digite o nome da empresa.' }, 400);
  const chaves = Object.keys(e);
  if (chaves.length) await env.DB.prepare('UPDATE empresas SET ' + chaves.map((k) => k + ' = ?').join(', ') + ' WHERE id = ?').bind(...chaves.map((k) => e[k]), id).run();
  return json({ ok: true });
}

async function anotarPedido(request, env, json) {
  const { dados: d, erro } = await lerJSON(request);
  if (erro) return json({ erro }, 400);
  const itens = itensDoCorpo(d.itens || {});
  if (!itens.misturas.length || !itens.tamanho) return json({ erro: 'Escolha o tamanho e pelo menos 1 acompanhamento.' }, 400);
  const canal = CANAIS.includes(d.canal) ? d.canal : 'telefone';
  const receber = RECEBER.includes(d.receber) ? d.receber : 'retirada';
  const pagamento = FORMAS.includes(d.pagamento) ? d.pagamento : 'pix';
  let cli = null;
  if (d.cliente_id) {
    cli = await env.DB.prepare('SELECT * FROM clientes WHERE id = ?').bind(Math.round(Number(d.cliente_id))).first();
    if (!cli) return json({ erro: 'Cliente não encontrado.' }, 400);
  }
  if (pagamento === 'fiado' && (!cli || cli.empresa_id)) return json({ erro: 'Fiado só para cliente cadastrado.' }, 400);
  if (pagamento === 'fiado' && !cli.fiado) return json({ erro: 'Fiado pausado para esse cliente.' }, 400);
  if (pagamento === 'empresa' && (!cli || !cli.empresa_id || !cli.autorizado)) return json({ erro: 'Esse cliente não pode pedir na conta da empresa.' }, 400);
  const nome = cli ? cli.nome : texto(d.nome, 80);
  if (!nome) return json({ erro: 'Digite o nome de quem pediu.' }, 400);
  const valor = Math.round(Number(d.valor));
  if (!(valor > 0) || valor > 500000) return json({ erro: 'Valor do pedido inválido.' }, 400);
  const agora = agoraLocal();
  const num = await proximoNumero(env, agora.data);
  const pago = FORMAS_NA_HORA.includes(pagamento) && d.pagoAgora ? valor : 0;
  const r = await env.DB.prepare(
    'INSERT INTO pedidos (data, num, criado_em, cliente_id, nome, telefone, itens, canal, receber, endereco, pagamento, valor, pago, status) ' +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'novo')"
  ).bind(agora.data, num, agora.carimbo, cli ? cli.id : null, nome, cli ? cli.telefone : '', JSON.stringify(itens), canal, receber, texto(d.endereco || (cli && cli.endereco), 200), pagamento, valor, pago).run();
  if (pago) await env.DB.prepare('INSERT INTO pagamentos (conta, valor, forma, data, criado_em) VALUES (?, ?, ?, ?, ?)').bind('pedido:' + r.meta.last_row_id, pago, pagamento, agora.data, agora.carimbo).run();
  return json({ ok: true, id: r.meta.last_row_id, num });
}

async function mudarPedido(request, env, json, id) {
  const atual = await env.DB.prepare('SELECT * FROM pedidos WHERE id = ?').bind(id).first();
  if (!atual) return json({ erro: 'Pedido não encontrado.' }, 404);
  const { dados: d, erro } = await lerJSON(request);
  if (erro) return json({ erro }, 400);
  const mud = {};
  if (d.status !== undefined) { if (!STATUS.includes(d.status)) return json({ erro: 'Situação inválida.' }, 400); mud.status = d.status; }
  if (d.pagamento !== undefined) {
    if (!FORMAS.includes(d.pagamento)) return json({ erro: 'Forma de pagamento inválida.' }, 400);
    if (atual.pago > 0 && (d.pagamento === 'fiado' || d.pagamento === 'empresa')) return json({ erro: 'Esse pedido já teve pagamento registrado.' }, 400);
    if (d.pagamento === 'fiado' && !atual.cliente_id) return json({ erro: 'Fiado só para cliente cadastrado.' }, 400);
    if (d.pagamento === 'empresa') {
      const cli = atual.cliente_id ? await env.DB.prepare('SELECT empresa_id, autorizado FROM clientes WHERE id = ?').bind(atual.cliente_id).first() : null;
      if (!cli || !cli.empresa_id || !cli.autorizado) return json({ erro: 'Esse cliente não pode pedir na conta da empresa.' }, 400);
    }
    mud.pagamento = d.pagamento;
  }
  if (d.confirmar !== undefined) { mud.confirmar = d.confirmar ? 1 : 0; if (!d.confirmar) mud.aviso = ''; }
  if (d.cancelado !== undefined) {
    if (d.cancelado && atual.pago > 0) return json({ erro: 'Esse pedido já teve pagamento registrado. Não dá para cancelar.' }, 400);
    mud.cancelado = d.cancelado ? 1 : 0;
  }
  const ops = [];
  const agora = agoraLocal();
  if (d.entregador_id !== undefined) {
    // Enviar ao entregador: o pedido sai e aparece no app dele
    const ent = await env.DB.prepare('SELECT id FROM entregadores WHERE id = ? AND ativo = 1').bind(Number(d.entregador_id)).first();
    if (!ent) return json({ erro: 'Escolha um entregador ativo.' }, 400);
    if (atual.receber !== 'entrega') return json({ erro: 'Esse pedido não é para entrega.' }, 400);
    mud.status = 'saiu';
    ops.push(env.DB.prepare('INSERT INTO entregas (pedido_id, entregador_id, enviado_em) VALUES (?, ?, ?) ' +
      "ON CONFLICT(pedido_id) DO UPDATE SET entregador_id = excluded.entregador_id, enviado_em = excluded.enviado_em, entregue_em = ''").bind(id, ent.id, agora.carimbo));
  }
  if (mud.status === 'entregue') ops.push(env.DB.prepare("UPDATE entregas SET entregue_em = ? WHERE pedido_id = ? AND entregue_em = ''").bind(agora.carimbo, id));
  const chaves = Object.keys(mud);
  if (chaves.length) ops.unshift(env.DB.prepare('UPDATE pedidos SET ' + chaves.map((k) => k + ' = ?').join(', ') + ' WHERE id = ?').bind(...chaves.map((k) => mud[k]), id));
  if (ops.length) await env.DB.batch(ops);
  // Notificação no celular do entregador (chega com o app fechado)
  let aviso = null;
  if (d.entregador_id !== undefined) {
    const end = texto(atual.endereco, 80);
    aviso = await avisarEntregador(env, Number(d.entregador_id), {
      titulo: '🛵 Entrega nova! #' + atual.num,
      texto: texto(atual.nome, 40) + (end ? ' · ' + end : ''),
      tag: 'entrega-' + id
    });
  }
  return json(aviso ? { ok: true, aviso } : { ok: true });
}

/* ===================== ENTREGADORES ===================== */

// Código de 6 números, sorteado pelo servidor
function novoCodigo() {
  const n = new Uint32Array(1);
  crypto.getRandomValues(n);
  return String(n[0] % 1000000).padStart(6, '0');
}
async function hashCodigo(codigo, sal) {
  const s = sal || Array.from(crypto.getRandomValues(new Uint8Array(8))).map((x) => x.toString(16).padStart(2, '0')).join('');
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s + ':' + codigo));
  return s + ':' + Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, '0')).join('');
}

async function criarEntregador(request, env, json) {
  const { dados: d, erro } = await lerJSON(request);
  if (erro) return json({ erro }, 400);
  const nome = texto(d.nome, 60), telefone = telefoneLimpo(d.telefone);
  if (!nome) return json({ erro: 'Digite o nome do entregador.' }, 400);
  if (!telefone) return json({ erro: 'Digite o WhatsApp com DDD.' }, 400);
  if (await env.DB.prepare('SELECT id FROM entregadores WHERE telefone = ?').bind(telefone).first()) return json({ erro: 'Já existe um entregador com esse WhatsApp.' }, 400);
  const codigo = novoCodigo();
  const r = await env.DB.prepare('INSERT INTO entregadores (nome, telefone, codigo_hash, criado_em) VALUES (?, ?, ?, ?)')
    .bind(nome, telefone, await hashCodigo(codigo), agoraLocal().carimbo).run();
  return json({ ok: true, id: r.meta.last_row_id, codigo });
}

async function mudarEntregador(request, env, json, id) {
  const atual = await env.DB.prepare("SELECT id FROM entregadores WHERE id = ? AND telefone NOT LIKE 'excluido:%'").bind(id).first();
  if (!atual) return json({ erro: 'Entregador não encontrado.' }, 404);
  const { dados: d, erro } = await lerJSON(request);
  if (erro) return json({ erro }, 400);
  let codigo = null;
  if (d.ativo !== undefined) await env.DB.prepare('UPDATE entregadores SET ativo = ? WHERE id = ?').bind(d.ativo ? 1 : 0, id).run();
  if (d.novoCodigo) {
    codigo = novoCodigo();
    await env.DB.prepare('UPDATE entregadores SET codigo_hash = ? WHERE id = ?').bind(await hashCodigo(codigo), id).run();
  }
  return json(codigo ? { ok: true, codigo } : { ok: true });
}

// Exclui o entregador. Quem nunca fez entrega é apagado de vez. Quem já fez sai da equipe e perde o
// acesso e o WhatsApp guardado, mas o nome fica nas entregas antigas (senão o histórico quebraria).
// O WhatsApp fica livre: dá para cadastrar a mesma pessoa de novo depois.
async function excluirEntregador(env, json, id) {
  const atual = await env.DB.prepare("SELECT id FROM entregadores WHERE id = ? AND telefone NOT LIKE 'excluido:%'").bind(id).first();
  if (!atual) return json({ erro: 'Entregador não encontrado.' }, 404);
  const rua = await env.DB.prepare("SELECT COUNT(*) AS n FROM entregas e JOIN pedidos p ON p.id = e.pedido_id WHERE e.entregador_id = ? AND p.status = 'saiu' AND p.cancelado = 0").bind(id).first();
  if (rua.n) return json({ erro: 'Ele ainda tem ' + rua.n + ' entrega(s) na rua. Conclua ou passe para outro entregador antes de excluir.' }, 400);
  const feitas = await env.DB.prepare('SELECT COUNT(*) AS n FROM entregas WHERE entregador_id = ?').bind(id).first();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM push_inscricoes WHERE entregador_id = ?').bind(id),
    feitas.n
      ? env.DB.prepare("UPDATE entregadores SET ativo = 0, codigo_hash = '', telefone = 'excluido:' || id WHERE id = ?").bind(id)
      : env.DB.prepare('DELETE FROM entregadores WHERE id = ?').bind(id)
  ]);
  return json({ ok: true });
}

// Confere o acesso do entregador. Depois de 8 erros em 15 minutos, bloqueia aquele WhatsApp por um tempo.
async function acessoEntregador(request, env, json) {
  const cab = request.headers.get('Authorization') || '';
  if (!cab.startsWith('Entregador ')) return { resposta: json({ erro: 'Entre com seu WhatsApp e código.' }, 401) };
  let tel = '', codigo = '';
  try { [tel, codigo] = atob(cab.slice(11)).split(':'); } catch { /* cabeçalho estragado */ }
  tel = telefoneLimpo(tel); codigo = soDigitos(codigo);
  if (!tel || codigo.length !== 6) return { resposta: json({ erro: 'WhatsApp ou código incorretos.' }, 401) };
  const chave = 'entregador:' + tel;
  const limite = agoraLocal(Date.now() - 15 * 60 * 1000).carimbo;
  const falhas = await env.DB.prepare('SELECT COUNT(*) AS n FROM falhas_acesso WHERE chave = ? AND criado_em >= ?').bind(chave, limite).first();
  if (falhas.n >= 8) return { resposta: json({ erro: 'Muitas tentativas erradas. Espere 15 minutos ou peça um código novo ao restaurante.' }, 429) };
  const ent = await env.DB.prepare('SELECT * FROM entregadores WHERE telefone = ? AND ativo = 1').bind(tel).first();
  const ok = ent && (await hashCodigo(codigo, ent.codigo_hash.split(':')[0])) === ent.codigo_hash;
  if (!ok) {
    await env.DB.prepare('INSERT INTO falhas_acesso (chave, criado_em) VALUES (?, ?)').bind(chave, agoraLocal().carimbo).run();
    return { resposta: json({ erro: 'WhatsApp ou código incorretos.' }, 401) };
  }
  return { ent };
}

async function pedidosDoEntregador(env, json, ent) {
  const hoje = agoraLocal().data;
  const r = await env.DB.prepare(
    'SELECT p.id, p.num, p.nome, p.telefone, p.itens, p.endereco, p.pagamento, p.valor, p.pago, p.status, e.enviado_em, e.entregue_em, e.nao_recebeu ' +
    'FROM entregas e JOIN pedidos p ON p.id = e.pedido_id ' +
    "WHERE e.entregador_id = ? AND p.cancelado = 0 AND (p.data = ? OR e.entregue_em = '') ORDER BY e.enviado_em").bind(ent.id, hoje).all();
  return json({
    entregador: { nome: ent.nome },
    pedidos: r.results.map((p) => { let itens = {}; try { itens = JSON.parse(p.itens); } catch { /* sem itens */ } return Object.assign({}, p, { itens }); })
  });
}

async function marcarEntregue(request, env, json, ent, id) {
  const p = await env.DB.prepare('SELECT p.*, e.entregue_em FROM pedidos p JOIN entregas e ON e.pedido_id = p.id WHERE p.id = ? AND e.entregador_id = ?').bind(id, ent.id).first();
  if (!p) return json({ erro: 'Essa entrega não é sua.' }, 404);
  if (p.status === 'entregue') return json({ ok: true });
  const { dados: d } = await lerJSON(request);
  const agora = agoraLocal();
  const ops = [
    env.DB.prepare("UPDATE pedidos SET status = 'entregue' WHERE id = ?").bind(id),
    env.DB.prepare('UPDATE entregas SET entregue_em = ? WHERE pedido_id = ?').bind(agora.carimbo, id)
  ];
  // Se ele cobrou na entrega, o dinheiro entra no caixa da gestão.
  // Se avisou que não recebeu, a gestão é avisada para mandar o lembrete ao cliente.
  const falta = p.valor - p.pago;
  if (falta > 0 && FORMAS_NA_HORA.includes(p.pagamento)) {
    if (d && d.recebi) {
      ops.push(env.DB.prepare('UPDATE pedidos SET pago = valor WHERE id = ?').bind(id));
      ops.push(env.DB.prepare('INSERT INTO pagamentos (conta, valor, forma, data, criado_em) VALUES (?, ?, ?, ?, ?)').bind('pedido:' + id, falta, p.pagamento, agora.data, agora.carimbo));
    } else {
      ops.push(env.DB.prepare('UPDATE entregas SET nao_recebeu = 1 WHERE pedido_id = ?').bind(id));
    }
  }
  await env.DB.batch(ops);
  return json({ ok: true });
}

// Guarda a inscrição de aviso deste celular (um entregador pode ter mais de um celular)
async function inscreverAvisos(request, env, json, ent) {
  const { dados: d, erro } = await lerJSON(request, 4000);
  if (erro) return json({ erro }, 400);
  const endpoint = String(d.endpoint || ''), k = d.keys || {};
  if (!/^https:\/\//.test(endpoint) || endpoint.length > 1000 || !k.p256dh || !k.auth) return json({ erro: 'Inscrição de aviso inválida.' }, 400);
  await env.DB.prepare('INSERT INTO push_inscricoes (entregador_id, endpoint, p256dh, auth, criado_em) VALUES (?, ?, ?, ?, ?) ' +
    'ON CONFLICT(endpoint) DO UPDATE SET entregador_id = excluded.entregador_id, p256dh = excluded.p256dh, auth = excluded.auth')
    .bind(ent.id, endpoint, String(k.p256dh).slice(0, 200), String(k.auth).slice(0, 100), agoraLocal().carimbo).run();
  return json({ ok: true });
}
async function desinscreverAvisos(request, env, json) {
  const { dados: d } = await lerJSON(request, 4000);
  if (d && d.endpoint) await env.DB.prepare('DELETE FROM push_inscricoes WHERE endpoint = ?').bind(String(d.endpoint)).run();
  return json({ ok: true });
}

async function rotasEntregador(request, env, pathname, json) {
  const { ent, resposta } = await acessoEntregador(request, env, json);
  if (resposta) return resposta;
  const metodo = request.method;
  if (pathname === '/entregador/entrar' && metodo === 'POST') return json({ ok: true, nome: ent.nome, chaveAvisos: env.VAPID_PUBLICO || '' });
  if (pathname === '/entregador/avisos' && metodo === 'POST') return inscreverAvisos(request, env, json, ent);
  if (pathname === '/entregador/avisos' && metodo === 'DELETE') return desinscreverAvisos(request, env, json);
  if (pathname === '/entregador/avisos/teste' && metodo === 'POST') {
    const r = await avisarEntregador(env, ent.id, { titulo: '✅ Avisos ligados', texto: 'Pronto! Quando o restaurante mandar uma entrega, o aviso chega aqui.', tag: 'teste' });
    return json(Object.assign({ ok: r.enviados > 0 }, r));
  }
  if (pathname === '/entregador/pedidos' && metodo === 'GET') return pedidosDoEntregador(env, json, ent);
  const m = /^\/entregador\/pedidos\/(\d+)\/entregue$/.exec(pathname);
  if (m && metodo === 'POST') return marcarEntregue(request, env, json, ent, Number(m[1]));
  return json({ erro: 'Não encontrado.' }, 404);
}

// Pedidos em aberto de uma conta, do mais antigo ao mais novo
async function abertosDaConta(env, conta) {
  const m = /^(cliente|empresa|pedido):(\d+)$/.exec(conta || '');
  if (!m) return null;
  const id = Number(m[2]);
  let q;
  if (m[1] === 'cliente') q = env.DB.prepare("SELECT id, valor, pago FROM pedidos WHERE cancelado = 0 AND cliente_id = ? AND pagamento = 'fiado' AND confirmar = 0 AND pago < valor ORDER BY data, criado_em, id").bind(id);
  else if (m[1] === 'empresa') q = env.DB.prepare("SELECT p.id, p.valor, p.pago FROM pedidos p JOIN clientes c ON c.id = p.cliente_id WHERE p.cancelado = 0 AND c.empresa_id = ? AND p.pagamento = 'empresa' AND p.confirmar = 0 AND p.pago < p.valor ORDER BY p.data, p.criado_em, p.id").bind(id);
  else q = env.DB.prepare('SELECT id, valor, pago FROM pedidos WHERE cancelado = 0 AND id = ? AND pago < valor').bind(id);
  return (await q.all()).results;
}

async function registrarPagamento(request, env, json) {
  const { dados: d, erro } = await lerJSON(request);
  if (erro) return json({ erro }, 400);
  const valor = Math.round(Number(d.valor));
  const forma = FORMAS_NA_HORA.includes(d.forma) ? d.forma : null;
  if (!forma) return json({ erro: 'Escolha Pix, cartão ou dinheiro.' }, 400);
  if (!(valor > 0)) return json({ erro: 'Digite quanto a pessoa pagou.' }, 400);
  const abertos = await abertosDaConta(env, d.conta);
  if (!abertos) return json({ erro: 'Conta inválida.' }, 400);
  const emAberto = abertos.reduce((s, p) => s + p.valor - p.pago, 0);
  if (valor > emAberto) return json({ erro: 'O valor passa do que está em aberto.' }, 400);
  const agora = agoraLocal();
  const ops = [];
  let resta = valor;
  for (const p of abertos) {
    if (resta <= 0) break;
    const v = Math.min(p.valor - p.pago, resta);
    ops.push(env.DB.prepare('UPDATE pedidos SET pago = pago + ? WHERE id = ?').bind(v, p.id));
    resta -= v;
  }
  ops.push(env.DB.prepare('INSERT INTO pagamentos (conta, valor, forma, data, criado_em) VALUES (?, ?, ?, ?, ?)').bind(d.conta, valor, forma, agora.data, agora.carimbo));
  await env.DB.batch(ops);
  return json({ ok: true, restante: emAberto - valor });
}

async function registrarLembrete(request, env, json) {
  const { dados: d, erro } = await lerJSON(request);
  if (erro) return json({ erro }, 400);
  if (!/^(cliente|empresa|pedido):\d+$/.test(d.conta || '')) return json({ erro: 'Conta inválida.' }, 400);
  if (!TONS.includes(d.tom)) return json({ erro: 'Tom inválido.' }, 400);
  const agora = agoraLocal();
  await env.DB.prepare('INSERT INTO lembretes (conta, tom, data, criado_em) VALUES (?, ?, ?, ?)').bind(d.conta, d.tom, agora.data, agora.carimbo).run();
  return json({ ok: true });
}

async function salvarCardapioDia(request, env, json) {
  const { dados: d, erro } = await lerJSON(request);
  if (erro) return json({ erro }, 400);
  const agora = agoraLocal();
  const acabou = listaTexto(d.acabou, 80, 80);
  const atual = await env.DB.prepare('SELECT * FROM cardapio_dia WHERE data = ?').bind(agora.data).first();
  const enviados = d.enviados !== undefined ? Math.max(0, Math.min(10000, Math.round(Number(d.enviados) || 0))) : (atual ? atual.enviados : 0);
  const enviadoEm = d.enviados !== undefined ? agora.carimbo : (atual ? atual.enviado_em : '');
  await env.DB.prepare(
    'INSERT INTO cardapio_dia (data, acabou, enviados, enviado_em) VALUES (?, ?, ?, ?) ' +
    'ON CONFLICT(data) DO UPDATE SET acabou = excluded.acabou, enviados = excluded.enviados, enviado_em = excluded.enviado_em'
  ).bind(agora.data, JSON.stringify(acabou), enviados, enviadoEm).run();
  return json({ ok: true });
}

// Devolve uma resposta se a rota for da gestão; senão, null
export async function rotasGestao(request, env, pathname, json, exigirAdmin) {
  const metodo = request.method;
  if (pathname === '/pedidos' && metodo === 'POST') return pedidoDoSite(request, env, json);
  if (pathname === '/cardapio-dia' && metodo === 'GET') return cardapioDoDia(env, json);
  if (pathname.startsWith('/entregador/')) return rotasEntregador(request, env, pathname, json);
  if (!pathname.startsWith('/gestao/')) return null;

  const bloqueio = await exigirAdmin(request, env);
  if (bloqueio) return bloqueio;
  const comId = (base) => { const m = new RegExp('^/gestao/' + base + '/(\\d+)$').exec(pathname); return m ? Number(m[1]) : null; };

  if (pathname === '/gestao/dados' && metodo === 'GET') return dados(env, json);
  if (pathname === '/gestao/clientes' && metodo === 'POST') return criarCliente(request, env, json);
  if (comId('clientes') && metodo === 'PATCH') return mudarCliente(request, env, json, comId('clientes'));
  if (pathname === '/gestao/empresas' && metodo === 'POST') return criarEmpresa(request, env, json);
  if (comId('empresas') && metodo === 'PATCH') return mudarEmpresa(request, env, json, comId('empresas'));
  if (pathname === '/gestao/pedidos' && metodo === 'POST') return anotarPedido(request, env, json);
  if (comId('pedidos') && metodo === 'PATCH') return mudarPedido(request, env, json, comId('pedidos'));
  if (pathname === '/gestao/pagamentos' && metodo === 'POST') return registrarPagamento(request, env, json);
  if (pathname === '/gestao/lembretes' && metodo === 'POST') return registrarLembrete(request, env, json);
  if (pathname === '/gestao/cardapio-dia' && metodo === 'PUT') return salvarCardapioDia(request, env, json);
  if (pathname === '/gestao/entregadores' && metodo === 'POST') return criarEntregador(request, env, json);
  if (comId('entregadores') && metodo === 'PATCH') return mudarEntregador(request, env, json, comId('entregadores'));
  if (comId('entregadores') && metodo === 'DELETE') return excluirEntregador(env, json, comId('entregadores'));
  return json({ erro: 'Não encontrado.' }, 404);
}
