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

  const r = await fetch(`${api}baixar/${a.id}`);
  assert.match(r.headers.get('content-disposition'), /loja_consertado\.db/);
  const novo = path.join(pasta, 'novo.db');
  fs.writeFileSync(novo, Buffer.from(await r.arrayBuffer()));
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
  assert.throws(() => TIPOS.sqlserver.interpretar('FIM\n'), /SQL Server instalado/);
  assert.throws(() => TIPOS.sqlserver.interpretar('INSTANCIA|A\nSEM_CONEXAO\nFIM\n'), /Não consegui entrar/);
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
