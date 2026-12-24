// Backend local do Migrador: lê a planilha e devolve o script SQL.
// Escuta só em 127.0.0.1, ou seja, só o próprio computador acessa (nada fica exposto na rede).
const express = require('express');
const multer = require('multer');
const path = require('path');
const { lerPlanilha, EXTENSOES } = require('./src/planilha');
const { gerarSqlScript, scriptConsultaEstrutura, lerEstruturaColada, lerIdentidadeColada } = require('./src/gerador');
const { ErroUsuario } = require('./src/erros');
const { version } = require('./package.json');

const HOST = '127.0.0.1';
const LIMITE_ARQUIVO_MB = 50;

const app = express();
app.disable('x-powered-by');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: LIMITE_ARQUIVO_MB * 1024 * 1024, files: 1, fields: 30, fieldSize: 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (EXTENSOES.includes(ext)) return cb(null, true);
    cb(new ErroUsuario('Formato não suportado. Envie um arquivo .xlsx, .xls ou .csv.'));
  }
});

// Cabeçalhos de segurança da página (o app carrega só arquivos dele mesmo).
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.use(express.static(path.join(__dirname, 'public')));
app.use('/diagnostico', require('./diagnostico').rotas); // aba Diagnóstico (pasta própria)
app.use(express.json({ limit: '100kb' }));

function lerJson(texto, padrao) {
  if (texto === undefined || texto === null || texto === '') return padrao;
  if (typeof texto !== 'string') return texto;
  try { return JSON.parse(texto); } catch { throw new ErroUsuario('Dados do formulário inválidos.'); }
}

function exigirArquivo(req) {
  if (!req.file) {
    throw new ErroUsuario('Nenhum arquivo de planilha foi enviado.');
  }
  return req.file;
}

app.get('/api/info', (req, res) => {
  res.json({ versao: version, limiteArquivoMb: LIMITE_ARQUIVO_MB });
});

// 1. Lê as abas e as colunas da planilha.
app.post('/api/ler-colunas', upload.single('planilha'), (req, res, next) => {
  try {
    const arquivo = exigirArquivo(req);
    const r = lerPlanilha(arquivo.buffer, arquivo.originalname, { aba: req.body.aba });
    if (r.linhas.length === 0) {
      return res.status(400).json({ erro: `A aba "${r.aba}" não possui linhas com dados.`, abas: r.abas, aba: r.aba });
    }
    res.json({ sucesso: true, abas: r.abas, aba: r.aba, colunas: r.colunas, totalLinhas: r.linhas.length });
  } catch (err) {
    next(err);
  }
});

// 2. Gera o script SQL.
app.post('/api/gerar-sql', upload.single('planilha'), (req, res, next) => {
  try {
    const arquivo = exigirArquivo(req);
    const b = req.body;
    const { linhas, aba } = lerPlanilha(arquivo.buffer, arquivo.originalname, { aba: b.aba });
    if (linhas.length === 0) return res.status(400).json({ erro: `A aba "${aba}" não possui linhas com dados.` });

    const r = gerarSqlScript(linhas, {
      extras: lerJson(b.extras, {}),
      nomeTabela: b.nomeTabela,
      banco: b.bancoDados,
      modo: b.modoMigracao,
      colunas: lerJson(b.colunasSelecionadas, []),
      colunaChave: b.colunaChave,
      tiposReais: lerEstruturaColada(b.estruturaReal),
      identidade: lerIdentidadeColada(b.estruturaReal),
      mapeamento: lerJson(b.mapeamentoColunas, {}),
      formatoNumero: b.formatoNumero,
      aoErro: b.aoErro,
      criarChavePrimaria: b.criarChavePrimaria !== 'false'
    });

    res.json({
      sucesso: true,
      totalLinhas: linhas.length,
      blocos: r.blocos,
      sqlCompleto: r.sqlCompleto,
      aoErro: r.aoErro,
      tipos: r.tipos,
      avisos: r.avisos,
      totalAvisos: r.totalAvisos,
      avisosGerais: r.avisosGerais
    });
  } catch (err) {
    next(err);
  }
});

// 3. Script de consulta da estrutura da tabela no banco de destino.
app.post('/api/script-consulta', (req, res, next) => {
  try {
    const { nomeTabela, bancoDados } = req.body || {};
    res.json({ sql: scriptConsultaEstrutura(nomeTabela || 'nome_da_tabela', bancoDados || 'sqlserver') });
  } catch (err) {
    next(err);
  }
});

// Erros: mensagem clara para o usuário, sem derrubar o servidor.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  let status = 400;
  let mensagem;
  if (err instanceof multer.MulterError) {
    mensagem = err.code === 'LIMIT_FILE_SIZE'
      ? `O arquivo passa do limite de ${LIMITE_ARQUIVO_MB} MB.`
      : 'Envio de arquivo inválido.';
  } else if (err instanceof ErroUsuario) {
    mensagem = err.message;
  } else {
    status = 500;
    console.error(err);
    mensagem = 'Não foi possível ler esta planilha. Confira se o arquivo não está corrompido ou protegido por senha.';
  }
  res.status(status).json({ erro: mensagem });
});

// Sobe o servidor na porta desejada; se estiver ocupada, tenta as próximas.
function iniciarServidor(portaDesejada, tentativas = 10) {
  return new Promise((resolve, reject) => {
    function tentar(porta, restam) {
      const servidor = app.listen(porta, HOST, () => resolve({ servidor, porta }));
      servidor.on('error', (err) => {
        if (err.code === 'EADDRINUSE' && restam > 0) tentar(porta + 1, restam - 1);
        else if (err.code === 'EADDRINUSE') reject(new Error(`Não há porta livre a partir de ${portaDesejada}.`));
        else reject(err);
      });
    }
    tentar(portaDesejada, tentativas);
  });
}

module.exports = { app, iniciarServidor, HOST };

if (require.main === module) {
  const porta = Number(process.env.PORT) || 3000;
  iniciarServidor(porta)
    .then(({ porta: p }) => console.log(`Migrador rodando em http://${HOST}:${p}`))
    .catch(err => console.error('Não foi possível iniciar o servidor:', err.message));
}
