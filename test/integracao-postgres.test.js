// Roda os scripts gerados num PostgreSQL de verdade.
// Só executa se a variável MIGRADOR_PG_URL estiver definida, por exemplo:
//   MIGRADOR_PG_URL=postgres://postgres:postgres@localhost:5432/migrador_teste npm test
// O script inteiro é enviado de uma vez, como fazem o pgAdmin e o DBeaver.
const test = require('node:test');
const assert = require('node:assert/strict');
const { gerarSqlScript } = require('../src/gerador');

const URL_PG = process.env.MIGRADOR_PG_URL;
const opcoes = { skip: URL_PG ? false : 'defina MIGRADOR_PG_URL para rodar' };

let cliente;
const avisos = [];

test.before(async () => {
  if (!URL_PG) return;
  const { Client } = require('pg');
  cliente = new Client({ connectionString: URL_PG });
  await cliente.connect();
  cliente.on('notice', (n) => avisos.push(n.message));
  await cliente.query('DROP SCHEMA IF EXISTS migrador_teste CASCADE; CREATE SCHEMA migrador_teste;');
});

test.after(async () => {
  if (!cliente) return;
  await cliente.query('DROP SCHEMA IF EXISTS migrador_teste CASCADE;');
  await cliente.end();
});

const rodar = (linhas, cfg) => cliente.query(gerarSqlScript(linhas, { banco: 'postgres', ...cfg }).sqlCompleto);
const contar = async (tabela) => Number((await cliente.query(`SELECT count(*) FROM ${tabela}`)).rows[0].count);

test('Criar do zero: tipos e valores certos', opcoes, async () => {
  await rodar([
    { id: 1, nome: "O'Brien", preco: '0,12345', ncm: '01012100', ativo: true, data: '25/12/2024' },
    { id: 2, nome: 'São Paulo', preco: '1.234,5', ncm: '02013000', ativo: false, data: '01/01/2025' }
  ], { nomeTabela: 'migrador_teste.produto', modo: 'criar' });

  const r = await cliente.query('SELECT * FROM migrador_teste.produto ORDER BY id');
  assert.equal(r.rows.length, 2);
  assert.equal(r.rows[0].nome, "O'Brien");
  assert.equal(r.rows[0].preco, '0.12345');
  assert.equal(r.rows[1].preco, '1234.50000');
  assert.equal(r.rows[0].ncm, '01012100');
  assert.equal(r.rows[0].ativo, true);
  const pk = await cliente.query(`SELECT 1 FROM information_schema.table_constraints
    WHERE table_schema = 'migrador_teste' AND table_name = 'produto' AND constraint_type = 'PRIMARY KEY'`);
  assert.equal(pk.rows.length, 1);
});

test('Apenas inserir + "pular a linha": a linha ruim é pulada e as outras entram', opcoes, async () => {
  await cliente.query('CREATE TABLE migrador_teste.estoque (id int PRIMARY KEY, qtd int NOT NULL)');
  avisos.length = 0;
  await rodar([{ id: 1, qtd: 5 }, { id: 2, qtd: 'cinco' }, { id: 3, qtd: 7 }],
    { nomeTabela: 'migrador_teste.estoque', modo: 'inserir', aoErro: 'continuar' });

  assert.equal(await contar('migrador_teste.estoque'), 2);
  assert.ok(avisos.some(a => a.startsWith('Linha 3 da planilha:')), 'deve avisar a linha 3');

  // Rodar de novo com valores novos atualiza (UPSERT) em vez de duplicar.
  await rodar([{ id: 1, qtd: 50 }], { nomeTabela: 'migrador_teste.estoque', modo: 'inserir' });
  const r = await cliente.query('SELECT qtd FROM migrador_teste.estoque WHERE id = 1');
  assert.equal(r.rows[0].qtd, 50);
});

test('"Desfazer tudo": um erro não grava nada', opcoes, async () => {
  await cliente.query('CREATE TABLE migrador_teste.caixa (id int PRIMARY KEY, valor int NOT NULL)');
  await assert.rejects(rodar([{ id: 1, valor: 10 }, { id: 2, valor: 'dez' }],
    { nomeTabela: 'migrador_teste.caixa', modo: 'inserir', aoErro: 'desfazer' }));
  await cliente.query('ROLLBACK').catch(() => {});
  assert.equal(await contar('migrador_teste.caixa'), 0);
});

test('Substituir com erro: os dados antigos continuam lá', opcoes, async () => {
  await cliente.query(`CREATE TABLE migrador_teste.cliente (id int PRIMARY KEY, nome text NOT NULL);
    INSERT INTO migrador_teste.cliente VALUES (1, 'antigo 1'), (2, 'antigo 2');`);
  await assert.rejects(rodar([{ id: 10, nome: 'novo' }, { id: 11, nome: '' }],
    { nomeTabela: 'migrador_teste.cliente', modo: 'substituir' }));
  await cliente.query('ROLLBACK').catch(() => {});
  assert.equal(await contar('migrador_teste.cliente'), 2);

  await rodar([{ id: 10, nome: 'novo' }], { nomeTabela: 'migrador_teste.cliente', modo: 'substituir' });
  const r = await cliente.query('SELECT id FROM migrador_teste.cliente');
  assert.deepEqual(r.rows, [{ id: 10 }]);
});

test('Substituir numa tabela referenciada por chave estrangeira não deixa órfãos', opcoes, async () => {
  await cliente.query(`CREATE TABLE migrador_teste.categoria (id int PRIMARY KEY, nome text);
    CREATE TABLE migrador_teste.item (id int PRIMARY KEY, categoria_id int REFERENCES migrador_teste.categoria(id));
    INSERT INTO migrador_teste.categoria VALUES (1, 'a'); INSERT INTO migrador_teste.item VALUES (1, 1);`);
  await assert.rejects(rodar([{ id: 2, nome: 'b' }], { nomeTabela: 'migrador_teste.categoria', modo: 'substituir' }));
  await cliente.query('ROLLBACK').catch(() => {});
  assert.equal(await contar('migrador_teste.categoria'), 1);
});

test('cabeçalho malicioso vira só um nome de coluna', opcoes, async () => {
  await cliente.query('CREATE TABLE migrador_teste.alvo (id int)');
  await rodar([{ 'x"; DROP TABLE migrador_teste.alvo; --': 1 }], { nomeTabela: 'migrador_teste.injecao', modo: 'criar' });
  assert.equal(await contar('migrador_teste.alvo'), 0); // a tabela "alvo" continua existindo
  assert.equal(await contar('migrador_teste.injecao'), 1);
});

test('busca de ID + tabela extra: CEST vira ID, código de barras vai para outra tabela, e não duplica', opcoes, async () => {
  await cliente.query(`CREATE TABLE migrador_teste.cest (id serial PRIMARY KEY, codigo varchar(10) NOT NULL);
    INSERT INTO migrador_teste.cest (codigo) VALUES ('0100100'), ('0100200');
    CREATE TABLE migrador_teste.prod (id int PRIMARY KEY, nome text, cest_id int REFERENCES migrador_teste.cest(id));
    CREATE TABLE migrador_teste.barras (id serial PRIMARY KEY, produto_id int NOT NULL REFERENCES migrador_teste.prod(id), codigo varchar(20) NOT NULL);`);
  const cfg = {
    nomeTabela: 'migrador_teste.prod', modo: 'inserir',
    mapeamento: {
      cest: { tipo: 'busca', coluna: 'cest_id', tabela: 'migrador_teste.cest', campoCodigo: 'codigo', campoId: 'id', digitos: 7, rotulo: 'CEST' },
      ean: { tipo: 'extra', tabela: 'migrador_teste.barras', coluna: 'codigo', transformar: 'texto' }
    },
    extras: { 'migrador_teste.barras': { vinculo: 'produto_id' } }
  };
  const linhas = [
    { id: 1, nome: 'A', cest: '1.002.00', ean: '7891234567895' },
    { id: 2, nome: 'B', cest: '9999999', ean: '' },
    { id: 3, nome: 'C', cest: '', ean: '0789' }
  ];
  avisos.length = 0;
  for (const aoErro of ['continuar', 'desfazer']) {
    await rodar(linhas, { ...cfg, aoErro });
    await rodar(linhas, { ...cfg, aoErro }); // rodar de novo não duplica nada
  }
  const p = await cliente.query('SELECT id, cest_id FROM migrador_teste.prod ORDER BY id');
  assert.deepEqual(p.rows, [{ id: 1, cest_id: 2 }, { id: 2, cest_id: null }, { id: 3, cest_id: null }]);
  const b = await cliente.query('SELECT produto_id, codigo FROM migrador_teste.barras ORDER BY produto_id');
  assert.deepEqual(b.rows, [{ produto_id: 1, codigo: '7891234567895' }, { produto_id: 3, codigo: '0789' }]);
  assert.ok(avisos.some(a => a.startsWith('Linha 3 da planilha: CEST "9999999" não existe')), 'deve avisar o CEST que não existe');
});

test('tabela extra com erro: a linha inteira é desfeita (não sobra produto sem código de barras)', opcoes, async () => {
  await cliente.query(`CREATE TABLE migrador_teste.prod2 (id int PRIMARY KEY, nome text);
    CREATE TABLE migrador_teste.barras2 (produto_id int NOT NULL REFERENCES migrador_teste.prod2(id), codigo varchar(5) NOT NULL);`);
  avisos.length = 0;
  await rodar([{ id: 1, nome: 'ok', ean: '123' }, { id: 2, nome: 'longo', ean: '123456789' }], {
    nomeTabela: 'migrador_teste.prod2', modo: 'inserir', aoErro: 'continuar',
    mapeamento: { ean: { tipo: 'extra', tabela: 'migrador_teste.barras2', coluna: 'codigo', transformar: 'texto' } },
    extras: { 'migrador_teste.barras2': { vinculo: 'produto_id' } }
  });
  const p = await cliente.query('SELECT id FROM migrador_teste.prod2 ORDER BY id');
  assert.deepEqual(p.rows, [{ id: 1 }]);
  assert.ok(avisos.some(a => a.startsWith('Linha 3 da planilha:')));
});

test('vínculo com valor fixo (cliente_empresa) entra uma vez só, mesmo rodando duas vezes', opcoes, async () => {
  await cliente.query(`CREATE TABLE migrador_teste.cli (id int PRIMARY KEY, nome text);
    CREATE TABLE migrador_teste.cli_emp (id serial PRIMARY KEY, emp_id int NOT NULL, cli_id int NOT NULL REFERENCES migrador_teste.cli(id));`);
  const cfg = {
    nomeTabela: 'migrador_teste.cli', modo: 'inserir',
    extras: { 'migrador_teste.cli_emp': { vinculo: 'cli_id', fixos: { emp_id: '1' }, sempre: true } }
  };
  for (const aoErro of ['continuar', 'desfazer']) await rodar([{ id: 1, nome: 'A' }, { id: 2, nome: 'B' }], { ...cfg, aoErro });
  const r = await cliente.query('SELECT cli_id, emp_id FROM migrador_teste.cli_emp ORDER BY cli_id');
  assert.deepEqual(r.rows, [{ cli_id: 1, emp_id: 1 }, { cli_id: 2, emp_id: 1 }]);
});

test('script de consulta encontra a tabela de vínculo (todo registro tem) e ignora as outras', opcoes, async () => {
  await cliente.query(`CREATE TABLE migrador_teste.emp (id int PRIMARY KEY);
    INSERT INTO migrador_teste.emp VALUES (1), (2);
    CREATE TABLE migrador_teste.pessoa (id int PRIMARY KEY, nome text);
    INSERT INTO migrador_teste.pessoa VALUES (1, 'a'), (2, 'b');
    CREATE TABLE migrador_teste.pessoa_emp (id serial PRIMARY KEY, emp_id int NOT NULL REFERENCES migrador_teste.emp(id),
      pessoa_id int NOT NULL REFERENCES migrador_teste.pessoa(id));
    INSERT INTO migrador_teste.pessoa_emp (emp_id, pessoa_id) VALUES (1, 1), (1, 2), (2, 1);
    CREATE TABLE migrador_teste.pedido (id serial PRIMARY KEY, pessoa_id int NOT NULL REFERENCES migrador_teste.pessoa(id), total numeric NOT NULL);
    INSERT INTO migrador_teste.pedido (pessoa_id, total) VALUES (1, 10);
    -- todo mundo tem telefone, mas sem outra coluna obrigatória (como codBarras): não é vínculo
    CREATE TABLE migrador_teste.pessoa_tel (id serial PRIMARY KEY, pessoa_id int NOT NULL REFERENCES migrador_teste.pessoa(id), tel varchar(20));
    INSERT INTO migrador_teste.pessoa_tel (pessoa_id, tel) VALUES (1, '1'), (2, '2');
    ALTER TABLE migrador_teste.pessoa ADD COLUMN apelido varchar(15);`);
  const { scriptConsultaEstrutura, lerVinculosColados, lerEstruturaColada } = require('../src/gerador');
  const r = await cliente.query(scriptConsultaEstrutura('migrador_teste.pessoa', 'postgres'));
  const texto = r.rows[0].estrutura;
  assert.deepEqual(lerEstruturaColada(texto), { id: 'integer', nome: 'text', apelido: 'character varying(15)' });
  assert.deepEqual(lerVinculosColados(texto), [{ tabela: 'migrador_teste.pessoa_emp', vinculo: 'pessoa_id', fixos: { emp_id: '1' }, colunas: { emp_id: 'integer' } }]);
});

test('script de consulta traz chaves estrangeiras com código e tabelas filhas pequenas', opcoes, async () => {
  await cliente.query(`CREATE TABLE migrador_teste.cest2 (ces_id serial PRIMARY KEY, ces_codigo varchar(10) NOT NULL);
    INSERT INTO migrador_teste.cest2 (ces_codigo) VALUES ('0100100'), ('2806300');
    CREATE TABLE migrador_teste.prod3 (id int PRIMARY KEY, nome varchar(100), cest_id int REFERENCES migrador_teste.cest2(ces_id));
    CREATE TABLE migrador_teste.barras3 (id serial PRIMARY KEY, prod_id int NOT NULL REFERENCES migrador_teste.prod3(id), codigo varchar(20));`);
  const { scriptConsultaEstrutura, lerChavesColadas, lerEstruturaColada } = require('../src/gerador');
  const r = await cliente.query(scriptConsultaEstrutura('migrador_teste.prod3', 'postgres'));
  const texto = r.rows[0].estrutura;
  assert.deepEqual(lerEstruturaColada(texto), { id: 'integer', nome: 'character varying(100)', cest_id: 'integer' });
  assert.deepEqual(lerChavesColadas(texto), { cest_id: { tabela: 'migrador_teste.cest2', campoId: 'ces_id', campoCodigo: 'ces_codigo', digitos: 7 } });
  assert.match(texto, /;&migrador_teste\.barras3:prod_id:codigo\/character varying\(20\);!$/);
});

test('no banco de verdade: busca que não acha mantém o valor e "a planilha substitui" troca o código de barras', opcoes, async () => {
  await cliente.query(`CREATE TABLE migrador_teste.cest4 (id serial PRIMARY KEY, codigo varchar(10));
    INSERT INTO migrador_teste.cest4 (codigo) VALUES ('0100100');
    CREATE TABLE migrador_teste.prod4 (id int PRIMARY KEY, nome text, cest_id int REFERENCES migrador_teste.cest4(id));
    INSERT INTO migrador_teste.prod4 VALUES (1, 'antigo', 1);
    CREATE TABLE migrador_teste.barras4 (id serial PRIMARY KEY, prod_id int NOT NULL REFERENCES migrador_teste.prod4(id), codigo varchar(20));
    INSERT INTO migrador_teste.barras4 (prod_id, codigo) VALUES (1, '7908305638085');`);
  await rodar([{ id: 1, nome: 'novo', cest: '9999999', ean: '9780201379624' }], {
    nomeTabela: 'migrador_teste.prod4', modo: 'inserir', aoErro: 'continuar',
    mapeamento: {
      cest: { tipo: 'busca', coluna: 'cest_id', tabela: 'migrador_teste.cest4', campoCodigo: 'codigo', campoId: 'id' },
      ean: { tipo: 'extra', tabela: 'migrador_teste.barras4', coluna: 'codigo' }
    },
    extras: { 'migrador_teste.barras4': { vinculo: 'prod_id', substituir: true } }
  });
  const p = await cliente.query('SELECT nome, cest_id FROM migrador_teste.prod4');
  assert.deepEqual(p.rows, [{ nome: 'novo', cest_id: 1 }]);
  const b = await cliente.query('SELECT codigo FROM migrador_teste.barras4 ORDER BY id');
  assert.deepEqual(b.rows, [{ codigo: '9780201379624' }]);
});

test('no banco de verdade: produto achado pelo código em produto_empresa; novo ganha ID e vínculo', opcoes, async () => {
  const { scriptConsultaEstrutura, lerEstruturaColada, lerIdentidadeColada } = require('../src/gerador');
  await cliente.query(`CREATE TABLE migrador_teste.fab5 (fab_id serial PRIMARY KEY, fab_nome varchar(50));
    INSERT INTO migrador_teste.fab5 (fab_nome) VALUES ('QUALITY');
    CREATE TABLE migrador_teste.prod5 (pro_id serial PRIMARY KEY, pro_descricao varchar(100), pro_un varchar(10),
      pro_fab int REFERENCES migrador_teste.fab5(fab_id));
    CREATE TABLE migrador_teste.empresa5 (emp_id int PRIMARY KEY); INSERT INTO migrador_teste.empresa5 VALUES (1);
    CREATE TABLE migrador_teste.prod_emp5 (pre_id serial PRIMARY KEY, emp_id int NOT NULL REFERENCES migrador_teste.empresa5(emp_id),
      pro_id int NOT NULL REFERENCES migrador_teste.prod5(pro_id), pro_codigo varchar(20), estoque numeric(18,5), tipo_sped varchar(2));
    INSERT INTO migrador_teste.prod5 (pro_descricao, pro_un, pro_fab) VALUES ('ANTIGO', 'UN', 1);
    INSERT INTO migrador_teste.prod_emp5 (emp_id, pro_id, pro_codigo, estoque) VALUES (1, 1, '1383', 0);`);
  const estrutura = (await cliente.query(scriptConsultaEstrutura('migrador_teste.prod5', 'postgres'))).rows[0].estrutura;
  assert.equal(lerIdentidadeColada(estrutura), 'pro_id');
  const linhas = [
    { CODIGO: 1383, DESCRICAO: 'LUVA BICOLOR', UN: 'UN', FAB: 'QUALITY', ESTOQUE: '323', TIPO: '00 - Mercadoria para Revenda' },
    { CODIGO: 2000, DESCRICAO: 'BOTA', UN: 'UN', FAB: 'NAO EXISTE', ESTOQUE: '5', TIPO: '00 - Mercadoria para Revenda' }
  ];
  const cfg = {
    nomeTabela: 'migrador_teste.prod5', modo: 'inserir', aoErro: 'continuar', colunaChave: 'CODIGO',
    tiposReais: lerEstruturaColada(estrutura), identidade: lerIdentidadeColada(estrutura),
    mapeamento: {
      CODIGO: { tipo: 'extra', tabela: 'migrador_teste.prod_emp5', coluna: 'pro_codigo' },
      DESCRICAO: 'pro_descricao', UN: 'pro_un',
      FAB: { tipo: 'busca', coluna: 'pro_fab', tabela: 'migrador_teste.fab5', campoCodigo: 'fab_nome', campoId: 'fab_id' },
      ESTOQUE: { tipo: 'extra', tabela: 'migrador_teste.prod_emp5', coluna: 'estoque' },
      TIPO: { tipo: 'extra', tabela: 'migrador_teste.prod_emp5', coluna: 'tipo_sped' }
    },
    extras: { 'migrador_teste.prod_emp5': { vinculo: 'pro_id', fixos: { emp_id: '1' }, sempre: true, tipos: { pro_codigo: 'varchar(20)', estoque: 'numeric(18,5)', tipo_sped: 'varchar(2)', emp_id: 'integer' } } }
  };
  await rodar(linhas, cfg);
  await rodar(linhas, cfg); // rodar de novo não duplica
  const p = await cliente.query('SELECT pro_id, pro_descricao, pro_fab FROM migrador_teste.prod5 ORDER BY pro_id');
  assert.deepEqual(p.rows, [{ pro_id: 1, pro_descricao: 'LUVA BICOLOR', pro_fab: 1 }, { pro_id: 2, pro_descricao: 'BOTA', pro_fab: null }]);
  const e = await cliente.query('SELECT pro_id, emp_id, pro_codigo, estoque::float AS estoque, tipo_sped FROM migrador_teste.prod_emp5 ORDER BY pro_id');
  assert.deepEqual(e.rows, [
    { pro_id: 1, emp_id: 1, pro_codigo: '1383', estoque: 323, tipo_sped: '00' },
    { pro_id: 2, emp_id: 1, pro_codigo: '2000', estoque: 5, tipo_sped: '00' }
  ]);
});

test('script de consulta: entre duas colunas de código, fica a com mais códigos diferentes (NCM)', opcoes, async () => {
  const { scriptConsultaEstrutura, lerChavesColadas } = require('../src/gerador');
  await cliente.query(`CREATE TABLE migrador_teste.ncm6 (ncm_id serial PRIMARY KEY, ncm_cod_natureza_receita varchar(3), ncm_codigo_ncm varchar(8));
    INSERT INTO migrador_teste.ncm6 (ncm_cod_natureza_receita, ncm_codigo_ncm)
      SELECT '101', lpad((40151900 + g)::text, 8, '0') FROM generate_series(1, 50) g;
    CREATE TABLE migrador_teste.prod6 (id int PRIMARY KEY, ncm_id int REFERENCES migrador_teste.ncm6(ncm_id));`);
  const texto = (await cliente.query(scriptConsultaEstrutura('migrador_teste.prod6', 'postgres'))).rows[0].estrutura;
  assert.equal(lerChavesColadas(texto).ncm_id.campoCodigo, 'ncm_codigo_ncm');
});
