// Busca de ID em outra tabela, gravação em tabelas extras e colunas inexistentes.
const test = require('node:test');
const assert = require('node:assert/strict');
const g = require('../src/gerador');

const contar = (texto, trecho) => texto.split(trecho).length - 1;

test('coluna que não existe na tabela fica fora do script, com aviso (evita erro de compilação no SQL Server)', () => {
  const r = g.gerarSqlScript([{ cliId: 1, cliNome: 'Ana', Fone: '62 9999', cliFatFantasia: 'X' }], {
    nomeTabela: 'cliente', banco: 'sqlserver', modo: 'inserir',
    tiposReais: { cliId: 'int', cliNome: 'varchar', cliFone: 'varchar', cliFantasia: 'varchar' }
  });
  assert.ok(!r.sqlCompleto.includes('[Fone]'));
  assert.ok(!r.sqlCompleto.includes('cliFatFantasia]'));
  assert.match(r.avisosGerais[0], /não existem na tabela cliente: Fone, cliFatFantasia/);
  assert.match(r.sqlCompleto, /-- AVISO: Ficaram fora do script/);
});

test('mapeamento com "não migrar" (false) tira a coluna do script', () => {
  const r = g.gerarSqlScript([{ id: 1, lixo: 'x' }], { nomeTabela: 't', banco: 'sqlserver', modo: 'inserir', mapeamento: { lixo: false } });
  assert.ok(!r.sqlCompleto.includes('lixo'));
});

test('busca de ID: CEST vira subconsulta, com zero à esquerda e aviso se não achar (SQL Server)', () => {
  const r = g.gerarSqlScript([{ id: 1, cest: '1.001.00' }, { id: 2, cest: 100200 }, { id: 3, cest: '' }], {
    nomeTabela: 'produto', banco: 'sqlserver', modo: 'inserir', aoErro: 'continuar',
    mapeamento: { id: 'proId', cest: { tipo: 'busca', coluna: 'proCestId', tabela: 'proCEST', campoCodigo: 'cesCodigo', campoId: 'cesId', digitos: 7, rotulo: 'CEST' } }
  });
  assert.match(r.sqlCompleto, /\[proCestId\] = COALESCE\(\(SELECT TOP 1 \[cesId\] FROM \[proCEST\] WHERE \[cesCodigo\] = N'0100100'\), \[proCestId\]\)/);
  assert.match(r.sqlCompleto, /WHERE \[cesCodigo\] = N'0100200'/);
  // Códigos não encontrados: uma consulta só no início do bloco (não um IF/PRINT por linha).
  assert.match(r.sqlCompleto, /SELECT v\.linha AS \[Linha da planilha\], CASE v\.k WHEN 1 THEN N'CEST' END AS \[Coluna\]/);
  assert.match(r.sqlCompleto, /\(2, 1, N'0100100'\),\n\(3, 1, N'0100200'\)\n\) v\(linha, k, codigo\)/);
  assert.match(r.sqlCompleto, /WHERE \(v\.k = 1 AND NOT EXISTS \(SELECT 1 FROM \[proCEST\] x WHERE x\.\[cesCodigo\] = v\.codigo\)\)/);
  assert.ok(!r.sqlCompleto.includes('PRINT N\'Linha 2 da planilha: CEST'));
  // Linha 4 (CEST vazio): NULL e nenhum aviso.
  assert.ok(!r.sqlCompleto.includes('Linha 4 da planilha: CEST'));
  assert.match(r.sqlCompleto, /-- Busca de ID: cest -> proCestId \(proCEST\.cesCodigo\)/);
});

test('busca de ID no PostgreSQL usa LIMIT e o aviso vai como NOTICE dentro do bloco DO', () => {
  const r = g.gerarSqlScript([{ id: 1, cest: '0100100' }], {
    nomeTabela: 'produto', banco: 'postgres', modo: 'inserir', aoErro: 'desfazer',
    mapeamento: { cest: { tipo: 'busca', coluna: 'cest_id', tabela: 'cest', campoCodigo: 'codigo', campoId: 'id' } }
  });
  assert.match(r.sqlCompleto, /\(SELECT "id" FROM "cest" WHERE "codigo" = '0100100' LIMIT 1\)/);
  assert.match(r.sqlCompleto, /DO \$mig\$ BEGIN\n {2}IF NOT EXISTS \(SELECT 1 FROM "cest" WHERE "codigo" = '0100100'\) THEN RAISE NOTICE '%', 'Linha 2/);
  assert.match(r.sqlCompleto, /END \$mig\$;/);
});

test('gravar em outra tabela: código de barras entra em codBarras ligado pela chave, sem duplicar', () => {
  const r = g.gerarSqlScript([{ id: 10, nome: 'Sabão', ean: '7891234567895' }, { id: 11, nome: 'Água', ean: '' }, { id: 12, nome: 'Sal', ean: '111; 222' }], {
    nomeTabela: 'produto', banco: 'sqlserver', modo: 'inserir', aoErro: 'continuar',
    mapeamento: { id: 'proId', nome: 'proDescricao', ean: { tipo: 'extra', tabela: 'codBarras', coluna: 'cdbCodigo', transformar: 'texto' } },
    extras: { codBarras: { vinculo: 'cdbIdProd' } }
  });
  assert.match(r.sqlCompleto, /IF NOT EXISTS \(SELECT 1 FROM \[codBarras\] WHERE \[cdbIdProd\] = 10 AND \[cdbCodigo\] = N'7891234567895'\)\n {2}INSERT INTO \[codBarras\] \(\[cdbIdProd\], \[cdbCodigo\]\) VALUES \(10, N'7891234567895'\);/);
  // Linha sem código de barras não grava nada; "111; 222" vira dois registros.
  assert.equal(contar(r.sqlCompleto, 'INSERT INTO [codBarras]'), 3);
  assert.match(r.sqlCompleto, /VALUES \(12, N'222'\)/);
  // Com tabela extra, a linha inteira é uma transação: ou entra tudo, ou nada.
  assert.match(r.sqlCompleto, /BEGIN TRY BEGIN TRANSACTION;\n/);
  assert.match(r.sqlCompleto, /IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;/);
  assert.match(r.sqlCompleto, /-- Grava também em: codBarras \(cdbCodigo\)/);
});

test('tabela extra sem coluna de vínculo dá erro claro', () => {
  assert.throws(() => g.gerarSqlScript([{ id: 1, ean: '1' }], {
    nomeTabela: 'p', banco: 'sqlserver', modo: 'inserir', mapeamento: { ean: { tipo: 'extra', tabela: 'cb', coluna: 'cod' } }
  }), /coluna de vínculo da tabela cb/);
});

test('gravar em outra tabela no MySQL e no PostgreSQL', () => {
  const cfg = {
    nomeTabela: 'produto', modo: 'inserir', aoErro: 'desfazer',
    mapeamento: { ean: { tipo: 'extra', tabela: 'barras', coluna: 'codigo', transformar: 'texto' } },
    extras: { barras: { vinculo: 'produto_id' } }
  };
  const my = g.gerarSqlScript([{ id: 5, ean: '789' }], { ...cfg, banco: 'mysql' });
  assert.match(my.sqlCompleto, /INSERT INTO `barras` \(`produto_id`, `codigo`\) SELECT 5, '789' FROM DUAL WHERE NOT EXISTS \(SELECT 1 FROM `barras` WHERE `produto_id` = 5 AND `codigo` = '789'\);/);
  const pg = g.gerarSqlScript([{ id: 5, ean: '789' }], { ...cfg, banco: 'postgres' });
  assert.match(pg.sqlCompleto, /IF NOT EXISTS \(SELECT 1 FROM "barras" WHERE "produto_id" = 5 AND "codigo" = '789'\) THEN\n {4}INSERT INTO "barras"/);
});

test('transformações', () => {
  assert.equal(g.transformarValor('123.456.789-0', 'cpfcnpj'), '01234567890');
  assert.equal(g.transformarValor(12345678000190, 'pfpj'), 1);
  assert.equal(g.transformarValor('123.456.789-01', 'pfpj'), 0);
  assert.equal(g.transformarValor(' cx ', 'maiusculo'), 'CX');
  assert.equal(g.transformarValor('74.954-171', 'digitos'), '74954171');
  assert.equal(g.codigoBusca(38089429, { digitos: 8 }), '38089429');
  assert.equal(g.codigoBusca('0101.21.00', { digitos: 8 }), '01012100');
  assert.equal(g.codigoBusca('   ', { digitos: 8 }), null);
});

test('mapeamento inválido vindo da tela gera erro claro', () => {
  assert.throws(() => g.resolverAlvos('x', { tipo: 'busca', coluna: 'a' }), /tabela onde buscar o ID/);
  assert.throws(() => g.resolverAlvos('x', { tipo: 'outro' }), /Tipo de mapeamento desconhecido/);
});

test('produto com CEST buscado pelo código e vários códigos de barras, em qualquer banco', () => {
  const linhas = [{ id: 25, nome: 'Detergente', cest: '11.001.00', ean: '7891234567895;7891234567888' }];
  const cfg = {
    nomeTabela: 'produto', modo: 'inserir', aoErro: 'continuar',
    tiposReais: { proId: 'int', proDescricao: 'varchar', proCestId: 'int' },
    mapeamento: {
      id: 'proId', nome: 'proDescricao',
      cest: { tipo: 'busca', coluna: 'proCestId', tabela: 'proCEST', campoCodigo: 'cesCodigo', campoId: 'cesId', digitos: 7 },
      ean: { tipo: 'extra', tabela: 'codBarras', coluna: 'cdbCodigo' }
    },
    extras: { codBarras: { vinculo: 'cdbIdProd' } }
  };
  const ss = g.gerarSqlScript(linhas, { ...cfg, banco: 'sqlserver' }).sqlCompleto;
  assert.match(ss, /\(SELECT TOP 1 \[cesId\] FROM \[proCEST\] WHERE \[cesCodigo\] = N'1100100'\)/);
  assert.match(ss, /WHERE \[cdbIdProd\] = 25 AND \[cdbCodigo\] = N'7891234567895'\)/);
  assert.equal(contar(ss, 'INSERT INTO [codBarras]'), 2);
  const my = g.gerarSqlScript(linhas, { ...cfg, banco: 'mysql' }).sqlCompleto;
  assert.match(my, /\(SELECT `cesId` FROM `proCEST` WHERE `cesCodigo` = '1100100' LIMIT 1\)/);
});

test('vínculo com valor fixo: cliente_empresa (cliId, empId = 1) para cada linha, sem duplicar', () => {
  const r = g.gerarSqlScript([{ id: 10034, nome: 'AARON FLORES' }, { id: 3468, nome: 'AARON BRYANT' }], {
    nomeTabela: 'cliente', banco: 'sqlserver', modo: 'inserir', aoErro: 'continuar',
    mapeamento: { id: 'cliId', nome: 'cliNome' },
    extras: { cliente_empresa: { vinculo: 'cliId', fixos: { empId: '1' }, sempre: true } }
  });
  assert.match(r.sqlCompleto, /IF NOT EXISTS \(SELECT 1 FROM \[cliente_empresa\] WHERE \[cliId\] = 10034 AND \[empId\] = 1\)\n {2}INSERT INTO \[cliente_empresa\] \(\[cliId\], \[empId\]\) VALUES \(10034, 1\);/);
  assert.equal(contar(r.sqlCompleto, 'INSERT INTO [cliente_empresa]'), 2);
  assert.match(r.sqlCompleto, /-- Grava também em: cliente_empresa/);
});

test('valor fixo + colunas da planilha: produto_empresa atualiza o preço em vez de duplicar', () => {
  const r = g.gerarSqlScript([{ id: 25, nome: 'Detergente', preco: '3,49' }], {
    nomeTabela: 'produto', banco: 'sqlserver', modo: 'inserir', aoErro: 'desfazer',
    mapeamento: { id: 'proId', nome: 'proDescricao', preco: { tipo: 'extra', tabela: 'produto_empresa', coluna: 'proVenda' } },
    extras: { produto_empresa: { vinculo: 'proId', fixos: { empId: '1' }, sempre: true } }
  });
  assert.match(r.sqlCompleto, /IF EXISTS \(SELECT 1 FROM \[produto_empresa\] WHERE \[proId\] = 25 AND \[empId\] = 1\)\n {2}UPDATE \[produto_empresa\] SET \[proVenda\] = 3\.49 WHERE \[proId\] = 25 AND \[empId\] = 1;\nELSE\n {2}INSERT INTO \[produto_empresa\] \(\[proId\], \[empId\], \[proVenda\]\) VALUES \(25, 1, 3\.49\);/);
});

test('resultado do script de consulta com tabelas de vínculo: colunas e vínculos lidos separados', () => {
  const texto = 'cliId:int;cliNome:varchar;@dbo.cliente_empresa:cliId:empId=1,tipo=2:empId/int|cliLimite/decimal(18,5);#cliCidadeId:dbo.cidade:cidId:cidCodigoIbge:7';
  assert.deepEqual(g.lerEstruturaColada(texto), { cliId: 'int', cliNome: 'varchar' });
  assert.deepEqual(g.lerVinculosColados(texto), [{ tabela: 'dbo.cliente_empresa', vinculo: 'cliId', fixos: { empId: '1', tipo: '2' }, colunas: { empId: 'int', cliLimite: 'decimal(18,5)' } }]);
  assert.deepEqual(g.lerChavesColadas(texto), { cliCidadeId: { tabela: 'dbo.cidade', campoId: 'cidId', campoCodigo: 'cidCodigoIbge', digitos: 7 } });
  // resultado antigo (sem as colunas) continua sendo lido
  assert.deepEqual(g.lerVinculosColados('@x.y:a:b=1')[0].colunas, {});
});

test('script de consulta do SQL Server também procura as tabelas de vínculo', () => {
  const ss = g.scriptConsultaEstrutura('dbo.cliente', 'sqlserver');
  assert.match(ss, /sys\.foreign_keys/);
  assert.match(ss, /CASE WHEN EXISTS \(SELECT 1 FROM ' \+ @nomePai \+ N' p WHERE NOT EXISTS/); // para no primeiro sem vínculo
  assert.match(ss, /sys\.partitions/); // pula pela contagem de linhas as tabelas menores
  assert.match(ss, /SELECT @estrutura \+ @vinculos \+ @chaves \+ ISNULL\(@filhas, N''\)\n {2}\+ N';!' \+ ISNULL\(\(SELECT TOP 1 name FROM sys\.identity_columns WHERE object_id = @obj\), N''\) AS estrutura;$/);
  assert.ok(!ss.includes('STRING_AGG'));
});

test('texto maior que a coluna é cortado, com aviso (evita "dados seriam truncados")', () => {
  const r = g.gerarSqlScript([{ id: 1, tipo: '00 - Mercadoria para Revenda', nome: 'ok' }], {
    nomeTabela: 'produto', banco: 'sqlserver', modo: 'inserir',
    mapeamento: { id: 'proId', tipo: 'proTipo', nome: 'proDescricao' },
    tiposReais: { proId: 'int', proTipo: 'varchar(1)', proDescricao: 'varchar(100)' }
  });
  // "00 - Descrição" que não cabe: fica só o código (sem os zeros que não cabem), com um aviso geral.
  assert.match(r.sqlCompleto, /\[proTipo\] = N'0'/);
  assert.equal(r.totalAvisos, 0);
  assert.match(r.sqlCompleto, /-- AVISO: tipo: ficou só o código antes do " - " em 1 linha\(s\)/);
  // Texto comum que não cabe: cortado, com aviso na lista.
  const c = g.gerarSqlScript([{ id: 1, nome: 'abcdef' }], {
    nomeTabela: 'produto', banco: 'sqlserver', modo: 'inserir', mapeamento: { id: 'proId', nome: 'proDescricao' }, tiposReais: { proId: 'int', proDescricao: 'varchar(3)' }
  });
  assert.match(c.sqlCompleto, /\[proDescricao\] = N'abc'/);
  assert.deepEqual(c.avisos[0], { linha: 2, coluna: 'nome', valor: 'abcdef', motivo: 'maior que a coluna (3 caracteres): foi cortado' });
  assert.equal(g.formatarValor('101 - Tributada', 'sqlserver', 'varchar(3)').sql, "N'101'");
  assert.equal(g.formatarValor('07 - Material', 'sqlserver', 'varchar(1)').sql, "N'7'");
  // nvarchar(max) e text não têm limite
  assert.equal(g.formatarValor('x'.repeat(5000), 'sqlserver', 'nvarchar(max)').aviso, undefined);
});

test('script de consulta do SQL Server traz o tamanho das colunas de texto', () => {
  const ss = g.scriptConsultaEstrutura('produto', 'sqlserver');
  assert.match(ss, /CAST\(c\.max_length AS varchar\(10\)\)/);
  assert.match(ss, /BETWEEN 1 AND 3/); // vínculo precisa de outra coluna obrigatória (ex: empId)
});

test('tabela extra usa o tipo da coluna vindo do script de consulta (código "0" vai como texto)', () => {
  const r = g.gerarSqlScript([{ id: 1, cod: 0, venda: '20,5', ean: '7891234567895' }], {
    nomeTabela: 'produto', banco: 'sqlserver', modo: 'inserir', aoErro: 'desfazer',
    mapeamento: {
      id: 'proId',
      cod: { tipo: 'extra', tabela: 'produto_empresa', coluna: 'proCodigo' },
      venda: { tipo: 'extra', tabela: 'produto_empresa', coluna: 'proVenda' },
      ean: { tipo: 'extra', tabela: 'codBarras', coluna: 'cdbCodigo' }
    },
    extras: {
      produto_empresa: { vinculo: 'proId', fixos: { empId: '1' }, sempre: true, tipos: { proCodigo: 'varchar(50)', proVenda: 'decimal(18,5)', empId: 'int' } },
      codBarras: { vinculo: 'cdbIdProd', tipos: { cdbCodigo: 'varchar(20)' } }
    }
  });
  assert.match(r.sqlCompleto, /\[proCodigo\] = N'0', \[proVenda\] = 20\.5/);
  assert.match(r.sqlCompleto, /INSERT INTO \[codBarras\] \(\[cdbIdProd\], \[cdbCodigo\]\) VALUES \(1, N'7891234567895'\)/);
});

test('resultado colado com tabelas filhas (&) e chaves (#): só as colunas viram estrutura', () => {
  assert.deepEqual(g.lerEstruturaColada('a:int;&dbo.codBarras:cdbIdProd:cdbCodigo/varchar(20);#b:dbo.x:id:cod:'), { a: 'int' });
});

test('busca de ID que não acha não apaga o valor que o cadastro já tem (UPDATE)', () => {
  const cfg = {
    nomeTabela: 'produto', modo: 'inserir', aoErro: 'desfazer',
    mapeamento: { id: 'pro_id', cest: { tipo: 'busca', coluna: 'cest_id', tabela: 'cest', campoCodigo: 'codigo', campoId: 'id' } }
  };
  const linhas = [{ id: 1, cest: '9999999' }];
  assert.match(g.gerarSqlScript(linhas, { ...cfg, banco: 'sqlserver' }).sqlCompleto, /UPDATE \[produto\] SET \[cest_id\] = COALESCE\(\(SELECT TOP 1 \[id\] FROM \[cest\] WHERE \[codigo\] = N'9999999'\), \[cest_id\]\)/);
  assert.match(g.gerarSqlScript(linhas, { ...cfg, banco: 'postgres' }).sqlCompleto, /DO UPDATE SET "cest_id" = COALESCE\(EXCLUDED\."cest_id", "produto"\."cest_id"\)/);
  assert.match(g.gerarSqlScript(linhas, { ...cfg, banco: 'mysql' }).sqlCompleto, /`cest_id` = COALESCE\(VALUES\(`cest_id`\), `cest_id`\)/);
});

test('tabela filha com "a planilha substitui": apaga os códigos antigos do registro, e só quando a célula tem valor', () => {
  const r = g.gerarSqlScript([{ id: 2990, ean: '9780201379624' }, { id: 2991, ean: '' }], {
    nomeTabela: 'produto', banco: 'sqlserver', modo: 'inserir', aoErro: 'desfazer',
    mapeamento: { id: 'proId', ean: { tipo: 'extra', tabela: 'codBarras', coluna: 'cdbCodigo' } },
    extras: { codBarras: { vinculo: 'cdbIdProd', substituir: true, tipos: { cdbCodigo: 'varchar(20)' } } }
  });
  assert.match(r.sqlCompleto, /DELETE FROM \[codBarras\] WHERE \[cdbIdProd\] = 2990 AND \[cdbCodigo\] NOT IN \(N'9780201379624'\);\nIF NOT EXISTS/);
  assert.ok(!r.sqlCompleto.includes('[cdbIdProd] = 2991'));
});

test('Substituir no SQL Server confere antes se outras tabelas (ex: vendas) apontam para os registros', () => {
  const r = g.gerarSqlScript([{ id: 1, nome: 'x', ean: '789' }], {
    nomeTabela: 'produto', banco: 'sqlserver', modo: 'substituir',
    mapeamento: { id: 'proId', nome: 'proDescricao', ean: { tipo: 'extra', tabela: 'dbo.codBarras', coluna: 'cdbCodigo' } },
    extras: { 'dbo.codBarras': { vinculo: 'cdbIdProd' } }
  });
  const s = r.sqlCompleto;
  assert.match(s, /fk\.referenced_object_id = OBJECT_ID\(N'\[produto\]'\)/);
  assert.match(s, /NOT IN \(ISNULL\(OBJECT_ID\(N'\[dbo\]\.\[codBarras\]'\), 0\)\)/);
  assert.match(s, /RAISERROR\(N'Substituir cancelado: a tabela %s tem registros ligados/);
  // a conferência vem antes de qualquer DELETE
  assert.ok(s.indexOf('Substituir cancelado') < s.indexOf('DELETE FROM [dbo].[codBarras] WHERE [cdbIdProd] IN'));
  assert.ok(s.indexOf('BEGIN TRANSACTION') < s.indexOf('DECLARE @mig_ref'));
});

test('transformação "absoluto": valor sempre positivo', () => {
  assert.equal(g.transformarValor(-150.5, 'absoluto'), 150.5);
  assert.equal(g.transformarValor('-1.234,56', 'absoluto'), '1.234,56');
  assert.equal(g.transformarValor('(80,00)', 'absoluto'), '80,00');
  const r = g.gerarSqlScript([{ id: 1, valor: '-1.234,56' }], {
    nomeTabela: 'conta', banco: 'sqlserver', modo: 'inserir',
    mapeamento: { valor: { tipo: 'coluna', coluna: 'valor', transformar: 'absoluto' } }, tiposReais: { id: 'int', valor: 'decimal(18,2)' }
  });
  assert.match(r.sqlCompleto, /\[valor\] = 1234\.56/);
});

test('chave em tabela de vínculo (SQL Server): acha o produto pelo código em produto_empresa', () => {
  const r = g.gerarSqlScript([{ CODIGO: 1383, DESCRICAO: 'LUVA', ESTOQUE: 323 }], {
    nomeTabela: 'produto', banco: 'sqlserver', modo: 'inserir', aoErro: 'continuar', colunaChave: 'CODIGO', identidade: 'proId',
    tiposReais: { proId: 'int', proDescricao: 'varchar(100)' },
    mapeamento: {
      CODIGO: { tipo: 'extra', tabela: 'dbo.produto_empresa', coluna: 'proCodigo' },
      DESCRICAO: 'proDescricao',
      ESTOQUE: { tipo: 'extra', tabela: 'dbo.produto_empresa', coluna: 'proEstoqueAtual' }
    },
    extras: { 'dbo.produto_empresa': { vinculo: 'proId', fixos: { empId: '1' }, sempre: true, tipos: { proCodigo: 'varchar(20)', empId: 'int', proEstoqueAtual: 'decimal(18,5)' } } }
  });
  const s = r.sqlCompleto;
  assert.match(s, /IF EXISTS \(SELECT 1 FROM \[dbo\]\.\[produto_empresa\] WHERE \[proCodigo\] = N'1383' AND \[empId\] = 1\)\n {2}UPDATE \[produto\] SET \[proDescricao\] = N'LUVA' WHERE \[proId\] = \(SELECT TOP 1 \[proId\] FROM \[dbo\]\.\[produto_empresa\] WHERE \[proCodigo\] = N'1383' AND \[empId\] = 1\);/);
  assert.match(s, /INSERT INTO \[produto\] \(\[proDescricao\]\) VALUES \(N'LUVA'\);\n {2}INSERT INTO \[dbo\]\.\[produto_empresa\] \(\[proId\], \[empId\], \[proCodigo\]\) VALUES \(SCOPE_IDENTITY\(\), 1, N'1383'\);/);
  assert.match(s, /UPDATE \[dbo\]\.\[produto_empresa\] SET \[proEstoqueAtual\] = 323 WHERE \[proCodigo\] = N'1383' AND \[empId\] = 1;/);
  assert.match(s, /BEGIN TRY BEGIN TRANSACTION;/);
  assert.match(s, /-- Coluna chave: CODIGO -> dbo\.produto_empresa\.proCodigo/);
  // Resultado antigo do script de consulta (não diz se proId é IDENTITY): decide na hora.
  const antigo = g.gerarSqlScript([{ CODIGO: 1, DESCRICAO: 'X' }], {
    nomeTabela: 'produto', banco: 'sqlserver', modo: 'inserir', colunaChave: 'CODIGO',
    mapeamento: { CODIGO: { tipo: 'extra', tabela: 'produto_empresa', coluna: 'proCodigo' }, DESCRICAO: 'proDescricao' },
    extras: { produto_empresa: { vinculo: 'proId', fixos: { empId: '1' }, sempre: true } }
  });
  assert.match(antigo.sqlCompleto, /IF COLUMNPROPERTY\(OBJECT_ID\(N'\[produto\]'\), N'proId', 'IsIdentity'\) = 1/);
  assert.match(antigo.sqlCompleto, /VALUES \(\(SELECT ISNULL\(MAX\(\[proId\]\), 0\) \+ 1 FROM \[produto\]\), N'X'\)/);
});

test('coluna chave muito repetida (ex: UN) para com erro claro', () => {
  const linhas = [1, 2, 3, 4].map(i => ({ cod: i, un: 'UN' }));
  assert.throws(() => g.gerarSqlScript(linhas, { nomeTabela: 'produto', banco: 'sqlserver', modo: 'inserir', colunaChave: 'un' }),
    /A coluna chave "un" se repete muito na planilha \(ex: "un" em 4 linhas\)/);
  const r = g.gerarSqlScript([{ cod: 1 }, { cod: 1 }, { cod: 2 }], { nomeTabela: 'p', banco: 'sqlserver', modo: 'inserir', colunaChave: 'cod' });
  assert.match(r.sqlCompleto, /-- AVISO: A coluna chave "cod" tem valores repetidos/);
});

test('script grande é dividido também pelo tamanho, para não travar o editor', () => {
  const linhas = Array.from({ length: 400 }, (_, i) => ({ id: i + 1, texto: 'x'.repeat(2000) }));
  const r = g.gerarSqlScript(linhas, { nomeTabela: 't', banco: 'sqlserver', modo: 'inserir' });
  assert.ok(r.blocos.length >= 3);
  for (const b of r.blocos) assert.ok(b.sql.length < 320000);
  assert.match(r.blocos[1].titulo, /^Bloco 2 de \d+ \(linhas \d+ a \d+ da planilha\)$/);
  assert.equal(contar(r.sqlCompleto, 'BEGIN TRY'), 400);
});
