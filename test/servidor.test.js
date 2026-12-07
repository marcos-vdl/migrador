const test = require('node:test');
const assert = require('node:assert/strict');
const { iniciarServidor } = require('../server');

let servidor;
let base;

test.before(async () => {
  const r = await iniciarServidor(0); // porta 0: o sistema escolhe uma livre
  servidor = r.servidor;
  base = `http://127.0.0.1:${servidor.address().port}`;
});

test.after(() => servidor && servidor.close());

function enviar(rota, campos, arquivo) {
  const fd = new FormData();
  if (arquivo) fd.append('planilha', new Blob([arquivo.conteudo]), arquivo.nome);
  for (const [k, v] of Object.entries(campos || {})) fd.append(k, v);
  return fetch(base + rota, { method: 'POST', body: fd });
}

test('servidor escuta só no próprio computador (127.0.0.1)', () => {
  assert.equal(servidor.address().address, '127.0.0.1');
});

test('página vem com Content-Security-Policy que bloqueia scripts injetados', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
  const html = await r.text();
  assert.ok(!/<script>/.test(html), 'não deve haver script embutido no HTML');
});

test('lê colunas de um CSV (inclusive nomes "maliciosos", tratados como texto na tela)', async () => {
  const csv = 'id;<img src=x onerror=alert(1)>\n1;a\n';
  const r = await enviar('/api/ler-colunas', {}, { nome: 'a.csv', conteudo: csv });
  const data = await r.json();
  assert.equal(r.status, 200);
  assert.deepEqual(data.colunas, ['id', '<img src=x onerror=alert(1)>']);
});

test('gera o SQL e devolve os avisos', async () => {
  const csv = 'id;qtd\n1;5\n2;cinco\n';
  const r = await enviar('/api/gerar-sql', {
    nomeTabela: 'estoque', bancoDados: 'postgres', modoMigracao: 'inserir',
    estruturaReal: 'id:integer;qtd:integer', colunasSelecionadas: '["id","qtd"]', colunaChave: 'id'
  }, { nome: 'e.csv', conteudo: csv });
  const data = await r.json();
  assert.equal(r.status, 200);
  assert.equal(data.totalLinhas, 2);
  assert.equal(data.totalAvisos, 1);
  assert.match(data.sqlCompleto, /ON CONFLICT \("id"\)/);
});

test('erros do usuário voltam com mensagem clara e status 400', async () => {
  let r = await enviar('/api/gerar-sql', { nomeTabela: 't' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).erro, /Nenhum arquivo/);

  r = await enviar('/api/ler-colunas', {}, { nome: 'a.exe', conteudo: 'x' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).erro, /Formato não suportado/);

  r = await enviar('/api/gerar-sql', { nomeTabela: 't', bancoDados: 'oracle' }, { nome: 'a.csv', conteudo: 'id\n1\n' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).erro, /não suportado: oracle/);
});

test('script de consulta da estrutura', async () => {
  const r = await fetch(base + '/api/script-consulta', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nomeTabela: 'dbo.produto', bancoDados: 'sqlserver' })
  });
  const data = await r.json();
  assert.match(data.sql, /FOR XML PATH/);
});

test('informa a versão', async () => {
  const r = await fetch(base + '/api/info');
  const data = await r.json();
  assert.equal(data.versao, require('../package.json').version);
});
