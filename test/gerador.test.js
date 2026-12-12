const test = require('node:test');
const assert = require('node:assert/strict');
const g = require('../src/gerador');

test('nomes de colunas com delimitador são escapados (sem SQL injetado)', () => {
  assert.equal(g.citarIdentificador('id]; DROP TABLE x;--', 'sqlserver'), '[id]]; DROP TABLE x;--]');
  assert.equal(g.citarIdentificador('a"b', 'postgres'), '"a""b"');
  assert.equal(g.citarIdentificador('a`b', 'mysql'), '`a``b`');

  const r = g.gerarSqlScript([{ 'id]; DROP TABLE x;--': 1 }], { nomeTabela: 't', banco: 'sqlserver', modo: 'criar' });
  assert.ok(r.sqlCompleto.includes('[id]]; DROP TABLE x;--]'));
  assert.ok(!/\[id\]; DROP/.test(r.sqlCompleto));
});

test('schema.tabela vira [dbo].[produto], não [dbo.produto]', () => {
  assert.equal(g.citarTabela('dbo.produto', 'sqlserver'), '[dbo].[produto]');
  assert.equal(g.citarTabela('[dbo].[minha tabela]', 'sqlserver'), '[dbo].[minha tabela]');
  assert.equal(g.citarTabela('public."Cliente"', 'postgres'), '"public"."Cliente"');
  assert.equal(g.citarTabela('loja.cliente', 'mysql'), '`loja`.`cliente`');
  assert.throws(() => g.citarTabela('dbo.', 'sqlserver'));
  assert.throws(() => g.citarTabela('', 'sqlserver'));
});

test("aspas no nome da tabela não quebram o OBJECT_ID('...')", () => {
  const r = g.gerarSqlScript([{ id: 1 }], { nomeTabela: "o'brien", banco: 'sqlserver', modo: 'criar' });
  assert.ok(r.sqlCompleto.includes("OBJECT_ID(N'[o''brien]', N'U')"));
});

test('números em texto: só formatos válidos viram número', () => {
  assert.equal(g.lerNumeroTexto('0x1A'), null);
  assert.equal(g.lerNumeroTexto('12E4'), null);
  assert.equal(g.lerNumeroTexto('1 234'), null);
  assert.equal(g.lerNumeroTexto('abc'), null);
  assert.equal(g.lerNumeroTexto('1.234', 'br'), '1234');
  assert.equal(g.lerNumeroTexto('1.234.567,89', 'br'), '1234567.89');
  assert.equal(g.lerNumeroTexto('45,90', 'br'), '45.90');
  assert.equal(g.lerNumeroTexto('-0,5', 'br'), '-0.5');
  assert.equal(g.lerNumeroTexto('0.00000', 'br'), '0.00000');
  assert.equal(g.lerNumeroTexto('1,234.56', 'us'), '1234.56');
  assert.equal(g.lerNumeroTexto('1234.56', 'us'), '1234.56');
  assert.equal(g.lerNumeroTexto('123456789012345678901234,5', 'br'), '123456789012345678901234.5');
});

test('códigos não viram número: hexadecimal, notação científica e zero à esquerda', () => {
  assert.equal(g.formatarValor('0x1A', 'sqlserver').sql, "N'0x1A'");
  assert.equal(g.formatarValor('12E4', 'sqlserver').sql, "N'12E4'");
  assert.equal(g.formatarValor('007', 'sqlserver').sql, "N'007'");
  assert.equal(g.formatarValor('01012100', 'postgres').sql, "'01012100'");
  assert.equal(g.formatarValor('1.234', 'sqlserver').sql, '1234');
});

test('números do Excel saem sem notação científica', () => {
  assert.equal(g.numeroParaTexto(1e-7), '0.0000001');
  assert.equal(g.numeroParaTexto(7891234567895), '7891234567895');
  assert.equal(g.formatarValor(0.1 + 0.2, 'mysql').sql.startsWith('0.3'), true);
});

test('aspas e barras dentro do texto são escapadas', () => {
  assert.equal(g.formatarValor("O'Brien", 'sqlserver').sql, "N'O''Brien'");
  assert.equal(g.formatarValor('C:\\pasta', 'mysql').sql, "'C:\\\\pasta'");
  assert.equal(g.formatarValor('C:\\pasta', 'postgres').sql, "'C:\\pasta'");
});

test('tipo real numérico: valor inválido vira NULL com aviso, sem sumir em silêncio', () => {
  const r = g.formatarValor('abc', 'sqlserver', 'int');
  assert.equal(r.sql, 'NULL');
  assert.match(r.problema, /número/);
  assert.equal(g.formatarValor(true, 'sqlserver', 'int').sql, '1');
});

test('booleanos', () => {
  assert.equal(g.formatarValor(true, 'sqlserver', 'bit').sql, '1');
  assert.equal(g.formatarValor('Sim', 'sqlserver', 'bit').sql, '1');
  assert.equal(g.formatarValor('não', 'postgres', 'boolean').sql, 'FALSE');
  assert.equal(g.formatarValor('talvez', 'mysql', 'tinyint(1)').problema, 'não é verdadeiro/falso');
  assert.equal(g.formatarValor(false, 'postgres').sql, 'FALSE');
});

test('datas: formato BR vira data sem ambiguidade', () => {
  assert.equal(g.formatarValor('25/12/2024', 'sqlserver', 'date').sql, "'20241225'");
  assert.equal(g.formatarValor('25/12/2024 14:30', 'sqlserver', 'datetime').sql, "'2024-12-25T14:30:00'");
  assert.equal(g.formatarValor('25/12/2024', 'postgres', 'date').sql, "'2024-12-25'");
  assert.equal(g.formatarValor('2024-12-25', 'mysql', 'datetime').sql, "'2024-12-25'");
  assert.equal(g.formatarValor('31/02/2024', 'sqlserver', 'date').sql, 'NULL');
  assert.ok(g.formatarValor('31/02/2024', 'sqlserver', 'date').problema);
  assert.equal(g.formatarValor(45651, 'postgres', 'date').sql, "'2024-12-25'"); // serial do Excel
  const d = new Date(Date.UTC(2024, 11, 25));
  assert.equal(g.formatarValor(d, 'sqlserver').sql, "'20241225'");
  assert.equal(g.formatarValor(d, 'sqlserver', 'varchar').sql, "N'2024-12-25'");
});

test('tipos inferidos no "Criar do zero" não perdem dados', () => {
  assert.equal(g.inferirTipoColuna(['0.12345', '1,5'], 'sqlserver'), 'DECIMAL(18,5)');
  assert.equal(g.inferirTipoColuna([10.5, 3], 'postgres'), 'NUMERIC(18,2)');
  assert.equal(g.inferirTipoColuna([1, 2, 3], 'sqlserver'), 'INT');
  assert.equal(g.inferirTipoColuna([1, 7891234567895], 'mysql'), 'BIGINT');
  assert.equal(g.inferirTipoColuna(['São Paulo'], 'sqlserver'), 'NVARCHAR(MAX)');
  assert.equal(g.inferirTipoColuna(['007', '123'], 'sqlserver'), 'NVARCHAR(MAX)');
  assert.equal(g.inferirTipoColuna([true, false], 'sqlserver'), 'BIT');
  assert.equal(g.inferirTipoColuna(['25/12/2024', '01/01/2025'], 'postgres'), 'DATE');
  assert.equal(g.inferirTipoColuna(['a'], 'sqlserver', { chavePrimaria: true }), 'NVARCHAR(450)');
  assert.equal(g.inferirTipoColuna(['a'], 'mysql', { chavePrimaria: true }), 'VARCHAR(255)');
});

test('"Criar do zero" cria chave primária e grava os valores no tipo certo', () => {
  const linhas = [{ id: 1, preco: '0,12345', data: '25/12/2024' }, { id: 2, preco: '10', data: '01/01/2025' }];
  const r = g.gerarSqlScript(linhas, { nomeTabela: 'p', banco: 'postgres', modo: 'criar' });
  assert.match(r.sqlCompleto, /"id" INTEGER NOT NULL PRIMARY KEY/);
  assert.match(r.sqlCompleto, /"preco" NUMERIC\(18,5\)/);
  assert.match(r.sqlCompleto, /VALUES \(1, 0\.12345, '2024-12-25'\)/);
});

test('"Criar do zero" com chave repetida: avisa e não cria a PK', () => {
  const r = g.gerarSqlScript([{ id: 1 }, { id: 1 }], { nomeTabela: 'p', banco: 'sqlserver', modo: 'criar' });
  assert.ok(!r.sqlCompleto.includes('PRIMARY KEY'));
  assert.equal(r.avisosGerais.length, 1);
  assert.match(r.sqlCompleto, /-- AVISO: A coluna chave "id" tem valores repetidos/);
});

test('"Substituir" mexe só na tabela escolhida e é sempre tudo ou nada', () => {
  const r = g.gerarSqlScript([{ id: 1 }], { nomeTabela: 't', banco: 'sqlserver', modo: 'substituir', aoErro: 'continuar' });
  assert.equal(r.aoErro, 'desfazer');
  assert.ok(!r.sqlCompleto.includes('sp_msforeachtable'));
  assert.ok(!r.sqlCompleto.includes('NOCHECK'));
  assert.match(r.sqlCompleto, /SET XACT_ABORT ON;\nBEGIN TRANSACTION;/);
  assert.match(r.sqlCompleto, /DELETE FROM \[t\];/);
  assert.match(r.sqlCompleto, /COMMIT TRANSACTION;\n$/);

  const pg = g.gerarSqlScript([{ id: 1 }], { nomeTabela: 't', banco: 'postgres', modo: 'substituir' });
  assert.ok(!pg.sqlCompleto.includes('TRUNCATE'));
  assert.match(pg.sqlCompleto, /BEGIN;\nDELETE FROM "t";/);
});

test('IDENTITY_INSERT só liga se a coluna IDENTITY estiver entre as inseridas', () => {
  const r = g.gerarSqlScript([{ id: 1, nome: 'a' }], { nomeTabela: 't', banco: 'sqlserver', modo: 'inserir' });
  assert.match(r.sqlCompleto, /sys\.identity_columns WHERE object_id = OBJECT_ID\(N'\[t\]'\) AND name IN \(N'id', N'nome'\)/);
  assert.match(r.sqlCompleto, /SET IDENTITY_INSERT \[t\] OFF;/);
});

test('"Pular a linha": SQL Server usa TRY/CATCH e PostgreSQL usa bloco DO por linha', () => {
  const ss = g.gerarSqlScript([{ id: 1, n: 'a' }], { nomeTabela: 't', banco: 'sqlserver', modo: 'inserir', aoErro: 'continuar' });
  assert.match(ss.sqlCompleto, /BEGIN TRY\n {2}IF EXISTS/);
  assert.match(ss.sqlCompleto, /PRINT N'Linha 2 da planilha: ' \+ ERROR_MESSAGE\(\);/);

  const pg = g.gerarSqlScript([{ id: 1, n: 'tem $mig$ no texto' }], { nomeTabela: 't', banco: 'postgres', modo: 'inserir' });
  assert.match(pg.sqlCompleto, /DO \$mig1\$ BEGIN/);
  assert.match(pg.sqlCompleto, /RAISE NOTICE 'Linha 2 da planilha: %', SQLERRM;/);
});

test('"Desfazer tudo" no MySQL deixa o CREATE fora da transação e avisa', () => {
  const r = g.gerarSqlScript([{ id: 1 }], { nomeTabela: 't', banco: 'mysql', modo: 'criar', aoErro: 'desfazer' });
  assert.match(r.sqlCompleto, /CREATE TABLE `t` \([\s\S]*\);\nSTART TRANSACTION;/);
  assert.match(r.sqlCompleto, /DROP\/CREATE TABLE não podem ser desfeitos/);
  assert.match(r.sqlCompleto, /COMMIT;\n$/);
});

test('apenas a chave selecionada: SQL Server só insere se não existir', () => {
  const r = g.gerarSqlScript([{ id: 1 }], { nomeTabela: 't', banco: 'sqlserver', modo: 'inserir', aoErro: 'desfazer' });
  assert.match(r.sqlCompleto, /IF NOT EXISTS \(SELECT 1 FROM \[t\] WHERE \[id\] = 1\)\n {2}INSERT INTO/);
});

test('mapeamento de colunas e tipos reais', () => {
  const r = g.gerarSqlScript([{ Id: '7', Nome: 'x' }], {
    nomeTabela: 'cli', banco: 'sqlserver', modo: 'inserir', aoErro: 'desfazer',
    mapeamento: { Id: 'cliid' }, tiposReais: { cliId: 'int', nome: 'varchar' }
  });
  // Usa a grafia exata do banco, mesmo que a planilha e o mapeamento escrevam diferente.
  assert.match(r.sqlCompleto, /WHERE \[cliId\] = 7\)/);
  assert.match(r.sqlCompleto, /\[nome\] = N'x'/);
});

test('duas colunas mapeadas para o mesmo destino geram erro claro', () => {
  assert.throws(
    () => g.gerarSqlScript([{ a: 1, b: 2 }], { nomeTabela: 't', banco: 'sqlserver', modo: 'inserir', mapeamento: { a: 'x', b: 'x' } }),
    /mesma coluna do banco: x/
  );
});

test('avisos de valores inválidos voltam com linha e coluna', () => {
  const r = g.gerarSqlScript([{ id: '1', qtd: '5' }, { id: '2', qtd: 'cinco' }], {
    nomeTabela: 't', banco: 'postgres', modo: 'inserir', tiposReais: { id: 'integer', qtd: 'integer' }
  });
  assert.equal(r.totalAvisos, 1);
  assert.deepEqual(r.avisos[0], { linha: 3, coluna: 'qtd', valor: 'cinco', motivo: 'não é um número válido' });
});

test('blocos de 500 linhas', () => {
  const linhas = Array.from({ length: 1201 }, (_, i) => ({ id: i + 1 }));
  const r = g.gerarSqlScript(linhas, { nomeTabela: 't', banco: 'mysql', modo: 'criar' });
  assert.equal(r.totalBlocos, 3);
  assert.match(r.blocos[2].titulo, /linhas 1002 a 1202 da planilha/);
});

test('script de consulta do SQL Server funciona em versões antigas (sem STRING_AGG)', () => {
  const ss = g.scriptConsultaEstrutura('dbo.produto', 'sqlserver');
  assert.ok(!ss.includes('STRING_AGG'));
  assert.match(ss, /FOR XML PATH/);
  assert.match(ss, /OBJECT_ID\(N'\[dbo\]\.\[produto\]'\)/);
  const pg = g.scriptConsultaEstrutura("vendas.o'k", 'postgres');
  assert.match(pg, /table_schema = 'vendas'/);
  assert.match(pg, /table_name = 'o''k'/);
});
