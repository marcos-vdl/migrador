// Diagnóstico de banco corrompido. Módulo separado: o server.js só o liga em /diagnostico.
// A pessoa envia o arquivo (banco ou backup) e o app trabalha numa cópia temporária.
// O original nunca é tocado, e o app não conecta no banco de ninguém.
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { randomUUID } = require('crypto');
const { pipeline } = require('stream/promises');
const { ErroUsuario, resultado } = require('./util');
const firebird = require('./bancos/firebird');

const TIPOS = {
  sqlite: require('./bancos/sqlite'),
  firebird,
  firebirdBackup: firebird.backup,
  postgres: require('./bancos/postgres'),
  sqlserver: require('./bancos/sqlserver'),
  sql: require('./bancos/script-sql')
};

// O tipo vem do conteúdo do arquivo. A extensão só decide quando o começo está danificado.
function reconhecer(inicio, nome) {
  const ascii = inicio.toString('latin1');
  if (ascii.startsWith('SQLite format 3')) return 'sqlite';
  if (ascii.startsWith('PGDMP') || ascii.startsWith('toc.dat')) return 'postgres';
  if (ascii.startsWith('TAPE') || ascii.startsWith('MSSQLBAK')) return 'sqlserver';
  const pagina = inicio.length > 20 ? inicio.readUInt16LE(16) : 0;
  if (inicio[0] === 1 && [1024, 2048, 4096, 8192, 16384, 32768].includes(pagina) && inicio.readUInt16LE(18) & 0x8000) return 'firebird';
  if (/^(PK\x03\x04|Rar!|7z\xbc\xaf)/.test(ascii)) throw new ErroUsuario('Este arquivo está compactado. Extraia o backup de dentro dele e envie só o backup.');
  const ext = path.extname(nome).toLowerCase();
  if (/^\.(fbk|gbk)$/.test(ext)) return 'firebirdBackup';
  if (/^\.(fdb|gdb)$/.test(ext)) return 'firebird';
  if (/^\.(db|db3|sqlite|sqlite3|s3db)$/.test(ext)) return 'sqlite';
  if (ext === '.sql') return 'sql';
  if (ext === '.dump') return 'postgres';
  if (ext === '.bak') return 'sqlserver';
  if (/^\.(mdf|ndf|ldf|ibd|frm|myd|myi)$/.test(ext)) throw new ErroUsuario('Este é um arquivo interno do banco, e sozinho ele não abre. Envie o backup: .bak no SQL Server, .sql no MySQL.');
  throw new ErroUsuario('Não reconheci este arquivo. Envie um backup (.bak, .sql, .dump, .backup, .fbk) ou um banco Firebird (.fdb) ou SQLite (.db).');
}

// ------- Pasta temporária: some ao fechar o app; sobras de um fechamento forçado saem depois de um dia -------
const PREFIXO = 'migrador-diagnostico-';
const raizes = {};
function pastaNova(base) {
  if (!raizes[base]) {
    for (const n of fs.readdirSync(base)) {
      if (!n.startsWith(PREFIXO)) continue;
      const p = path.join(base, n);
      try { if (Date.now() - fs.statSync(p).mtimeMs > 24 * 3600e3) fs.rmSync(p, { recursive: true, force: true }); } catch { /* em uso */ }
    }
    const raiz = fs.mkdtempSync(path.join(base, PREFIXO));
    raizes[base] = raiz;
    process.on('exit', () => { try { fs.rmSync(raiz, { recursive: true, force: true }); } catch { /* em uso */ } });
  }
  return fs.mkdtempSync(path.join(raizes[base], 'b-'));
}
// Quem lê o .bak é o serviço do SQL Server, que não tem acesso à pasta temporária do usuário,
// mas tem à ProgramData. Vale o conteúdo: há sistemas que dão outra extensão ao backup (ex: .MAX).
// O arquivo precisa ser GRAVADO lá: movido, ele levaria junto as permissões da pasta antiga.
const baseDe = (tipo) => (tipo === 'sqlserver' && process.env.ProgramData ? process.env.ProgramData : os.tmpdir());
function tipoProvavel(inicio, nome) { try { return reconhecer(inicio, nome); } catch { return null; } }
const apagar = (pasta) => { try { fs.rmSync(pasta, { recursive: true, force: true, maxRetries: 3 }); } catch { /* sai ao fechar o app */ } };

// ------- Só a última análise fica guardada, para não acumular cópias -------
let sessao = null;
function sessaoDe(id) {
  if (!sessao || sessao.id !== id) throw new ErroUsuario('Essa análise não está mais aberta. Envie o arquivo de novo.');
  return sessao;
}
function rodar(s, fase, trabalho) {
  if (s.ocupada) throw new ErroUsuario('Espere a etapa atual terminar.');
  Object.assign(s, { ocupada: true, estado: 'rodando', etapa: '', pct: null, erro: null, pedirSenha: false, fase });
  (async () => {
    try {
      s[fase] = await trabalho((t, pct = null) => { s.etapa = t; s.pct = pct; });
      s.estado = 'pronto';
      // Não há mais o que fazer com a cópia: não deixa os dados da pessoa parados no disco.
      if (!['conserto', 'salvo'].includes(fase) && !s[fase].consertavel && !s[fase].completa) apagar(s.ctx.pasta);
    } catch (e) {
      s.estado = 'erro';
      s.pedirSenha = !!e.pedirSenha;
      s.erro = e instanceof ErroUsuario ? e.message : e.code === 'ENOSPC' ? 'Acabou o espaço no disco.' : `Algo deu errado: ${e.message}`;
      if (!(e instanceof ErroUsuario)) console.error(e);
      if (!['conserto', 'salvo'].includes(fase) && !s.pedirSenha) apagar(s.ctx.pasta);
    } finally { s.ocupada = false; }
  })();
}

function lerInicio(arquivo) {
  const b = Buffer.alloc(100);
  const f = fs.openSync(arquivo, 'r');
  try { return b.subarray(0, fs.readSync(f, b, 0, 100, 0)); } finally { fs.closeSync(f); }
}

async function analisar(s, etapa) {
  const { ctx } = s;
  etapa('Analisando...');
  let inicio = lerInicio(ctx.arquivo);
  if (!s.tipo && inicio[0] === 0x1f && inicio[1] === 0x8b) {
    etapa('Descompactando...');
    const aberto = path.join(ctx.pasta, 'aberto');
    try { await pipeline(fs.createReadStream(ctx.arquivo), zlib.createGunzip(), fs.createWriteStream(aberto)); } catch (e) {
      if (!/^Z_/.test(e.code || '')) throw e;
      return resultado('corrompido', 'O arquivo compactado está danificado ou incompleto. Baixe ou copie o backup de novo.', [{ objeto: '', detalhe: e.message }]);
    }
    fs.rmSync(ctx.arquivo);
    ctx.arquivo = aberto;
    ctx.nome = ctx.nome.replace(/\.gz$/i, '');
    inicio = lerInicio(aberto);
  }
  if (!inicio.length) return resultado('corrompido', 'O arquivo está vazio (0 bytes), então não há o que recuperar. Use outro backup.');
  if (inicio.every(x => x === 0)) return resultado('corrompido', 'O começo do arquivo foi apagado (só tem zeros). Isso costuma ser falta de luz ou disco com defeito. Use outro backup.');
  s.tipo = s.tipo || reconhecer(inicio, ctx.nome);
  if (path.dirname(path.dirname(ctx.pasta)) !== baseDe(s.tipo)) { // .bak que veio dentro de um .gz
    const antiga = ctx.pasta;
    ctx.pasta = pastaNova(baseDe(s.tipo));
    const destino = path.join(ctx.pasta, 'enviado');
    await fs.promises.copyFile(ctx.arquivo, destino);
    ctx.arquivo = destino;
    apagar(antiga);
  }
  etapa(`${TIPOS[s.tipo].nome}: verificando...`);
  return { banco: TIPOS[s.tipo].nome, ...await TIPOS[s.tipo].analisar(ctx, etapa) };
}

// Data dos arquivos deste módulo quando o app abriu, para a tela saber se o app aberto ficou antigo.
function dataDosArquivos() {
  try {
    return [__dirname, path.join(__dirname, 'bancos')].flatMap(p => fs.readdirSync(p).filter(n => n.endsWith('.js')).map(n => `${n}:${fs.statSync(path.join(p, n)).mtimeMs}`)).join();
  } catch { return ''; }
}
const DATA_AO_ABRIR = dataDosArquivos();

const rotas = express.Router();

// Só a própria tela do app usa estas rotas: recusa outro site aberto no navegador (Origin)
// e domínio falso apontando para cá (Host).
rotas.use((req, res, next) => {
  const host = String(req.headers.host || '');
  const origem = req.headers.origin;
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) || (origem && origem !== `http://${host}`)) return res.status(403).json({ erro: 'Acesso recusado.' });
  next();
});
rotas.use(express.static(path.join(__dirname, 'tela')));

rotas.get('/api/atual', (req, res) => res.json({ atual: dataDosArquivos() === DATA_AO_ABRIR }));

// O arquivo vem direto no corpo do pedido e vai para o disco aos poucos, então não tem limite de tamanho.
rotas.post('/api/arquivo', async (req, res) => {
  if (req.headers['content-type'] !== 'application/octet-stream') throw new ErroUsuario('Envio inválido.');
  if (sessao && sessao.ocupada) throw new ErroUsuario('Já há uma análise em andamento. Espere ela terminar.');
  if (sessao) apagar(sessao.ctx.pasta);
  const nome = path.basename(String(req.query.nome || 'banco').replace(/\\/g, '/')).slice(0, 200);
  const s = { id: randomUUID(), ocupada: true, ctx: { nome, pasta: null } };
  sessao = s;
  try {
    // Olha o primeiro pedaço para saber o tipo e, com isso, em que pasta gravar.
    const partes = req[Symbol.asyncIterator]();
    let inicio = Buffer.alloc(0);
    while (inicio.length < 100) {
      const p = await partes.next();
      if (p.done) break;
      inicio = Buffer.concat([inicio, p.value]);
    }
    s.ctx.pasta = pastaNova(baseDe(tipoProvavel(inicio.subarray(0, 100), nome)));
    s.ctx.arquivo = path.join(s.ctx.pasta, 'enviado');
    await pipeline(async function* () {
      yield inicio;
      for (let p = await partes.next(); !p.done; p = await partes.next()) yield p.value;
    }, fs.createWriteStream(s.ctx.arquivo));
  } catch (e) {
    if (s.ctx.pasta) apagar(s.ctx.pasta);
    sessao = null;
    throw e.code === 'ENOSPC' ? new ErroUsuario('Não há espaço no disco para copiar o arquivo.') : e;
  }
  s.ocupada = false;
  rodar(s, 'analise', (etapa) => analisar(s, etapa));
  res.json({ id: s.id });
});

rotas.use(express.json({ limit: '10kb' }));

rotas.post('/api/senha', (req, res) => { // Firebird que exige senha: tenta de novo com o mesmo arquivo
  const s = sessaoDe((req.body || {}).id);
  if (!s.pedirSenha) throw new ErroUsuario('Esta análise não pediu senha.');
  s.ctx.senha = String(req.body.senha || '').slice(0, 200).replace(/\0/g, '');
  rodar(s, 'analise', (etapa) => analisar(s, etapa));
  res.json({ id: s.id });
});
rotas.post('/api/completa', (req, res) => { // restaura num banco temporário do SQL Server local e confere
  const s = sessaoDe((req.body || {}).id);
  if (!s.analise || !s.analise.completa) throw new ErroUsuario('A análise completa não está disponível para este arquivo. Envie-o de novo.');
  rodar(s, 'analiseCompleta', async (etapa) => {
    // O resultado oficial substitui o da análise rápida, inclusive para decidir o conserto.
    s.analise = { banco: TIPOS[s.tipo].nome, ...await TIPOS[s.tipo].analisarCompleta(s.ctx, etapa) };
    return s.analise;
  });
  res.json({ id: s.id });
});
rotas.post('/api/consertar', (req, res) => {
  const s = sessaoDe((req.body || {}).id);
  if (!s.analise || !s.analise.consertavel) throw new ErroUsuario('Não há o que consertar nesta análise.');
  // O conserto com perda só roda depois que o app avisou que o conserto sem perda não funciona.
  const aceitaPerda = req.body.aceitaPerda === true && !!(s.conserto && s.conserto.precisaPerda);
  rodar(s, 'conserto', (etapa) => TIPOS[s.tipo].consertar(s.ctx, s.analise, { aceitaPerda }, etapa));
  res.json({ id: s.id });
});
rotas.get('/api/andamento/:id', (req, res) => {
  const s = sessaoDe(req.params.id);
  let r = null;
  if (s.estado === 'pronto') {
    const { arquivo, ...resto } = s[s.fase];
    r = { ...resto, temArquivo: !!arquivo };
  }
  res.json({ estado: s.estado, etapa: s.etapa, pct: s.pct, erro: s.erro, pedirSenha: s.pedirSenha, resultado: r });
});
// Dentro do app instalado dá para saber a pasta Downloads certa e abri-la no Explorer.
const electron = process.versions.electron ? require('electron') : null;
function pastaDownloads() {
  if (process.env.MIGRADOR_DOWNLOADS) return process.env.MIGRADOR_DOWNLOADS;
  try { if (electron && electron.app) return electron.app.getPath('downloads'); } catch { /* usa o padrão */ }
  const p = path.join(os.homedir(), 'Downloads');
  return fs.existsSync(p) ? p : os.homedir();
}

// Grava com um nome provisório e só troca no fim: um arquivo pela metade nunca parece pronto.
async function salvar(s, etapa) {
  const origem = s.conserto.arquivo;
  const { name, ext } = path.parse(s.ctx.nome);
  const pasta = pastaDownloads();
  let destino = path.join(pasta, `${name}_consertado${ext}`);
  for (let k = 2; fs.existsSync(destino); k++) destino = path.join(pasta, `${name}_consertado (${k})${ext}`);
  const provisorio = `${destino}.gravando`;
  const total = fs.statSync(origem).size;
  let feito = 0;
  etapa(`Salvando em ${pasta}...`, 0);
  try {
    await pipeline(fs.createReadStream(origem, { highWaterMark: 1 << 20 }), async function* (partes) {
      for await (const p of partes) { feito += p.length; etapa(`Salvando em ${pasta}...`, Math.floor((feito / total) * 100)); yield p; }
    }, fs.createWriteStream(provisorio));
    fs.renameSync(provisorio, destino);
  } catch (e) {
    fs.rmSync(provisorio, { force: true });
    throw e;
  }
  return { caminho: destino, tamanho: total, podeAbrir: !!(electron && electron.shell) };
}
rotas.post('/api/salvar', (req, res) => {
  const s = sessaoDe((req.body || {}).id);
  if (!s.conserto || !s.conserto.arquivo) throw new ErroUsuario('Não há arquivo para salvar.');
  rodar(s, 'salvo', (etapa) => salvar(s, etapa));
  res.json({ id: s.id });
});
rotas.post('/api/abrir-pasta', (req, res) => {
  const s = sessaoDe((req.body || {}).id);
  if (s.salvo && electron && electron.shell) electron.shell.showItemInFolder(s.salvo.caminho);
  res.json({ ok: true });
});
// Analisa o arquivo consertado sem precisar enviá-lo de novo.
rotas.post('/api/conferir', (req, res) => {
  const s = sessaoDe((req.body || {}).id);
  if (s.ocupada) throw new ErroUsuario('Espere a etapa atual terminar.');
  if (!s.salvo || !s.conserto || !s.conserto.arquivo) throw new ErroUsuario('Salve o arquivo consertado primeiro.');
  const antigo = s.ctx.arquivo;
  s.ctx = { ...s.ctx, arquivo: s.conserto.arquivo, nome: path.basename(s.salvo.caminho) };
  Object.assign(s, { id: randomUUID(), analise: null, conserto: null, salvo: null });
  fs.rmSync(antigo, { force: true });
  rodar(s, 'analise', (etapa) => analisar(s, etapa));
  res.json({ id: s.id });
});

// eslint-disable-next-line no-unused-vars
rotas.use((err, req, res, next) => {
  if (res.headersSent) return res.destroy();
  if (err instanceof ErroUsuario) return res.status(400).json({ erro: err.message });
  if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ erro: 'Pedido inválido.' });
  console.error(err);
  res.status(500).json({ erro: 'Erro inesperado no diagnóstico.' });
});

module.exports = { rotas, reconhecer, TIPOS };
