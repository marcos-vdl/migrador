// Gerador de scripts SQL a partir das linhas de uma planilha.
// Módulo "puro": não lê arquivo, não sobe servidor, não depende do Electron.
// Por isso dá pra testar cada regra isoladamente (veja test/gerador.test.js).
const { ErroUsuario } = require('./erros');

const BANCOS = ['sqlserver', 'mysql', 'postgres'];
const MODOS = ['criar', 'inserir', 'substituir'];
const TAMANHO_BLOCO = 500;
const MAX_AVISOS = 300;

// ------------------------------------------------------------------
// NOMES (tabelas e colunas)
// ------------------------------------------------------------------

// Embrulha um nome no delimitador do banco, dobrando o próprio delimitador
// se ele aparecer dentro do nome. Assim um cabeçalho como  id]; DROP TABLE x;--
// vira só um nome de coluna esquisito, e não um comando a mais no script.
function citarIdentificador(nome, banco) {
  const limpo = String(nome).trim();
  if (!limpo) throw new ErroUsuario('Existe uma coluna ou tabela com o nome vazio.');
  if (banco === 'sqlserver') return `[${limpo.replace(/]/g, ']]')}]`;
  if (banco === 'postgres') return `"${limpo.replace(/"/g, '""')}"`;
  return '`' + limpo.replace(/`/g, '``') + '`';
}

// Separa "schema.tabela" (ou "banco.schema.tabela" no SQL Server) em partes,
// respeitando nomes já delimitados: [dbo].[minha tabela], "public"."x", `db`.`x`.
function separarNomeTabela(texto) {
  const entrada = String(texto || '').trim();
  if (!entrada) throw new ErroUsuario('Informe o nome da tabela de destino.');

  const partes = [];
  let atual = '';
  let fechamento = null;
  for (let i = 0; i < entrada.length; i++) {
    const c = entrada[i];
    if (fechamento) {
      if (c === fechamento) {
        if (entrada[i + 1] === fechamento) { atual += c; i++; } else { fechamento = null; }
      } else {
        atual += c;
      }
      continue;
    }
    if (c === '[') { fechamento = ']'; continue; }
    if (c === '"') { fechamento = '"'; continue; }
    if (c === '`') { fechamento = '`'; continue; }
    if (c === '.') { partes.push(atual.trim()); atual = ''; continue; }
    atual += c;
  }
  if (fechamento) throw new ErroUsuario('O nome da tabela tem um delimitador aberto e não fechado.');
  partes.push(atual.trim());

  if (partes.some(p => !p)) throw new ErroUsuario('O nome da tabela está incompleto (sobrou um ponto sem nome).');
  if (partes.length > 3) throw new ErroUsuario('Use no máximo banco.schema.tabela no nome da tabela.');
  return partes;
}

function citarTabela(texto, banco) {
  return separarNomeTabela(texto).map(p => citarIdentificador(p, banco)).join('.');
}

// Texto entre aspas simples, com as aspas internas dobradas.
function literalTexto(texto, banco) {
  let s = String(texto);
  if (banco === 'mysql') s = s.replace(/\\/g, '\\\\');
  s = s.replace(/'/g, "''");
  return `${banco === 'sqlserver' ? 'N' : ''}'${s}'`;
}

// ------------------------------------------------------------------
// NÚMEROS
// ------------------------------------------------------------------

// Código com zero à esquerda (NCM, CEST, código de barras): nunca vira número.
function pareceCodigoComZeroEsquerda(texto) {
  return /^[-+]?0\d/.test(String(texto).trim());
}

// Lê um número escrito como texto, de forma ESTRITA. Aceita só dígitos com sinal,
// separador decimal e separador de milhar no formato escolhido.
// Recusa hexadecimal (0x1A), notação científica (12E4), espaços no meio, etc.
// Devolve o número normalizado como TEXTO ("1234.56"), pra não perder precisão
// em valores grandes ou com muitas casas; ou null se não for número.
function lerNumeroTexto(texto, formato = 'br') {
  const s = String(texto).trim();
  if (!s) return null;
  const sinal = s[0] === '-' ? '-' : '';
  const corpo = s.replace(/^[-+]/, '');
  let normal = null;

  if (formato === 'us') {
    if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(corpo)) normal = corpo.replace(/,/g, '');
    else if (/^\d+(\.\d+)?$/.test(corpo)) normal = corpo;
    else if (/^\d+,\d+$/.test(corpo)) normal = corpo.replace(',', '.');
  } else {
    if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(corpo)) normal = corpo.replace(/\./g, '').replace(',', '.');
    else if (/^\d+(,\d+)?$/.test(corpo)) normal = corpo.replace(',', '.');
    else if (/^\d+\.\d+$/.test(corpo)) normal = corpo; // ex: "0.00000" exportado por outro sistema
  }

  if (normal === null) return null;
  normal = normal.replace(/^0+(?=\d)/, '');
  return sinal && /[1-9]/.test(normal) ? sinal + normal : normal;
}

// Número do JavaScript (célula numérica do Excel) em texto SQL, sem notação científica.
function numeroParaTexto(n) {
  if (!Number.isFinite(n)) return null;
  if (Number.isInteger(n) && Math.abs(n) < 1e21) return BigInt(n).toString();
  return n.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 });
}

// ------------------------------------------------------------------
// DATAS E BOOLEANOS
// ------------------------------------------------------------------

const pad = n => String(n).padStart(2, '0');

function partesData(date) {
  return {
    a: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate(),
    h: date.getUTCHours(), mi: date.getUTCMinutes(), s: date.getUTCSeconds()
  };
}

function dataValida(a, m, d, h = 0, mi = 0, s = 0) {
  if (a < 1753 || a > 9999 || m < 1 || m > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return null;
  const dt = new Date(Date.UTC(a, m - 1, d, h, mi, s));
  if (dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null; // 31/02, por exemplo
  return dt;
}

// Datas escritas como texto. Aceita só formatos sem ambiguidade para o Brasil:
// dd/mm/aaaa (com ou sem hora) e aaaa-mm-dd (com ou sem hora).
function lerDataTexto(texto) {
  const s = String(texto).trim();
  let m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) return dataValida(+m[3], +m[2], +m[1], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) return dataValida(+m[1], +m[2], +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  return null;
}

// Número de série do Excel (dias desde 30/12/1899), para célula de data sem formato.
function dataDoSerialExcel(n) {
  if (!Number.isFinite(n) || n < 1 || n > 2958465) return null;
  return new Date(Math.round((n - 25569) * 86400) * 1000);
}

function temHora(date) {
  return date.getUTCHours() !== 0 || date.getUTCMinutes() !== 0 || date.getUTCSeconds() !== 0;
}

// Data em literal SQL sem ambiguidade de idioma.
// No SQL Server, '2024-12-25' é lido como ano-DIA-mês numa coluna DATETIME quando o
// servidor está em DATEFORMAT dmy. 'aaaammdd' e 'aaaa-mm-ddThh:mm:ss' não têm esse problema.
function literalData(date, banco) {
  const p = partesData(date);
  const dia = `${p.a}-${pad(p.m)}-${pad(p.d)}`;
  const hora = `${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}`;
  if (banco === 'sqlserver') {
    return temHora(date) ? `'${dia}T${hora}'` : `'${p.a}${pad(p.m)}${pad(p.d)}'`;
  }
  return temHora(date) ? `'${dia} ${hora}'` : `'${dia}'`;
}

// Data como texto legível (para gravar numa coluna de texto).
function textoData(date) {
  const p = partesData(date);
  const dia = `${p.a}-${pad(p.m)}-${pad(p.d)}`;
  return temHora(date) ? `${dia} ${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}` : dia;
}

const VERDADEIROS = ['1', 'true', 't', 'sim', 's', 'yes', 'y', 'verdadeiro', 'v', 'x'];
const FALSOS = ['0', 'false', 'f', 'nao', 'não', 'n', 'no', 'falso'];

function lerBooleano(val) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val === 1 ? true : val === 0 ? false : null;
  const s = String(val).trim().toLowerCase();
  if (VERDADEIROS.includes(s)) return true;
  if (FALSOS.includes(s)) return false;
  return null;
}

function literalBooleano(b, banco) {
  if (banco === 'postgres') return b ? 'TRUE' : 'FALSE';
  return b ? '1' : '0';
}

// ------------------------------------------------------------------
// TIPOS
// ------------------------------------------------------------------

// Classifica o tipo REAL de uma coluna do banco de destino (colado pelo usuário).
function categoriaDoTipo(tipo) {
  if (!tipo) return null;
  const t = String(tipo).toLowerCase().trim();
  if (/^(bit|bool|boolean)$/.test(t) || /^tinyint\(1\)$/.test(t)) return 'booleano';
  if (/interval/.test(t)) return null;
  if (/date|time/.test(t)) return 'data';
  if (/char|text|string|uuid|uniqueidentifier|json|xml|enum|clob/.test(t)) return 'texto';
  if (/int|dec|numeric|float|real|money|double|number/.test(t)) return 'numero';
  return null;
}

// Formata um valor da planilha como literal SQL.
// Devolve { sql, problema }: "problema" explica por que o valor virou NULL.
function formatarValor(val, banco, tipo, formato = 'br') {
  if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) {
    return { sql: 'NULL' };
  }

  const categoria = categoriaDoTipo(tipo);

  if (categoria === 'texto') {
    let texto;
    if (val instanceof Date) texto = textoData(val);
    else if (typeof val === 'number') texto = numeroParaTexto(val);
    else texto = String(val);
    return { sql: literalTexto(texto, banco) };
  }

  if (categoria === 'numero') {
    if (typeof val === 'number') return { sql: numeroParaTexto(val) };
    if (typeof val === 'boolean') return { sql: val ? '1' : '0' };
    const n = lerNumeroTexto(val, formato);
    if (n !== null) return { sql: n };
    return { sql: 'NULL', problema: 'não é um número válido' };
  }

  if (categoria === 'booleano') {
    const b = lerBooleano(val);
    if (b !== null) return { sql: literalBooleano(b, banco) };
    return { sql: 'NULL', problema: 'não é verdadeiro/falso' };
  }

  if (categoria === 'data') {
    let dt = null;
    if (val instanceof Date) dt = val;
    else if (typeof val === 'number') dt = dataDoSerialExcel(val);
    else dt = lerDataTexto(val);
    if (dt) return { sql: literalData(dt, banco) };
    return { sql: 'NULL', problema: 'não é uma data válida (use dd/mm/aaaa ou aaaa-mm-dd)' };
  }

  // Sem tipo conhecido: deduz pelo próprio valor.
  if (val instanceof Date) return { sql: literalData(val, banco) };
  if (typeof val === 'boolean') return { sql: literalBooleano(val, banco) };
  if (typeof val === 'number') return { sql: numeroParaTexto(val) };

  const texto = String(val);
  if (!pareceCodigoComZeroEsquerda(texto)) {
    const n = lerNumeroTexto(texto, formato);
    if (n !== null) return { sql: n };
  }
  return { sql: literalTexto(texto, banco) };
}

// Escolhe o tipo de cada coluna no modo "Criar do zero", olhando todos os valores.
function inferirTipoColuna(valores, banco, { formato = 'br', chavePrimaria = false } = {}) {
  let temDado = false;
  const visto = { booleano: 0, data: 0, numero: 0, texto: 0 };
  let comHora = false;
  let inteiro = true;
  let casas = 0;
  let digitosInteiros = 1;
  let maiorInteiro = 0n;

  const anotarNumero = (normal) => {
    visto.numero++;
    const [parteInt, parteDec = ''] = normal.replace('-', '').split('.');
    if (parteDec.length > 0) { inteiro = false; casas = Math.max(casas, parteDec.length); }
    digitosInteiros = Math.max(digitosInteiros, parteInt.length);
    if (parteDec.length === 0) {
      const abs = BigInt(parteInt);
      if (abs > maiorInteiro) maiorInteiro = abs;
    }
  };

  for (const val of valores) {
    if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) continue;
    temDado = true;

    if (typeof val === 'boolean') { visto.booleano++; continue; }
    if (val instanceof Date) { visto.data++; if (temHora(val)) comHora = true; continue; }
    if (typeof val === 'number') { anotarNumero(numeroParaTexto(val)); continue; }

    const texto = String(val).trim();
    const dt = lerDataTexto(texto);
    if (dt) { visto.data++; if (temHora(dt)) comHora = true; continue; }
    if (pareceCodigoComZeroEsquerda(texto)) { visto.texto++; continue; }
    const n = lerNumeroTexto(texto, formato);
    if (n !== null) { anotarNumero(n); continue; }
    visto.texto++;
  }

  const tipoTexto = () => {
    if (chavePrimaria) return banco === 'sqlserver' ? 'NVARCHAR(450)' : banco === 'mysql' ? 'VARCHAR(255)' : 'TEXT';
    return banco === 'sqlserver' ? 'NVARCHAR(MAX)' : 'TEXT';
  };

  if (!temDado) return chavePrimaria ? tipoTexto() : (banco === 'sqlserver' ? 'NVARCHAR(255)' : 'VARCHAR(255)');

  const tiposVistos = Object.keys(visto).filter(k => visto[k] > 0);
  if (tiposVistos.length !== 1) return tipoTexto();

  switch (tiposVistos[0]) {
    case 'booleano':
      return banco === 'sqlserver' ? 'BIT' : banco === 'postgres' ? 'BOOLEAN' : 'TINYINT(1)';
    case 'data':
      if (banco === 'sqlserver') return comHora ? 'DATETIME2' : 'DATE';
      if (banco === 'postgres') return comHora ? 'TIMESTAMP' : 'DATE';
      return comHora ? 'DATETIME' : 'DATE';
    case 'numero': {
      if (inteiro) {
        if (maiorInteiro <= 2147483647n) return banco === 'postgres' ? 'INTEGER' : 'INT';
        if (maiorInteiro <= 9223372036854775807n) return 'BIGINT';
      }
      const escala = Math.max(2, casas);
      const precisao = Math.min(38, Math.max(18, digitosInteiros + escala));
      return `${banco === 'postgres' ? 'NUMERIC' : 'DECIMAL'}(${precisao},${Math.min(escala, precisao)})`;
    }
    default:
      return tipoTexto();
  }
}

// ------------------------------------------------------------------
// SCRIPT
// ------------------------------------------------------------------

function normalizarModo(modo) {
  const m = String(modo || '').toLowerCase().trim();
  if (m.includes('criar')) return 'criar';
  if (m.includes('substituir')) return 'substituir';
  return 'inserir';
}

// Escolhe um delimitador $tag$ do PostgreSQL que não aparece em nenhum valor.
function escolherTagDolar(linhas) {
  const tudo = JSON.stringify(linhas);
  let tag = 'mig';
  let i = 0;
  while (tudo.includes(`$${tag}$`)) tag = `mig${++i}`;
  return `$${tag}$`;
}

/**
 * Gera o script de migração.
 * @param {object[]} linhas  linhas da planilha (cada uma é { coluna: valor })
 * @param {object}   cfg
 *   nomeTabela, banco ('sqlserver'|'mysql'|'postgres'), modo ('criar'|'inserir'|'substituir'),
 *   colunas (nomes da planilha a incluir), colunaChave, tiposReais ({ colunaDestino: tipo }),
 *   mapeamento ({ colunaPlanilha: colunaDestino }), formatoNumero ('br'|'us'),
 *   aoErro ('continuar'|'desfazer'), criarChavePrimaria (bool)
 */
function gerarSqlScript(linhas, cfg = {}) {
  if (!Array.isArray(linhas) || linhas.length === 0) {
    throw new ErroUsuario('A planilha está vazia ou não possui dados válidos.');
  }

  const banco = cfg.banco || 'sqlserver';
  if (!BANCOS.includes(banco)) throw new ErroUsuario(`Banco de dados não suportado: ${banco}`);
  const modo = normalizarModo(cfg.modo);
  const formato = cfg.formatoNumero === 'us' ? 'us' : 'br';
  // Substituir apaga a tabela antes de inserir: se metade das linhas falhar, o
  // usuário perde dados. Por isso esse modo é sempre "tudo ou nada".
  const aoErro = modo === 'substituir' ? 'desfazer' : (cfg.aoErro === 'desfazer' ? 'desfazer' : 'continuar');
  const criarChavePrimaria = cfg.criarChavePrimaria !== false;
  const mapeamento = cfg.mapeamento || {};
  const destino = (col) => (mapeamento[col] && String(mapeamento[col]).trim()) || col;

  const tabela = citarTabela(cfg.nomeTabela || 'minha_tabela', banco);
  const tabelaTexto = literalTexto(tabela, banco); // para OBJECT_ID(N'[dbo].[x]')

  // Colunas: as da primeira linha, filtradas pela seleção do usuário (na ordem da planilha).
  let colunas = Object.keys(linhas[0]);
  if (Array.isArray(cfg.colunas) && cfg.colunas.length > 0) {
    colunas = colunas.filter(c => cfg.colunas.includes(c));
  }
  if (colunas.length === 0) throw new ErroUsuario('Nenhuma coluna foi selecionada para gerar o script.');

  const nomesDestino = colunas.map(destino);
  const repetida = nomesDestino.find((n, i) => nomesDestino.findIndex(x => x.toLowerCase() === n.toLowerCase()) !== i);
  if (repetida) throw new ErroUsuario(`Duas colunas da planilha foram mapeadas para a mesma coluna do banco: ${repetida}`);

  const colunaPk = cfg.colunaChave && colunas.includes(cfg.colunaChave) ? cfg.colunaChave : colunas[0];
  const pkDestino = destino(colunaPk);
  const citar = (col) => citarIdentificador(destino(col), banco);
  const pkCitada = citar(colunaPk);

  // Tipos usados para formatar os valores: no modo "criar", os que o próprio
  // script vai criar; nos outros, os tipos reais colados pelo usuário (se houver).
  const tipos = {};
  const avisosGerais = [];
  let pkNaCriacao = false;

  if (modo === 'criar') {
    const valoresPk = linhas.map(l => l[colunaPk]);
    const vazios = valoresPk.filter(v => v === null || v === undefined || String(v).trim() === '').length;
    const distintos = new Set(valoresPk.map(v => (v instanceof Date ? v.toISOString() : String(v).trim().toLowerCase())));
    if (criarChavePrimaria) {
      if (vazios > 0) avisosGerais.push(`A coluna chave "${colunaPk}" tem ${vazios} valor(es) vazio(s), então a tabela foi criada sem chave primária.`);
      else if (distintos.size !== valoresPk.length) avisosGerais.push(`A coluna chave "${colunaPk}" tem valores repetidos, então a tabela foi criada sem chave primária.`);
      else pkNaCriacao = true;
    }
    for (const col of colunas) {
      tipos[col] = inferirTipoColuna(linhas.map(l => l[col]), banco, { formato, chavePrimaria: pkNaCriacao && col === colunaPk });
    }
  } else {
    const reais = cfg.tiposReais || {};
    const reaisMinusculo = {};
    for (const [k, v] of Object.entries(reais)) reaisMinusculo[k.toLowerCase()] = v;
    for (const col of colunas) tipos[col] = reaisMinusculo[destino(col).toLowerCase()] || null;
  }

  // Avisos por linha (valor que não pôde ser convertido).
  const avisos = [];
  let totalAvisos = 0;
  const valor = (linha, col, numLinha) => {
    const r = formatarValor(linha[col], banco, tipos[col], formato);
    if (r.problema) {
      totalAvisos++;
      if (avisos.length < MAX_AVISOS) {
        avisos.push({ linha: numLinha, coluna: col, valor: String(linha[col]), motivo: r.problema });
      }
    }
    return r.sql;
  };

  // ---------------- CABEÇALHO ----------------
  const L = [];
  L.push('-- Script de migração gerado pelo Migrador de Planilhas para SQL');
  L.push(`-- Tabela: ${tabela}`);
  L.push(`-- Banco: ${{ sqlserver: 'SQL Server', mysql: 'MySQL / MariaDB', postgres: 'PostgreSQL' }[banco]}`);
  L.push(`-- Modo: ${{ criar: 'Criar do zero', inserir: 'Apenas inserir (UPSERT)', substituir: 'Substituir dados' }[modo]}`);
  L.push(`-- Coluna chave: ${colunaPk}${pkDestino !== colunaPk ? ` -> ${pkDestino}` : ''}`);
  const renomeadas = colunas.filter(c => destino(c) !== c);
  if (renomeadas.length) L.push(`-- Mapeamento (planilha -> banco): ${renomeadas.map(c => `${c} -> ${destino(c)}`).join(', ')}`);
  L.push(`-- Registros: ${linhas.length}`);
  L.push('--');

  if (aoErro === 'continuar') {
    if (banco === 'sqlserver') {
      L.push('-- Se uma linha der erro: ela é pulada e o motivo aparece na aba Mensagens; as outras seguem.');
    } else if (banco === 'postgres') {
      L.push('-- Se uma linha der erro: ela é pulada e o motivo aparece como NOTICE; as outras seguem.');
      L.push('-- Funciona mesmo rodando o script inteiro de uma vez (pgAdmin, DBeaver, psql).');
    } else {
      L.push('-- Se uma linha der erro: o MySQL não tem como pular a linha dentro do script.');
      L.push('-- Para seguir nos erros, rode com  mysql --force  ou, no Workbench, ligue');
      L.push('-- "Continue on SQL script error" (ícone de raio com X na barra da consulta).');
    }
  } else {
    L.push('-- Se qualquer linha der erro: nada é gravado (tudo roda numa transação só).');
    L.push('-- Rode o script COMPLETO de uma vez (botão "Baixar script completo").');
    if (banco === 'mysql' && modo === 'criar') {
      L.push('-- Atenção: no MySQL, DROP/CREATE TABLE não podem ser desfeitos; só os dados são.');
    }
    if (banco === 'mysql') {
      L.push('-- Se parar num erro, rode  ROLLBACK;  antes de tentar de novo.');
    }
  }
  if (modo === 'inserir' && banco === 'postgres') {
    L.push(`-- Requisito: a coluna ${pkCitada} precisa ter chave primária ou índice UNIQUE (ON CONFLICT).`);
  }
  if (modo === 'inserir' && banco === 'mysql') {
    L.push(`-- Requisito: a coluna ${pkCitada} precisa ter chave primária ou índice UNIQUE (ON DUPLICATE KEY).`);
  }
  if (modo === 'substituir') {
    L.push('-- Se outras tabelas apontarem para esta (chave estrangeira), o DELETE falha e');
    L.push('-- nada é apagado. Isso protege seus dados contra registros órfãos.');
  }
  const cabecalhoFim = L.length; // avisos gerais entram aqui
  L.push('');

  // ---------------- ABERTURA ----------------
  const A = [];
  if (banco === 'sqlserver') {
    A.push('SET NOCOUNT ON;');
    A.push(aoErro === 'desfazer' ? 'SET XACT_ABORT ON;' : 'SET XACT_ABORT OFF;');
  }

  const ddl = [];
  if (modo === 'criar') {
    if (banco === 'sqlserver') ddl.push(`IF OBJECT_ID(${tabelaTexto}, N'U') IS NOT NULL DROP TABLE ${tabela};`);
    else ddl.push(`DROP TABLE IF EXISTS ${tabela};`);
    const defs = colunas.map(col => {
      const pk = pkNaCriacao && col === colunaPk;
      return `  ${citar(col)} ${tipos[col]}${pk ? ' NOT NULL PRIMARY KEY' : ''}`;
    });
    ddl.push(`CREATE TABLE ${tabela} (\n${defs.join(',\n')}\n);`);
  }

  // MySQL faz commit implícito em DDL, então a criação fica fora da transação.
  if (aoErro === 'desfazer' && banco === 'mysql') {
    A.push(...ddl);
    A.push('START TRANSACTION;');
  } else if (aoErro === 'desfazer') {
    A.push(banco === 'sqlserver' ? 'BEGIN TRANSACTION;' : 'BEGIN;');
    A.push(...ddl);
  } else {
    A.push(...ddl);
  }

  if (modo === 'substituir') {
    A.push(`DELETE FROM ${tabela};`);
    if (banco === 'sqlserver') {
      A.push(`IF OBJECTPROPERTY(OBJECT_ID(${tabelaTexto}), 'TableHasIdentity') = 1`);
      A.push(`  DBCC CHECKIDENT (${tabelaTexto}, RESEED, 0) WITH NO_INFOMSGS;`);
    }
  }

  // IDENTITY_INSERT só quando a coluna IDENTITY da tabela está entre as colunas inseridas.
  // Ligar sem precisar faz o INSERT falhar quando a coluna IDENTITY não vem na planilha.
  const condicaoIdentity = `EXISTS (SELECT 1 FROM sys.identity_columns WHERE object_id = OBJECT_ID(${tabelaTexto}) AND name IN (${colunas.map(c => literalTexto(destino(c), banco)).join(', ')}))`;
  const usarIdentity = banco === 'sqlserver' && modo !== 'criar';
  if (usarIdentity) {
    A.push(`IF ${condicaoIdentity}`);
    A.push(`  SET IDENTITY_INSERT ${tabela} ON;`);
  }

  // ---------------- FECHAMENTO ----------------
  const F = [];
  if (usarIdentity) {
    F.push(`IF ${condicaoIdentity}`);
    F.push(`  SET IDENTITY_INSERT ${tabela} OFF;`);
  }
  if (aoErro === 'desfazer') F.push(banco === 'sqlserver' ? 'COMMIT TRANSACTION;' : 'COMMIT;');

  // ---------------- UM COMANDO POR LINHA ----------------
  const listaColunas = colunas.map(citar).join(', ');
  const tagDolar = banco === 'postgres' ? escolherTagDolar(linhas) : null;

  const comandos = linhas.map((linha, i) => {
    const numLinha = i + 2; // linha 1 da planilha é o cabeçalho
    const valores = colunas.map(c => valor(linha, c, numLinha));
    const valorPk = valores[colunas.indexOf(colunaPk)];
    const demais = colunas.filter(c => c !== colunaPk);
    let cmd;

    if (modo === 'inserir' && banco === 'sqlserver') {
      const sets = demais.map(c => `${citar(c)} = ${valores[colunas.indexOf(c)]}`).join(', ');
      if (sets) {
        cmd = `IF EXISTS (SELECT 1 FROM ${tabela} WHERE ${pkCitada} = ${valorPk})\n`;
        cmd += `  UPDATE ${tabela} SET ${sets} WHERE ${pkCitada} = ${valorPk};\n`;
        cmd += `ELSE\n  INSERT INTO ${tabela} (${listaColunas}) VALUES (${valores.join(', ')});`;
      } else {
        // Só a chave foi selecionada: não há o que atualizar, apenas insere se não existir.
        cmd = `IF NOT EXISTS (SELECT 1 FROM ${tabela} WHERE ${pkCitada} = ${valorPk})\n`;
        cmd += `  INSERT INTO ${tabela} (${listaColunas}) VALUES (${valores.join(', ')});`;
      }
    } else if (modo === 'inserir' && banco === 'postgres') {
      const sets = demais.map(c => `${citar(c)} = EXCLUDED.${citar(c)}`).join(', ');
      cmd = `INSERT INTO ${tabela} (${listaColunas}) VALUES (${valores.join(', ')})\n`;
      cmd += sets ? `  ON CONFLICT (${pkCitada}) DO UPDATE SET ${sets};` : `  ON CONFLICT (${pkCitada}) DO NOTHING;`;
    } else if (modo === 'inserir') {
      // VALUES() ainda é a forma que funciona no MariaDB e em qualquer MySQL.
      const sets = demais.map(c => `${citar(c)} = VALUES(${citar(c)})`).join(', ');
      cmd = `INSERT INTO ${tabela} (${listaColunas}) VALUES (${valores.join(', ')})\n`;
      cmd += `  ON DUPLICATE KEY UPDATE ${sets || `${pkCitada} = ${pkCitada}`};`;
    } else {
      cmd = `INSERT INTO ${tabela} (${listaColunas}) VALUES (${valores.join(', ')});`;
    }

    if (aoErro === 'continuar' && banco === 'sqlserver') {
      const recuado = cmd.split('\n').map(l => '  ' + l).join('\n');
      return `BEGIN TRY\n${recuado}\nEND TRY\nBEGIN CATCH\n  PRINT N'Linha ${numLinha} da planilha: ' + ERROR_MESSAGE();\nEND CATCH;`;
    }
    if (aoErro === 'continuar' && banco === 'postgres') {
      const recuado = cmd.split('\n').map(l => '  ' + l).join('\n');
      return `DO ${tagDolar} BEGIN\n${recuado}\nEXCEPTION WHEN OTHERS THEN\n  RAISE NOTICE 'Linha ${numLinha} da planilha: %', SQLERRM;\nEND ${tagDolar};`;
    }
    return cmd;
  });

  // Avisos gerais e contagem de valores com problema entram no cabeçalho.
  const extras = avisosGerais.map(a => `-- AVISO: ${a}`);
  if (totalAvisos > 0) {
    extras.push(`-- AVISO: ${totalAvisos} valor(es) não puderam ser convertidos e foram gravados como NULL.`);
    extras.push('--        A lista aparece na tela do Migrador.');
  }
  L.splice(cabecalhoFim, 0, ...extras);

  // ---------------- BLOCOS ----------------
  const totalBlocos = Math.max(1, Math.ceil(comandos.length / TAMANHO_BLOCO));
  const blocos = [];
  for (let b = 0; b < totalBlocos; b++) {
    const inicio = b * TAMANHO_BLOCO;
    const fim = Math.min(inicio + TAMANHO_BLOCO, comandos.length);
    let sql = '';
    if (b === 0) {
      sql += L.join('\n') + '\n';
      if (A.length) sql += A.join('\n') + '\n\n';
      sql += totalBlocos > 1
        ? `-- Registros: bloco 1 de ${totalBlocos} (linhas ${inicio + 2} a ${fim + 1} da planilha)\n`
        : `-- Registros (${comandos.length})\n`;
    } else {
      sql += `-- Continuação: bloco ${b + 1} de ${totalBlocos} (linhas ${inicio + 2} a ${fim + 1} da planilha)\n`;
    }
    sql += comandos.slice(inicio, fim).join('\n\n');
    if (b === totalBlocos - 1 && F.length) sql += '\n\n' + F.join('\n');
    sql += '\n';

    blocos.push({
      titulo: totalBlocos > 1
        ? `Bloco ${b + 1} de ${totalBlocos} (linhas ${inicio + 2} a ${fim + 1} da planilha)`
        : `Script completo (${comandos.length} linhas)`,
      sql
    });
  }

  return {
    blocos,
    sqlCompleto: blocos.map(b => b.sql).join('\n'),
    totalBlocos,
    aoErro,
    tipos: modo === 'criar' ? Object.fromEntries(colunas.map(c => [destino(c), tipos[c]])) : null,
    avisos,
    totalAvisos,
    avisosGerais
  };
}

// Scripts que o usuário roda no banco de destino para descobrir os tipos reais das colunas.
// O do SQL Server usa FOR XML PATH (funciona do 2008 em diante), e não STRING_AGG (só 2017+).
function scriptConsultaEstrutura(nomeTabela, banco) {
  const partes = separarNomeTabela(nomeTabela);
  const tabela = partes[partes.length - 1];
  const schema = partes.length >= 2 ? partes[partes.length - 2] : null;
  const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;

  if (banco === 'sqlserver') {
    const completa = literalTexto(partes.map(p => citarIdentificador(p, banco)).join('.'), banco);
    return `SELECT STUFF((
  SELECT ';' + c.name + ':' + t.name
  FROM sys.columns c
  JOIN sys.types t ON c.user_type_id = t.user_type_id
  WHERE c.object_id = OBJECT_ID(${completa})
  ORDER BY c.column_id
  FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 1, '') AS estrutura;`;
  }
  if (banco === 'mysql') {
    return `SELECT GROUP_CONCAT(CONCAT(COLUMN_NAME, ':', COLUMN_TYPE) ORDER BY ORDINAL_POSITION SEPARATOR ';') AS estrutura
FROM INFORMATION_SCHEMA.COLUMNS
WHERE TABLE_SCHEMA = ${schema ? lit(schema) : 'DATABASE()'}
  AND TABLE_NAME = ${lit(tabela)};`;
  }
  return `SELECT string_agg(column_name || ':' || data_type, ';' ORDER BY ordinal_position) AS estrutura
FROM information_schema.columns
WHERE table_schema = ${schema ? lit(schema) : 'current_schema()'}
  AND table_name = ${lit(tabela)};`;
}

// Lê a linha "coluna:tipo;coluna:tipo" que o script de consulta devolve.
function lerEstruturaColada(texto) {
  const mapa = {};
  if (!texto || typeof texto !== 'string') return mapa;
  texto.trim().split(';').forEach(par => {
    const idx = par.indexOf(':');
    if (idx === -1) return;
    const coluna = par.slice(0, idx).trim();
    const tipo = par.slice(idx + 1).trim();
    if (coluna && tipo) mapa[coluna] = tipo;
  });
  return mapa;
}

module.exports = {
  BANCOS, MODOS, TAMANHO_BLOCO,
  citarIdentificador, separarNomeTabela, citarTabela, literalTexto,
  lerNumeroTexto, numeroParaTexto, lerDataTexto, dataDoSerialExcel, lerBooleano,
  categoriaDoTipo, formatarValor, inferirTipoColuna, normalizarModo,
  gerarSqlScript, scriptConsultaEstrutura, lerEstruturaColada
};
