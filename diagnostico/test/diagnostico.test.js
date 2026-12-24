const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { DatabaseSync } = require('node:sqlite');
const { iniciarServidor } = require('../../server');
const { TIPOS, reconhecer } = require('..');
const { comparar } = require('../comparar');

let servidor;
let api;
let pasta;
test.before(async () => {
  ({ servidor } = await iniciarServidor(0));
  api = `http://127.0.0.1:${servidor.address().port}/diagnostico/api/`;
  pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'teste-diagnostico-'));
});
test.after(() => { servidor.close(); fs.rmSync(pasta, { recursive: true, force: true }); });

const json = async (r) => r.json();
async function esperar(id) {
  for (;;) {
    const a = await json(await fetch(`${api}andamento/${id}`));
    if (a.estado !== 'rodando') return a;
    await new Promise(ok => setTimeout(ok, 20));
  }
}
async function enviar(nome, conteudo) {
  const { id } = await json(await fetch(`${api}arquivo?nome=${encodeURIComponent(nome)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: conteudo }));
  return { id, ...await esperar(id) };
}
async function consertar(id, aceitaPerda) {
  await fetch(`${api}consertar`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, aceitaPerda }) });
  return esperar(id);
}
function criarBanco(nome) {
  const arq = path.join(pasta, nome);
  const db = new DatabaseSync(arq);
  db.exec("CREATE TABLE cliente (id INTEGER PRIMARY KEY, nome TEXT); CREATE INDEX ix ON cliente (nome); BEGIN");
  const i = db.prepare('INSERT INTO cliente VALUES (?, ?)');
  for (let n = 1; n <= 5000; n++) i.run(n, `Cliente ${n} ${'x'.repeat(40)}`);
  db.exec('COMMIT');
  db.close();
  return fs.readFileSync(arq);
}

test('a página principal carrega a aba', async () => {
  const base = api.replace('/diagnostico/api/', '');
  assert.match(await (await fetch(base + '/')).text(), /\/diagnostico\/diagnostico\.js/);
  assert.equal((await fetch(base + '/diagnostico/diagnostico.css')).status, 200);
});

test('avisa quando os arquivos mudam com o app aberto', async (t) => {
  const arq = path.join(__dirname, '..', 'comparar.js');
  const { atime, mtime } = fs.statSync(arq);
  t.after(() => fs.utimesSync(arq, atime, mtime));
  assert.equal((await json(await fetch(`${api}atual`))).atual, true);
  fs.utimesSync(arq, atime, new Date(mtime.getTime() + 5000));
  assert.equal((await json(await fetch(`${api}atual`))).atual, false);
});

test('SQLite íntegro', async () => {
  assert.equal((await enviar('loja.db', criarBanco('bom.db'))).resultado.situacao, 'ok');
});

test('SQLite danificado: pede permissão, salva o resto e perde só o pedaço ruim', async () => {
  const bytes = criarBanco('ruim.db');
  // Estraga uma página de dados do meio da tabela.
  const paginas = [];
  for (let p = 4096; p < bytes.length; p += 4096) if (bytes[p] === 13 && bytes.indexOf('Cliente', p) < p + 4096) paginas.push(p);
  const alvo = paginas[Math.floor(paginas.length / 3)];
  const naPagina = bytes.readUInt16BE(alvo + 3);
  bytes.fill(0xaa, alvo, alvo + 4096);

  const a = await enviar('loja.db', bytes);
  assert.equal(a.resultado.situacao, 'corrompido');
  assert.equal(a.resultado.consertavel, true);
  // Pedir a perda direto não vale: primeiro o app precisa avisar.
  assert.equal((await consertar(a.id, true)).resultado.precisaPerda, true);
  const c = await consertar(a.id, true);
  assert.equal(c.resultado.temArquivo, true);
  assert.equal(c.resultado.situacao, 'avisos');

  const dl = fs.mkdtempSync(path.join(pasta, 'dl-'));
  process.env.MIGRADOR_DOWNLOADS = dl;
  const salvar = async (rota) => {
    const r = await json(await fetch(api + rota, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: a.id }) }));
    return esperar(r.id);
  };
  const novo = (await salvar('salvar')).resultado.caminho;
  assert.equal(path.basename(novo), 'loja_consertado.db');
  assert.equal(path.basename((await salvar('salvar')).resultado.caminho), 'loja_consertado (2).db', 'não grava por cima');
  assert.deepEqual(fs.readdirSync(dl).sort(), ['loja_consertado (2).db', 'loja_consertado.db'], 'nenhum arquivo pela metade');
  assert.equal((await salvar('conferir')).resultado.situacao, 'ok', 'analisa o consertado sem enviar de novo');
  const db = new DatabaseSync(novo);
  assert.equal(db.prepare('SELECT count(*) AS n FROM cliente').get().n, 5000 - naPagina);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  db.close();
});

test('backup .sql: completo, cortado, com pedaço apagado e compactado', async () => {
  const my = '-- MySQL dump 10.13\nCREATE TABLE `a` (`id` int);\nINSERT INTO `a` VALUES (1);\n-- Dump completed on 2026-12-24\n';
  assert.equal((await enviar('a.sql', my)).resultado.situacao, 'ok');
  assert.equal((await enviar('a.sql.gz', zlib.gzipSync(my))).resultado.situacao, 'ok');
  assert.equal((await enviar('a.sql', my.slice(0, 80))).resultado.situacao, 'corrompido');
  assert.equal((await enviar('a.sql.gz', zlib.gzipSync(my).subarray(0, 60))).resultado.situacao, 'corrompido');
  const furado = await enviar('a.sql', my.replace('VALUES', '\0\0\0\0'));
  assert.equal(furado.resultado.situacao, 'corrompido');
  assert.equal(furado.resultado.itens[0].objeto, 'Linha 3');
  // pg_dump novo escreve \unrestrict depois da marca de fim.
  const pg = '-- PostgreSQL database dump\n\\restrict abc\nCREATE TABLE a (id int);\n-- PostgreSQL database dump complete\n--\n\n\\unrestrict abc\n\n';
  assert.equal((await enviar('p.sql', pg)).resultado.situacao, 'ok');
  // Sem marca de fim não dá para afirmar que está completo.
  assert.equal((await enviar('x.sql', 'CREATE TABLE a (id int);\n')).resultado.situacao, 'avisos');
});

test('arquivo vazio, zerado, compactado e desconhecido', async () => {
  assert.equal((await enviar('a.bak', '')).resultado.situacao, 'corrompido');
  assert.equal((await enviar('a.fdb', Buffer.alloc(5000))).resultado.situacao, 'corrompido');
  assert.match((await enviar('a.zip', 'PK\x03\x04aaaa')).erro, /Extraia/);
  assert.match((await enviar('foto.jpg', 'xxxx')).erro, /Não reconheci/);
  assert.match((await enviar('loja.mdf', 'xxxx')).erro, /Envie o backup/);
});

test('reconhece pelo conteúdo, mesmo com a extensão errada', () => {
  assert.equal(reconhecer(Buffer.from('TAPE....'), 'x.dat'), 'sqlserver');
  assert.equal(reconhecer(Buffer.from('PGDMP...'), 'x.bak'), 'postgres');
  assert.equal(reconhecer(Buffer.from('SQLite format 3\0'), 'x.bak'), 'sqlite');
});

test('Firebird: o gfix sai com sucesso mesmo com erro, então vale o texto', () => {
  const s = (codigo, saida) => TIPOS.firebird.interpretar({ codigo, saida }).situacao;
  assert.equal(s(0, ''), 'ok');
  assert.equal(s(0, 'Summary of validation errors\n\tNumber of data page errors\t: 1\n'), 'corrompido');
  assert.equal(s(0, 'Summary of validation errors\n\tNumber of database page warnings\t: 3\n'), 'avisos');
  assert.equal(s(1, 'algo inesperado'), 'inconclusivo');
});

test('SQL Server: lê a resposta do RESTORE VERIFYONLY', () => {
  const s = (t) => TIPOS.sqlserver.interpretar(`INSTANCIA|SQLEXPRESS\n${t}\nFIM\n`).situacao;
  const valido = 'MSG|3262|0|The backup set on file 1 is valid.';
  assert.equal(s(`CABECALHO|loja|False|True\n${valido}`), 'ok');
  assert.equal(s(`CABECALHO|loja|False|False\n${valido}`), 'avisos', 'sem CHECKSUM não garante o banco');
  assert.equal(s(`CABECALHO|loja|True|True\n${valido}`), 'corrompido');
  assert.equal(s('CABECALHO|loja|False|True\nMSG|3189|16|Damage to the backup set was detected.'), 'corrompido');
  assert.equal(s('MSG|3241|16|The media family on device is incorrectly formed.'), 'inconclusivo');
  assert.equal(s('CABECALHO|loja|False|True'), 'inconclusivo');
  assert.throws(() => TIPOS.sqlserver.interpretar('FIM\n'), /não consegue ler sozinho/);
  assert.throws(() => TIPOS.sqlserver.interpretar('INSTANCIA|A\nSEM_CONEXAO\nFIM\n'), /Não consegui entrar/);
});

test('SQL Server sem acesso ao arquivo não vira suspeita sobre o backup', () => {
  const negado = "MSG|3201|16|Cannot open backup device 'C:\\x\\enviado'. Operating system error 5(Acesso negado.).";
  assert.throws(() => TIPOS.sqlserver.interpretar(`INSTANCIA|A\n${negado}\nMSG|3013|16|RESTORE HEADERONLY is terminating abnormally.\nFIM\n`), /não teve permissão/);
});

// ------- Backup do SQL Server montado do zero, no formato de fita -------
const selar = (b, palavras) => { let x = 0; for (let i = 0; i < palavras - 1; i++) x ^= b.readUInt16LE(i * 2); b.writeUInt16LE(x, (palavras - 1) * 2); return b; };
function pagina(numero, tipo) {
  const p = Buffer.alloc(8192);
  for (let i = 96; i < 8192; i++) p[i] = (i * 7 + numero) & 0xff;
  p[0] = 1; p[1] = tipo;
  p.writeUInt16LE(0x200, 4);
  p.writeUInt32LE(numero, 32);
  p.writeUInt16LE(1, 36);
  p.writeUInt16LE(8096, 28); // sem registros: tudo livre
  p.writeUInt16LE(96, 30);
  if (tipo === 11) p.fill(0x40, 100, 8188); // mapa: tudo em uso
  let soma = 0;
  for (let s = 0; s < 16; s++) {
    let x = 0;
    for (let i = 0; i < 128; i++) x ^= p.readUInt32LE((s * 128 + i) * 4);
    const g = 15 - s;
    soma ^= g ? (x << g) | (x >>> (32 - g)) : x;
  }
  p.writeUInt32LE(soma >>> 0, 60);
  return p;
}
function fluxo(nome, dados) {
  const h = Buffer.alloc(22);
  h.write(nome, 'latin1');
  h.writeBigUInt64LE(BigInt(dados.length), 8);
  const b = Buffer.concat([selar(h, 11), dados]);
  return Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
}
function bloco(nome, ...fluxos) {
  const h = Buffer.alloc(52);
  h.write(nome, 'latin1');
  h.writeUInt16LE(52, 8);
  let b = Buffer.concat([selar(h, 26), ...fluxos]);
  b = Buffer.concat([b, fluxo('SPAD', Buffer.alloc((1024 - ((b.length + 22) % 1024)) % 1024))]);
  return Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
}
function criarBak(alterar = () => {}) {
  const paginas = [];
  for (let n = 0; n < 32; n++) paginas.push(pagina(n, n === 1 ? 11 : 1));
  alterar(paginas);
  return Buffer.concat([bloco('TAPE'), bloco('SSET'), bloco('MSDA', fluxo('MQDA', Buffer.concat([Buffer.alloc(2), ...paginas]))), bloco('ESET')]);
}

test('SQL Server: lê o .bak sem SQL Server, com qualquer extensão', async () => {
  const r = (await enviar('Max-Atualiza_LOJA.MAX', criarBak())).resultado;
  assert.equal(r.situacao, 'ok');
  assert.match(r.resumo, /32 páginas/);
});

test('SQL Server: acha um único bit trocado e diz a página', async () => {
  const r = (await enviar('loja.bak', criarBak(p => { p[20][5000] ^= 1; }))).resultado;
  assert.equal(r.situacao, 'corrompido');
  assert.deepEqual(r.itens, [{ objeto: '', linha: '', pagina: '1:20', detalhe: 'página danificada (dados de tabela)' }]);
});

test('SQL Server: trecho zerado, arquivo cortado e cabeçalho danificado', async () => {
  const zerado = (await enviar('loja.bak', criarBak(p => { for (let i = 8; i < 16; i++) p[i].fill(0); }))).resultado;
  assert.equal(zerado.situacao, 'corrompido');
  assert.equal(zerado.itens.length, 8);
  const bom = criarBak();
  assert.match((await enviar('loja.bak', bom.subarray(0, 100000))).resultado.resumo, /incompleto/);
  assert.equal((await enviar('loja.bak', bom.subarray(0, bom.length - 1024))).resultado.situacao, 'corrompido');
  const cab = Buffer.from(bom);
  cab[1024 + 20] ^= 0xff;
  assert.equal((await enviar('loja.bak', cab)).resultado.situacao, 'corrompido');
});

const leitura = (x) => TIPOS.sqlserver.interpretarLeitura({ paginas: 1000, semCodigo: 0, ruins: 0, zeradas: 0, naoLidas: 0, lista: [], erros: [], totalErros: 0, ligacoes: [], totalLigacoes: 0, contagens: [], terminou: true, ...x });

test('SQL Server: banco sem código de conferência nunca vira "sem corrupção"', () => {
  const r = leitura({ semCodigo: 900 });
  assert.equal(r.situacao, 'rapida');
  assert.match(r.resumo, /não vê todos os tipos de dano/);
  assert.equal(leitura({ desconhecido: 'x' }), null, 'formato novo: não afirma nada');
  assert.equal(leitura({ naoLidas: 900 }).situacao, 'inconclusivo');
});

test('SQL Server: mostra a tabela e a linha do erro', () => {
  const r = leitura({ semCodigo: 900, totalErros: 1, erros: [{ tabela: 'cliente', indice: null, arquivo: 1, pagina: 310, registro: 5, coluna: 'cliId', faixa: [120, 122], texto: 'tamanho impossível' }] });
  assert.equal(r.situacao, 'corrompido');
  assert.match(r.resumo, /Tabela: cliente/);
  assert.deepEqual(r.itens[0], { objeto: 'cliente', linha: 'cliId entre 120 e 122', pagina: '1:310:5', detalhe: 'tamanho impossível' });
  const s = leitura({ contagens: [{ tabela: 'cliente', indice: 'IX', registros: 10, noIndice: 9 }] });
  assert.match(s.titulo, /Suspeita/);
  // Todos os índices diferentes da tabela: backup feito com o sistema em uso, não é suspeita.
  assert.equal(leitura({ contagens: [{ tabela: 'cliente', indice: 'IX', registros: 10, noIndice: 9, todosDiferem: true }] }).situacao, 'ok');
});

test('SQL Server: a página estragada é achada mesmo sem código de conferência', async () => {
  const r = (await enviar('loja.bak', criarBak(ps => { for (const p of ps) { p.writeUInt16LE(0, 4); p.writeUInt32LE(0, 60); } ps[9].writeUInt16LE(9000, 30); }))).resultado;
  assert.equal(r.situacao, 'corrompido');
  assert.equal(r.itens[0].pagina, '1:9');
});

test('SQL Server: lê a resposta do DBCC CHECKDB', () => {
  const s = (t) => TIPOS.sqlserver.interpretarCompleta(`INSTANCIA|A\n${t}\nFIM\n`, 'MigradorDebug_x');
  const fim = (a, b) => `MSG|8989|10|CHECKDB found ${a} allocation errors and ${b} consistency errors in database 'MigradorDebug_x'.`;
  assert.equal(s(`ESTADO|ONLINE\nCHECKDB\n${fim(0, 0)}\nFIM_CHECKDB`).situacao, 'ok');
  assert.equal(s('ESTADO|ONLINE\nCHECKDB').situacao, 'inconclusivo');
  const r = s(`ESTADO|ONLINE\nCHECKDB\nMSG|8951|16|Table error: table 'cliente' (ID 37575172). Data row does not have a matching index row in the index 'IX_nome' (ID 2). Possible missing or invalid keys for the index row matching:\nMSG|8955|16|Data row (1:153:3) identified by (cliId = 57) with index values 'cliNome = 'ANA' and cliId = 57'.\nMSG|8928|16|Object ID 37575172, index ID 1, partition ID 7, alloc unit ID 7 (type In-row data): Page (1:200) could not be processed. See other errors for details.\n${fim(0, 2)}\nMSG|8958|10|repair_allow_data_loss is the minimum repair level for the errors found by DBCC CHECKDB (MigradorDebug_x).`);
  assert.equal(r.situacao, 'corrompido');
  assert.match(r.resumo, /2 erro/);
  assert.deepEqual(r.itens, [
    { msg: '8951', nivel: '16', objeto: 'cliente', linha: 'cliId = 57', pagina: '1:153:3', detalhe: 'linha falta num índice (IX_nome)' },
    { msg: '8928', nivel: '16', objeto: 'cliente', linha: '', pagina: '1:200', detalhe: 'página ilegível' }
  ]);
  assert.equal(r.nivel, 'REPAIR_ALLOW_DATA_LOSS');
  assert.equal(r.consertavel, true);
  assert.deepEqual(r.objetos, ['37575172']);
  assert.match(r.mensagens[0].cabecalho, /Msg 8951, Level 16/);
  assert.throws(() => s('MSG|3169|16|The database was backed up on a server running version 16.'), /versão mais nova/);
  assert.throws(() => s(`CHECKDB\n${fim(0, 0)}\nFIM_CHECKDB\nSOBROU`), /não consegui apagar/);
});

test('SQL Server: conserto só vale se o DBCC passar, e mostra as linhas perdidas', () => {
  const s = (t) => TIPOS.sqlserver.interpretarConserto(t, 'MigradorDebug_x', 'a.bak');
  const limpo = "CHECKDB\nMSG|8989|10|CHECKDB found 0 allocation errors and 0 consistency errors in database 'x'.\nFIM_CHECKDB\n";
  const base = `INSTANCIA|A\nCONTA|A|dbo.venda|10\nCONTA|A|dbo.cliente|3\n${limpo}CONTA|D|dbo.venda|8\nCONTA|D|dbo.cliente|3\nPERDIDA|dbo.venda|venId = 7\nPERDIDA|dbo.venda|venId = 8\nORFAO|[dbo].[venda_item]|[itvVenId] = '7'\n`;
  const r = s(`${base}COPIA_OK\nFIM\n`);
  assert.equal(r.situacao, 'avisos');
  assert.match(r.resumo, /2 registro/);
  assert.deepEqual(r.itens.map(i => [i.objeto, i.linha]), [['venda', 'venId = 7'], ['venda', 'venId = 8'], ['venda_item', "itvVenId = '7'"]]);
  assert.throws(() => s(`${base}FIM\n`), /não conseguiu gravar/);
  assert.throws(() => s(`${base.replace('and 0 consistency', 'and 3 consistency')}COPIA_OK\nFIM\n`), /ainda tem erros/);
});

test('comparação nunca esconde perda', () => {
  const m = (o) => new Map(Object.entries(o));
  assert.equal(comparar(m({ a: 5 }), m({ a: 5 })).situacao, 'ok');
  assert.equal(comparar(m({ a: 5 }), m({ a: 3 })).situacao, 'avisos');
  assert.match(comparar(m({ a: 5, b: 10 }), m({ a: 3 })).resumo, /12 registro/);
  assert.equal(comparar(m({ a: null }), m({ a: 3 })).situacao, 'avisos');
  assert.equal(comparar(m({}), m({ a: 3 })).situacao, 'avisos');
  assert.equal(comparar(m({ a: 5 }), m({})).situacao, 'corrompido');
});

test('outro site aberto no navegador não usa a API', async () => {
  assert.equal((await fetch(`${api}andamento/x`, { headers: { Origin: 'http://outro.com' } })).status, 403);
});
