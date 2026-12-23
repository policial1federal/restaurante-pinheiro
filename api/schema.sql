-- Configuração do site (preços, telefone, horário, cardápio…) guardada como JSON.
-- Uma linha só, com id = 'site'. O painel do admin lê e grava essa linha.
CREATE TABLE IF NOT EXISTS configuracao (
  id TEXT PRIMARY KEY,
  dados TEXT NOT NULL,
  atualizado_em TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Fotos enviadas pelo painel do admin (ex.: foto principal do site).
-- Cada envio ganha um id novo; fotos que a configuração não usa mais são apagadas ao salvar.
CREATE TABLE IF NOT EXISTS imagens (
  id TEXT PRIMARY KEY,
  tipo TEXT NOT NULL,
  dados BLOB NOT NULL,
  criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);

-- =====================================================================
-- GESTÃO: clientes, empresas, pedidos, fiado, pagamentos e lembretes.
-- Valores em dinheiro ficam em CENTAVOS (inteiro), para não errar arredondamento.
-- Datas e horas no horário de Recife (UTC-3), no formato 'AAAA-MM-DD HH:MM'.
-- =====================================================================

-- Empresas que pagam o almoço dos funcionários (acerto toda sexta, por exemplo)
CREATE TABLE IF NOT EXISTS empresas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nome TEXT NOT NULL,
  cnpj TEXT NOT NULL DEFAULT '',
  responsavel TEXT NOT NULL DEFAULT '',
  telefone TEXT NOT NULL DEFAULT '',
  endereco TEXT NOT NULL DEFAULT '',
  limite INTEGER NOT NULL DEFAULT 60000,
  acerto TEXT NOT NULL DEFAULT '',            -- '' ou 'sexta'
  criado_em TEXT NOT NULL
);

-- Clientes avulsos e funcionários de empresas.
-- Identificados pelo WhatsApp (só números, com DDD) e/ou pelo CPF (só números).
CREATE TABLE IF NOT EXISTS clientes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nome TEXT NOT NULL,
  telefone TEXT NOT NULL DEFAULT '',
  cpf TEXT NOT NULL DEFAULT '',
  endereco TEXT NOT NULL DEFAULT '',
  fiado INTEGER NOT NULL DEFAULT 0,           -- 1 = pode pedir no fiado
  limite INTEGER NOT NULL DEFAULT 15000,      -- limite do fiado, em centavos
  acerto TEXT NOT NULL DEFAULT '',            -- '' ou 'sexta'
  empresa_id INTEGER REFERENCES empresas(id),
  setor TEXT NOT NULL DEFAULT '',
  andar TEXT NOT NULL DEFAULT '',
  autorizado INTEGER NOT NULL DEFAULT 1,      -- funcionário pode pedir na conta da empresa
  obs TEXT NOT NULL DEFAULT '',
  criado_em TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS clientes_cpf ON clientes(cpf) WHERE cpf <> '';
CREATE UNIQUE INDEX IF NOT EXISTS clientes_telefone ON clientes(telefone) WHERE telefone <> '';

-- Pedidos (do site, do telefone, do WhatsApp e do balcão)
CREATE TABLE IF NOT EXISTS pedidos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  data TEXT NOT NULL,                         -- dia do almoço (AAAA-MM-DD)
  num INTEGER NOT NULL,                       -- número do pedido no dia
  criado_em TEXT NOT NULL,
  cliente_id INTEGER REFERENCES clientes(id),
  nome TEXT NOT NULL,
  telefone TEXT NOT NULL DEFAULT '',
  itens TEXT NOT NULL,                        -- JSON: tamanho, acompanhamentos, extras, observações
  canal TEXT NOT NULL,                        -- site, telefone, whatsapp, balcao
  receber TEXT NOT NULL,                      -- entrega, retirada, local
  endereco TEXT NOT NULL DEFAULT '',
  pagamento TEXT NOT NULL,                    -- pix, cartao, dinheiro, fiado, empresa
  valor INTEGER NOT NULL,                     -- centavos
  pago INTEGER NOT NULL DEFAULT 0,            -- quanto já foi pago, em centavos
  status TEXT NOT NULL DEFAULT 'novo',        -- novo, montando, pronto, saiu
  confirmar INTEGER NOT NULL DEFAULT 0,       -- 1 = fiado pedido pelo site, falta o gerente confirmar
  aviso TEXT NOT NULL DEFAULT '',
  cancelado INTEGER NOT NULL DEFAULT 0,
  ip_hash TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS pedidos_data ON pedidos(data);
CREATE INDEX IF NOT EXISTS pedidos_cliente ON pedidos(cliente_id);

-- Dinheiro recebido. conta = 'cliente:ID', 'empresa:ID' ou 'pedido:ID'
CREATE TABLE IF NOT EXISTS pagamentos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conta TEXT NOT NULL,
  valor INTEGER NOT NULL,
  forma TEXT NOT NULL,                        -- pix, cartao, dinheiro
  data TEXT NOT NULL,
  criado_em TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS pagamentos_data ON pagamentos(data);

-- Lembretes de cobrança enviados pelo WhatsApp
CREATE TABLE IF NOT EXISTS lembretes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conta TEXT NOT NULL,
  tom TEXT NOT NULL,                          -- amigavel, prazo, ultimo
  data TEXT NOT NULL,
  criado_em TEXT NOT NULL
);

-- O que acabou no dia e quantos clientes receberam o cardápio
CREATE TABLE IF NOT EXISTS cardapio_dia (
  data TEXT PRIMARY KEY,
  acabou TEXT NOT NULL DEFAULT '[]',
  enviados INTEGER NOT NULL DEFAULT 0,
  enviado_em TEXT NOT NULL DEFAULT ''
);

-- Entregadores (motoboys). Cada um entra no app com o WhatsApp e um código de 6 números,
-- gerado pela gestão. O código fica guardado só como hash (ninguém consegue ler depois).
CREATE TABLE IF NOT EXISTS entregadores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nome TEXT NOT NULL,
  telefone TEXT NOT NULL,
  codigo_hash TEXT NOT NULL,
  ativo INTEGER NOT NULL DEFAULT 1,
  criado_em TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS entregadores_telefone ON entregadores(telefone);

-- Qual entregador levou cada pedido, quando saiu e quando foi entregue
CREATE TABLE IF NOT EXISTS entregas (
  pedido_id INTEGER PRIMARY KEY REFERENCES pedidos(id),
  entregador_id INTEGER NOT NULL REFERENCES entregadores(id),
  enviado_em TEXT NOT NULL,
  entregue_em TEXT NOT NULL DEFAULT '',
  nao_recebeu INTEGER NOT NULL DEFAULT 0      -- 1 = o entregador avisou que não recebeu o valor
);
CREATE INDEX IF NOT EXISTS entregas_entregador ON entregas(entregador_id);

-- Tentativas erradas de entrar no app do entregador (freio contra quem tenta adivinhar o código)
CREATE TABLE IF NOT EXISTS falhas_acesso (
  chave TEXT NOT NULL,
  criado_em TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS falhas_acesso_chave ON falhas_acesso(chave, criado_em);

-- Avisos no celular do entregador (Web Push): um registro por celular inscrito
CREATE TABLE IF NOT EXISTS push_inscricoes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entregador_id INTEGER NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  criado_em TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS push_inscricoes_entregador ON push_inscricoes(entregador_id);
