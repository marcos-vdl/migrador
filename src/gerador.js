// Gerador de scripts SQL a partir das linhas de uma planilha.
// Módulo "puro": não lê arquivo, não sobe servidor, não depende do Electron.
// Por isso dá pra testar cada regra isoladamente (veja test/gerador.test.js).
const { ErroUsuario } = require('./erros');

const BANCOS = ['sqlserver', 'mysql', 'postgres'];
const MODOS = ['criar', 'inserir', 'substituir'];
const TAMANHO_BLOCO = 500;
// Bloco também fecha ao passar deste tamanho: script grande demais trava o editor do banco.
const MAX_CARACTERES_BLOCO = 300000;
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

// Tamanho máximo de uma coluna de texto: varchar(20) -> 20, nvarchar(max) / text -> sem limite.
function tamanhoDoTexto(tipo) {
  const m = /char\s*(?:varying)?\s*\((\d+)\)/i.exec(String(tipo || ''));
  return m ? Number(m[1]) : null;
}

// "00 - Mercadoria para Revenda" numa coluna pequena: fica só o código ("00"). Código só de números
// que ainda não cabe perde os zeros à esquerda ("00" em varchar(1) -> "0").
function codigoAntesDoTraco(texto, limite) {
  const m = /^\s*([0-9A-Za-z.\/]{1,15})\s+-\s+\S/.exec(texto);
  if (!m) return null;
  let cod = m[1];
  if (cod.length > limite && /^\d+$/.test(cod)) cod = cod.replace(/^0+(?=\d)/, '');
  return cod.length <= limite ? cod : null;
}

// Formata um valor da planilha como literal SQL.
// Devolve { sql, problema, aviso }: "problema" explica por que o valor virou NULL;
// "aviso", um ajuste feito no valor (ex: texto cortado no tamanho da coluna).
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
    // Texto maior que a coluna (ex: varchar(1)) faria o banco recusar o script inteiro
    // ("dados seriam truncados"). Vai cortado, com aviso na lista.
    const limite = tamanhoDoTexto(tipo);
    if (limite && texto.length > limite) {
      const cod = codigoAntesDoTraco(texto, limite);
      if (cod !== null) return { sql: literalTexto(cod, banco), codigo: cod };
      return { sql: literalTexto(texto.slice(0, limite), banco), aviso: `maior que a coluna (${limite} caracteres): foi cortado` };
    }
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
// TRANSFORMAÇÕES, BUSCAS DE ID E TABELAS EXTRAS
// ------------------------------------------------------------------

const TRANSFORMACOES = ['texto', 'aparar', 'maiusculo', 'digitos', 'cpfcnpj', 'pfpj', 'absoluto'];
const TRANSFORMACOES_TEXTO = ['texto', 'aparar', 'maiusculo', 'digitos', 'cpfcnpj'];

const vazio = (v) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
const igual = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

function comoTexto(val) {
  if (typeof val === 'number') return numeroParaTexto(val);
  if (val instanceof Date) return textoData(val);
  return String(val);
}

// CPF/CNPJ que o Excel guardou como número perde o zero da frente (01234567890 -> 1234567890).
function digitosCpfCnpj(texto) {
  const d = String(texto).replace(/\D/g, '');
  if (d.length === 9 || d.length === 10) return d.padStart(11, '0');
  if (d.length === 12 || d.length === 13) return d.padStart(14, '0');
  return d;
}

// Ajustes simples no valor da planilha antes de virar SQL.
function transformarValor(val, transformar) {
  if (!transformar || vazio(val)) return val;
  const texto = comoTexto(val);
  switch (transformar) {
    case 'texto':
    case 'aparar': return texto.trim();
    case 'maiusculo': return texto.trim().toUpperCase();
    case 'digitos': return texto.replace(/\D/g, '') || null;
    case 'cpfcnpj': return digitosCpfCnpj(texto) || null;
    case 'absoluto': { // valor sempre positivo (ex: conta lançada com sinal de menos)
      if (typeof val === 'number') return Math.abs(val);
      return texto.trim().replace(/^-\s*/, '').replace(/^\((.*)\)$/, '$1');
    }
    case 'pfpj': { // 1 = pessoa jurídica (CNPJ), 0 = pessoa física (CPF)
      const d = digitosCpfCnpj(texto);
      return d ? (d.length > 11 ? 1 : 0) : null;
    }
    default: return val;
  }
}

// Inteiro com 8 dígitos ou mais (EAN, CPF, CNPJ...): na outra tabela vai como texto. Comparar uma
// coluna de texto com um número faz o SQL Server converter a coluna toda, e falha se houver letras.
function pareceCodigoLongo(val) {
  if (typeof val === 'number') return Number.isInteger(val) && Math.abs(val) >= 1e7;
  return typeof val === 'string' && /^\d{8,}$/.test(val.trim());
}

// Código que será procurado na outra tabela (ex: CEST "1.001.00" -> "0100100").
function codigoBusca(val, busca) {
  if (vazio(val)) return null;
  let codigo = transformarValor(val, busca.transformar || 'aparar');
  if (vazio(codigo)) return null;
  codigo = String(codigo);
  if (busca.digitos) {
    codigo = codigo.replace(/\D/g, '');
    if (!codigo) return null;
    if (codigo.length < busca.digitos) codigo = codigo.padStart(busca.digitos, '0');
  }
  return codigo;
}

function sqlOndeBusca(busca, codigo, banco) {
  return `${citarIdentificador(busca.campoCodigo, banco)} = ${literalTexto(codigo, banco)}`;
}

// Subconsulta que devolve o ID do registro com aquele código (ou NULL, se não achar).
function sqlBusca(busca, codigo, banco) {
  const tabela = citarTabela(busca.tabela, banco);
  const id = citarIdentificador(busca.campoId, banco);
  const ordem = (busca.ordem || []).map(([c, d]) => `${citarIdentificador(c, banco)} ${d === 'desc' ? 'DESC' : 'ASC'}`).join(', ');
  const ordenar = ordem ? ` ORDER BY ${ordem}` : '';
  const onde = sqlOndeBusca(busca, codigo, banco);
  if (banco === 'sqlserver') return `(SELECT TOP 1 ${id} FROM ${tabela} WHERE ${onde}${ordenar})`;
  return `(SELECT ${id} FROM ${tabela} WHERE ${onde}${ordenar} LIMIT 1)`;
}

// Mensagem no banco quando o código não existe na outra tabela. No PostgreSQL vai dentro de um bloco DO.
function sqlAvisoBusca(busca, codigo, numLinha, banco) {
  const existe = `SELECT 1 FROM ${citarTabela(busca.tabela, banco)} WHERE ${sqlOndeBusca(busca, codigo, banco)}`;
  const texto = `Linha ${numLinha} da planilha: ${busca.rotulo || busca.campoCodigo} "${codigo}" não existe em ${busca.tabela} (cadastro existente fica como estava; novo fica vazio).`;
  if (banco === 'sqlserver') return `IF NOT EXISTS (${existe}) PRINT ${literalTexto(texto, banco)};`;
  if (banco === 'postgres') return `IF NOT EXISTS (${existe}) THEN RAISE NOTICE '%', ${literalTexto(texto, banco)}; END IF;`;
  return `SELECT ${literalTexto(texto, banco)} AS aviso FROM DUAL WHERE NOT EXISTS (${existe});`;
}

// Grava numa tabela extra: atualiza se já existe (pelas chaves) ou insere se não existe.
function sqlGravarExtra(tabelaExtra, todas, chaves, atualizar, banco) {
  const t = citarTabela(tabelaExtra, banco);
  const c = (x) => citarIdentificador(x.coluna, banco);
  const colunas = todas.map(c).join(', ');
  const valores = todas.map(x => x.sql).join(', ');
  const onde = chaves.map(x => `${c(x)} = ${x.sql}`).join(' AND ');
  const sets = atualizar.map(x => `${c(x)} = ${x.sql}`).join(', ');
  const inserir = `INSERT INTO ${t} (${colunas}) VALUES (${valores});`;
  const update = `UPDATE ${t} SET ${sets} WHERE ${onde};`;
  const existe = `SELECT 1 FROM ${t} WHERE ${onde}`;

  if (banco === 'sqlserver') {
    return sets
      ? `IF EXISTS (${existe})\n  ${update}\nELSE\n  ${inserir}`
      : `IF NOT EXISTS (${existe})\n  ${inserir}`;
  }
  if (banco === 'postgres') {
    return sets
      ? `IF EXISTS (${existe}) THEN\n  ${update}\nELSE\n  ${inserir}\nEND IF;`
      : `IF NOT EXISTS (${existe}) THEN\n  ${inserir}\nEND IF;`;
  }
  const inserirSeNaoExiste = `INSERT INTO ${t} (${colunas}) SELECT ${valores} FROM DUAL WHERE NOT EXISTS (${existe});`;
  return sets ? `${update}\n${inserirSeNaoExiste}` : inserirSeNaoExiste;
}

// Confere e limpa um "alvo" vindo da tela (onde gravar uma coluna da planilha).
function validarNome(valor, oQue) {
  const s = String(valor || '').trim();
  if (!s) throw new ErroUsuario(`Informe ${oQue}.`);
  if (s.length > 128) throw new ErroUsuario(`Nome muito longo: ${s.slice(0, 40)}...`);
  return s;
}

function validarBusca(b, contexto) {
  if (!b || typeof b !== 'object') throw new ErroUsuario(`Busca de ID incompleta em ${contexto}.`);
  const busca = {
    tabela: validarNome(b.tabela, `a tabela onde buscar o ID (${contexto})`),
    campoCodigo: validarNome(b.campoCodigo, `a coluna do código na tabela ${b.tabela} (${contexto})`),
    campoId: validarNome(b.campoId, `a coluna do ID na tabela ${b.tabela} (${contexto})`),
    rotulo: b.rotulo ? String(b.rotulo).slice(0, 60) : contexto
  };
  if (b.digitos !== undefined && b.digitos !== null && b.digitos !== '') {
    const n = Number(b.digitos);
    if (!Number.isInteger(n) || n < 1 || n > 30) throw new ErroUsuario(`Quantidade de dígitos inválida em ${contexto}.`);
    busca.digitos = n;
  }
  if (b.transformar && TRANSFORMACOES.includes(b.transformar)) busca.transformar = b.transformar;
  if (Array.isArray(b.ordem)) {
    busca.ordem = b.ordem.slice(0, 5).map(([coluna, direcao]) => [validarNome(coluna, 'a coluna de ordenação'), direcao === 'desc' ? 'desc' : 'asc']);
  }
  return busca;
}

function validarAlvo(a, origem) {
  if (!a || typeof a !== 'object') throw new ErroUsuario(`Mapeamento inválido na coluna "${origem}".`);
  const transformar = a.transformar && TRANSFORMACOES.includes(a.transformar) ? a.transformar : undefined;
  const base = { tipo: a.tipo, transformar, campo: a.campo ? String(a.campo).slice(0, 80) : undefined };
  if (a.tipo === 'coluna') return { ...base, coluna: validarNome(a.coluna, `a coluna de destino de "${origem}"`) };
  if (a.tipo === 'busca') {
    return { ...base, coluna: validarNome(a.coluna, `a coluna de destino de "${origem}"`), ...validarBusca(a, a.rotulo || origem) };
  }
  if (a.tipo === 'extra') {
    const alvo = {
      ...base,
      tabela: validarNome(a.tabela, `a outra tabela onde gravar "${origem}"`),
      coluna: validarNome(a.coluna, `a coluna da outra tabela onde gravar "${origem}"`)
    };
    if (a.busca) alvo.busca = validarBusca(a.busca, a.busca.rotulo || origem);
    return alvo;
  }
  throw new ErroUsuario(`Tipo de mapeamento desconhecido na coluna "${origem}": ${a.tipo}`);
}

// Para onde vai cada coluna da planilha. Aceita:
//   nada / ''          -> coluna de mesmo nome na tabela principal
//   'nomeColuna'       -> coluna da tabela principal
//   false / {tipo:'ignorar'} -> não migra
//   { tipo: 'coluna' | 'busca' | 'extra', ... } ou uma lista deles
function resolverAlvos(origem, valor) {
  if (valor === undefined || valor === null || valor === '') return [{ tipo: 'coluna', coluna: origem }];
  if (valor === false) return [];
  if (typeof valor === 'string') {
    const s = valor.trim();
    return [{ tipo: 'coluna', coluna: validarNome(s, `a coluna de destino de "${origem}"`) }];
  }
  const lista = Array.isArray(valor) ? valor : [valor];
  return lista.filter(a => a && a.tipo !== 'ignorar').map(a => validarAlvo(a, origem));
}

function mapaMinusculo(obj) {
  const mapa = {};
  for (const [k, v] of Object.entries(obj || {})) mapa[k.toLowerCase()] = { nome: k, tipo: v };
  return mapa;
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
 *   mapeamento ({ colunaPlanilha: destino }, veja resolverAlvos), formatoNumero ('br'|'us'),
 *   aoErro ('continuar'|'desfazer'), criarChavePrimaria (bool),
 *   extras ({ tabela: { vinculo } }): tabelas extras e a coluna que guarda a chave do registro principal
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
  const nomeTabela = cfg.nomeTabela || 'minha_tabela';
  const tabela = citarTabela(nomeTabela, banco);
  const tabelaTexto = literalTexto(tabela, banco); // para OBJECT_ID(N'[dbo].[x]')
  const citar = (nome) => citarIdentificador(nome, banco);

  // Colunas da planilha: as da primeira linha, filtradas pela seleção do usuário (na ordem da planilha).
  let colunasPlanilha = Object.keys(linhas[0]);
  if (Array.isArray(cfg.colunas) && cfg.colunas.length > 0) {
    colunasPlanilha = colunasPlanilha.filter(c => cfg.colunas.includes(c));
  }
  if (colunasPlanilha.length === 0) throw new ErroUsuario('Nenhuma coluna foi selecionada para gerar o script.');

  // Para onde vai cada coluna.
  const mapeamento = cfg.mapeamento || {};
  let principais = []; // { origem, destino, alvo } gravados na tabela principal
  const extras = [];   // { origem, alvo } gravados em outras tabelas
  for (const origem of colunasPlanilha) {
    for (const alvo of resolverAlvos(origem, mapeamento[origem])) {
      if (alvo.tipo === 'extra') extras.push({ origem, alvo });
      else principais.push({ origem, destino: alvo.coluna, alvo });
    }
  }

  const avisosGerais = [];

  // Estrutura conhecida da tabela (colada pelo usuário): colunas que não existem
  // ficam fora. No SQL Server, uma coluna inexistente derruba o script INTEIRO (erro de compilação,
  // que nem o TRY/CATCH segura).
  const estrutura = mapaMinusculo(cfg.tiposReais);
  const estruturaConhecida = Object.keys(estrutura).length > 0;
  if (estruturaConhecida && modo !== 'criar') {
    const fora = principais.filter(f => !estrutura[f.destino.toLowerCase()]);
    if (fora.length) {
      const lista = [...new Set(fora.map(f => (f.origem === f.destino ? f.destino : `${f.origem} -> ${f.destino}`)))];
      avisosGerais.push(`Ficaram fora do script porque não existem na tabela ${nomeTabela}: ${lista.join(', ')}.`);
      principais = principais.filter(f => estrutura[f.destino.toLowerCase()]);
    }
    for (const f of principais) f.destino = estrutura[f.destino.toLowerCase()].nome; // grafia exata do banco
  }

  if (principais.length === 0) {
    throw new ErroUsuario(estruturaConhecida
      ? `Nenhuma das colunas escolhidas existe na tabela ${nomeTabela}. Confira o mapeamento.`
      : 'Nenhuma coluna foi selecionada para gerar o script.');
  }

  const repetida = principais.find((f, i) => principais.findIndex(x => igual(x.destino, f.destino)) !== i);
  if (repetida) throw new ErroUsuario(`Duas colunas da planilha foram mapeadas para a mesma coluna do banco: ${repetida.destino}`);
  const extraRepetida = extras.find((f, i) => extras.findIndex(x => igual(x.alvo.tabela, f.alvo.tabela) && igual(x.alvo.coluna, f.alvo.coluna)) !== i);
  if (extraRepetida) throw new ErroUsuario(`Duas colunas da planilha foram mapeadas para ${extraRepetida.alvo.tabela}.${extraRepetida.alvo.coluna}.`);

  // Tabelas extras: cada uma diz qual coluna dela guarda a chave do registro principal.
  //   fixos:  valores iguais em toda linha (ex: { empId: 1 } em cliente_empresa)
  //   sempre: grava mesmo sem nenhuma coluna da planilha ligada (ex: vínculo com a empresa)
  // Sem valores fixos, uma coluna só com "789...;789..." vira um registro para cada valor.
  const configExtras = {};
  for (const [t, c] of Object.entries(cfg.extras || {})) {
    const nome = validarNome(t, 'o nome da outra tabela');
    const fixos = {};
    for (const [coluna, valor] of Object.entries((c && c.fixos) || {})) {
      fixos[validarNome(coluna, `a coluna do valor fixo em ${nome}`)] = valor === null || valor === undefined ? null : String(valor).slice(0, 4000);
    }
    const tipos = {};
    for (const [coluna, tipo] of Object.entries((c && c.tipos) || {})) tipos[String(coluna).toLowerCase()] = String(tipo).slice(0, 60);
    configExtras[nome] = {
      vinculo: validarNome(c && c.vinculo, `a coluna da tabela ${nome} que guarda a chave (vínculo)`),
      fixos,
      tipos,
      substituir: !!(c && c.substituir),
      sempre: !!(c && c.sempre),
      multiplos: Object.keys(fixos).length === 0
    };
  }
  const configDe = (t) => configExtras[Object.keys(configExtras).find(k => igual(k, t))];
  const tabelasExtras = [];
  for (const e of extras) if (!tabelasExtras.some(t => igual(t, e.alvo.tabela))) tabelasExtras.push(e.alvo.tabela);
  for (const [t, c] of Object.entries(configExtras)) if (c.sempre && !tabelasExtras.some(x => igual(x, t))) tabelasExtras.push(t);
  for (const t of tabelasExtras) {
    if (!configDe(t)) throw new ErroUsuario(`Informe a coluna de vínculo da tabela ${t} (a que guarda a chave do registro principal).`);
  }

  // Coluna chave: identifica o registro (UPSERT) e liga as tabelas extras.
  // Ela também pode estar numa tabela de vínculo (ex: o código do produto em produto_empresa.proCodigo):
  // o registro é achado pelo código lá, e um novo recebe o próximo ID e a linha no vínculo.
  let campoPk = principais.find(f => f.origem === cfg.colunaChave && f.alvo.tipo === 'coluna');
  let chaveVinculo = null;
  if (!campoPk) {
    const e = extras.find(x => x.origem === cfg.colunaChave && !x.alvo.busca);
    const c = e && configDe(e.alvo.tabela);
    if (e && c) {
      if (modo === 'criar') throw new ErroUsuario(`No "Criar do zero" a coluna chave precisa ir para uma coluna da tabela ${nomeTabela}.`);
      const id = estrutura[c.vinculo.toLowerCase()] ? estrutura[c.vinculo.toLowerCase()].nome : c.vinculo;
      if (principais.some(f => igual(f.destino, id))) throw new ErroUsuario(`A coluna ${id} veio da planilha: use ela como coluna chave.`);
      chaveVinculo = { origem: e.origem, alvo: e.alvo, tabela: e.alvo.tabela, coluna: e.alvo.coluna, config: c, id };
    } else {
      campoPk = principais.find(f => f.alvo.tipo === 'coluna');
    }
  }
  if (!campoPk && !chaveVinculo) throw new ErroUsuario('A coluna chave precisa ir para uma coluna da tabela (não para uma busca de ID).');
  const pkCitada = citar(chaveVinculo ? chaveVinculo.id : campoPk.destino);
  const origemChave = chaveVinculo ? chaveVinculo.origem : campoPk.origem;

  // Chave repetida na planilha quase sempre é a coluna errada (ex: UN): cada linha atualizaria
  // os mesmos registros. Muito repetida, para; pouco, avisa.
  if (modo !== 'criar') {
    const valoresChave = linhas.map(l => l[origemChave]).filter(v => !vazio(v)).map(v => comoTexto(v).trim().toLowerCase());
    const contagem = new Map();
    for (const v of valoresChave) contagem.set(v, (contagem.get(v) || 0) + 1);
    const repetidos = [...contagem.entries()].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]);
    if (repetidos.length && contagem.size < valoresChave.length * 0.5) {
      throw new ErroUsuario(`A coluna chave "${origemChave}" se repete muito na planilha (ex: "${repetidos[0][0]}" em ${repetidos[0][1]} linhas). A chave precisa identificar um registro só, como o código. Escolha outra coluna chave.`);
    }
    if (repetidos.length) {
      avisosGerais.push(`A coluna chave "${origemChave}" tem valores repetidos (ex: "${repetidos[0][0]}" em ${repetidos[0][1]} linhas): a última linha de cada um é a que fica.`);
    }
  }

  // Tipos usados para formatar os valores: no modo "criar", os que o próprio
  // script vai criar; nos outros, os tipos reais colados pelo usuário.
  const tipos = {};
  let pkNaCriacao = false;
  if (modo === 'criar') {
    const valoresPk = linhas.map(l => l[campoPk.origem]);
    const vazios = valoresPk.filter(vazio).length;
    const distintos = new Set(valoresPk.map(v => (v instanceof Date ? v.toISOString() : String(v).trim().toLowerCase())));
    if (criarChavePrimaria) {
      if (vazios > 0) avisosGerais.push(`A coluna chave "${campoPk.origem}" tem ${vazios} valor(es) vazio(s), então a tabela foi criada sem chave primária.`);
      else if (distintos.size !== valoresPk.length) avisosGerais.push(`A coluna chave "${campoPk.origem}" tem valores repetidos, então a tabela foi criada sem chave primária.`);
      else pkNaCriacao = true;
    }
    for (const f of principais) {
      tipos[f.destino] = f.alvo.tipo === 'busca'
        ? (banco === 'postgres' ? 'INTEGER' : 'INT')
        : inferirTipoColuna(linhas.map(l => transformarValor(l[f.origem], f.alvo.transformar)), banco, { formato, chavePrimaria: pkNaCriacao && f === campoPk });
    }
  } else {
    for (const f of principais) tipos[f.destino] = estrutura[f.destino.toLowerCase()] ? estrutura[f.destino.toLowerCase()].tipo : null;
  }

  // Avisos por linha (valor que não pôde ser convertido).
  const avisos = [];
  let totalAvisos = 0;
  const soCodigo = new Map(); // coluna -> { n, exemplo }: "00 - Descrição" que virou só "00"
  const formatar = (bruto, alvo, tipo, origem, numLinha) => {
    const val = transformarValor(bruto, alvo.transformar);
    const tipoUsado = tipo || (TRANSFORMACOES_TEXTO.includes(alvo.transformar) ? 'varchar' : null);
    const r = formatarValor(val, banco, tipoUsado, formato);
    if (r.codigo !== undefined) {
      const x = soCodigo.get(origem) || { n: 0, exemplo: `"${comoTexto(val)}" -> "${r.codigo}"` };
      x.n++;
      soCodigo.set(origem, x);
    }
    if (r.problema || r.aviso) {
      totalAvisos++;
      if (avisos.length < MAX_AVISOS) avisos.push({ linha: numLinha, coluna: origem, valor: String(bruto), motivo: r.problema || r.aviso });
    }
    return r.sql;
  };

  // ---------------- CABEÇALHO ----------------
  const L = [];
  L.push('-- Script de migração gerado pelo Migrador de Planilhas para SQL');
  L.push(`-- Tabela: ${tabela}`);
  L.push(`-- Banco: ${{ sqlserver: 'SQL Server', mysql: 'MySQL / MariaDB', postgres: 'PostgreSQL' }[banco]}`);
  L.push(`-- Modo: ${{ criar: 'Criar do zero', inserir: 'Apenas inserir (UPSERT)', substituir: 'Substituir dados' }[modo]}`);
  if (chaveVinculo) {
    L.push(`-- Coluna chave: ${chaveVinculo.origem} -> ${chaveVinculo.tabela}.${chaveVinculo.coluna}: o registro é achado por ela lá;`);
    L.push(`--   um novo recebe o próximo ${chaveVinculo.id} e a linha em ${chaveVinculo.tabela}.`);
  } else {
    L.push(`-- Coluna chave: ${campoPk.origem}${campoPk.destino !== campoPk.origem ? ` -> ${campoPk.destino}` : ''}`);
  }
  const renomeadas = principais.filter(f => f.alvo.tipo === 'coluna' && f.destino !== f.origem);
  if (renomeadas.length) L.push(`-- Mapeamento (planilha -> banco): ${renomeadas.map(f => `${f.origem} -> ${f.destino}`).join(', ')}`);
  const buscas = principais.filter(f => f.alvo.tipo === 'busca');
  if (buscas.length) {
    L.push(`-- Busca de ID: ${buscas.map(f => `${f.origem} -> ${f.destino} (${f.alvo.tabela}.${f.alvo.campoCodigo})`).join(', ')}`);
  }
  if (tabelasExtras.length) {
    const desc = tabelasExtras.map(t => {
      const cols = extras.filter(e => igual(e.alvo.tabela, t)).map(e => e.alvo.coluna);
      return cols.length ? `${t} (${cols.join(', ')})` : t;
    });
    L.push(`-- Grava também em: ${desc.join(', ')}`);
  }
  if (buscas.length || extras.some(e => e.alvo.busca)) {
    L.push(banco === 'sqlserver'
      ? '-- Código não encontrado na busca: o campo fica vazio. A lista sai como resultado (grade) no início de cada bloco.'
      : '-- Código não encontrado na busca: o campo fica vazio e o aviso sai nas mensagens do banco.');
  }
  L.push(`-- Registros: ${linhas.length}`);
  if (modo === 'criar') {
    L.push(`-- ATENÇÃO: este script APAGA a tabela ${tabela} (DROP TABLE) e todos os dados dela, e cria`);
    L.push('-- outra só com as colunas da planilha. Para atualizar uma tabela que já existe, use "Apenas inserir".');
  }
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
  if (modo === 'inserir' && banco === 'postgres' && !chaveVinculo) {
    L.push(`-- Requisito: a coluna ${pkCitada} precisa ter chave primária ou índice UNIQUE (ON CONFLICT).`);
  }
  if (modo === 'inserir' && banco === 'mysql' && !chaveVinculo) {
    L.push(`-- Requisito: a coluna ${pkCitada} precisa ter chave primária ou índice UNIQUE (ON DUPLICATE KEY).`);
  }
  if (modo === 'substituir') {
    L.push('-- Se outras tabelas apontarem para esta (chave estrangeira, ex: vendas), nada é');
    L.push('-- apagado. Para atualizar registros que já têm movimento, use "Apenas inserir".');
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
    const defs = principais.map(f => {
      const pk = pkNaCriacao && f === campoPk;
      return `  ${citar(f.destino)} ${tipos[f.destino]}${pk ? ' NOT NULL PRIMARY KEY' : ''}`;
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

  if (modo === 'substituir' && banco === 'sqlserver') {
    // Antes de apagar: se outra tabela (ex: vendaItem) aponta para estes registros, para com uma mensagem
    // clara em vez do erro de chave estrangeira. As tabelas extras deste script não contam (são limpas antes).
    const ignorar = tabelasExtras.map(t => `ISNULL(OBJECT_ID(${literalTexto(citarTabela(t, banco), banco)}), 0)`);
    A.push(`DECLARE @mig_ref nvarchar(300) = NULL, @mig_t nvarchar(300), @mig_c sysname, @mig_sql nvarchar(max), @mig_tem int;
DECLARE mig_refs CURSOR LOCAL FAST_FORWARD FOR
  SELECT QUOTENAME(OBJECT_SCHEMA_NAME(fk.parent_object_id)) + N'.' + QUOTENAME(OBJECT_NAME(fk.parent_object_id)), pc.name
  FROM sys.foreign_keys fk
  JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
  JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
  WHERE fk.referenced_object_id = OBJECT_ID(${tabelaTexto}) AND fk.parent_object_id <> fk.referenced_object_id${ignorar.length ? `
    AND fk.parent_object_id NOT IN (${ignorar.join(', ')})` : ''};
OPEN mig_refs;
FETCH NEXT FROM mig_refs INTO @mig_t, @mig_c;
WHILE @@FETCH_STATUS = 0 AND @mig_ref IS NULL
BEGIN
  SET @mig_sql = N'SELECT @n = COUNT(*) FROM (SELECT TOP 1 1 AS x FROM ' + @mig_t + N' WHERE ' + QUOTENAME(@mig_c) + N' IS NOT NULL) a';
  EXEC sp_executesql @mig_sql, N'@n int OUTPUT', @mig_tem OUTPUT;
  IF @mig_tem > 0 SET @mig_ref = @mig_t;
  FETCH NEXT FROM mig_refs INTO @mig_t, @mig_c;
END
CLOSE mig_refs;
DEALLOCATE mig_refs;
IF @mig_ref IS NOT NULL
BEGIN
  IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
  RAISERROR(N'Substituir cancelado: a tabela %s tem registros ligados a esta (ex: vendas). Nada foi apagado. Use "Apenas inserir", que atualiza os existentes e insere os novos.', 16, 1, @mig_ref);
  RETURN;
END`);
  }
  if (modo === 'substituir') {
    // As tabelas extras ligadas a esta são limpas antes, senão a chave estrangeira barra o DELETE.
    for (const t of [...tabelasExtras].reverse()) {
      const c = configDe(t);
      A.push(`DELETE FROM ${citarTabela(t, banco)} WHERE ${citar(c.vinculo)} IN (SELECT ${pkCitada} FROM ${tabela});`);
    }
    A.push(`DELETE FROM ${tabela};`);
    if (banco === 'sqlserver') {
      A.push(`IF OBJECTPROPERTY(OBJECT_ID(${tabelaTexto}), 'TableHasIdentity') = 1`);
      A.push(`  DBCC CHECKIDENT (${tabelaTexto}, RESEED, 0) WITH NO_INFOMSGS;`);
    }
  }

  // IDENTITY_INSERT só quando a coluna IDENTITY da tabela está entre as colunas inseridas.
  // Ligar sem precisar faz o INSERT falhar quando a coluna IDENTITY não vem na planilha.
  const colunasInseridas = principais.map(f => f.destino);
  const condicaoIdentity = `EXISTS (SELECT 1 FROM sys.identity_columns WHERE object_id = OBJECT_ID(${tabelaTexto}) AND name IN (${colunasInseridas.map(c => literalTexto(c, banco)).join(', ')}))`;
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
  const listaColunas = colunasInseridas.map(citar).join(', ');
  const tagDolar = banco === 'postgres' ? escolherTagDolar(linhas) : null;
  const recuar = (texto) => texto.split('\n').map(l => '  ' + l).join('\n');

  // SQL Server: os códigos não encontrados são conferidos de uma vez por bloco (uma consulta só),
  // em vez de um IF/PRINT por linha, que deixava o script pesado.
  const faltasPorLinha = [];
  const cv = chaveVinculo;
  const fixosVinculo = cv ? Object.entries(cv.config.fixos).map(([coluna, v]) => ({ coluna, sql: formatarValor(v, banco, cv.config.tipos[coluna.toLowerCase()] || null, formato).sql })) : [];
  let semCodigo = 0;

  const comandos = linhas.map((linha, i) => {
    const numLinha = i + 2; // linha 1 da planilha é o cabeçalho
    const partes = [];          // comandos desta linha, na ordem
    const avisosBusca = new Map(); // um aviso por tabela+código
    const faltas = faltasPorLinha[i] = [];
    let precisaBloco = false;   // PostgreSQL: comandos que só existem dentro de um bloco DO

    const valorBusca = (busca, bruto) => {
      const codigo = codigoBusca(bruto, busca);
      if (codigo === null) return 'NULL';
      const chave = `${busca.tabela.toLowerCase()}|${busca.campoCodigo.toLowerCase()}|${codigo}`;
      if (banco === 'sqlserver') faltas.push({ busca, codigo, numLinha });
      else if (!avisosBusca.has(chave)) avisosBusca.set(chave, sqlAvisoBusca(busca, codigo, numLinha, banco));
      return sqlBusca(busca, codigo, banco);
    };

    // Chave na tabela de vínculo: código da linha e a consulta que acha o ID por ele.
    let ondeChave = null;
    let idChave = null;
    let codigoChave = null;
    if (cv) {
      codigoChave = formatar(linha[cv.origem], cv.alvo, cv.config.tipos[cv.coluna.toLowerCase()] || 'varchar', cv.origem, numLinha);
      if (codigoChave === 'NULL') {
        semCodigo++;
        return `-- Linha ${numLinha} da planilha: ${cv.origem} vazio, ficou fora.`;
      }
      ondeChave = [`${citar(cv.coluna)} = ${codigoChave}`, ...fixosVinculo.map(x => `${citar(x.coluna)} = ${x.sql}`)].join(' AND ');
      const tl = citarTabela(cv.tabela, banco);
      idChave = banco === 'sqlserver'
        ? `(SELECT TOP 1 ${citar(cv.config.vinculo)} FROM ${tl} WHERE ${ondeChave})`
        : `(SELECT ${citar(cv.config.vinculo)} FROM ${tl} WHERE ${ondeChave} LIMIT 1)`;
    }

    // Tabela principal.
    const valores = principais.map(f => (f.alvo.tipo === 'busca'
      ? valorBusca(f.alvo, linha[f.origem])
      : formatar(linha[f.origem], f.alvo, tipos[f.destino], f.origem, numLinha)));
    const valorDe = (f) => valores[principais.indexOf(f)];
    const valorPk = cv ? idChave : valorDe(campoPk);
    const demais = principais.filter(f => f !== campoPk);
    let cmd;

    if (cv) {
      const tl = citarTabela(cv.tabela, banco);
      const idc = citar(cv.id);
      const sets = demais.map(f => `${citar(f.destino)} = ${f.alvo.tipo === 'busca' ? `COALESCE(${valorDe(f)}, ${citar(f.destino)})` : valorDe(f)}`).join(', ');
      const colsVinculo = [cv.config.vinculo, ...fixosVinculo.map(x => x.coluna), cv.coluna].map(citar).join(', ');
      const valsVinculo = (novoId) => [novoId, ...fixosVinculo.map(x => x.sql), codigoChave].join(', ');
      const existe = `SELECT 1 FROM ${tl} WHERE ${ondeChave}`;
      // O ID da tabela principal é IDENTITY? (vem do script de consulta; resultado antigo não diz)
      const identidade = cfg.identidade === undefined || cfg.identidade === null ? null : igual(cfg.identidade, cv.id);
      if (banco === 'sqlserver') {
        const comIdentity = `INSERT INTO ${tabela} (${listaColunas}) VALUES (${valores.join(', ')});\nINSERT INTO ${tl} (${colsVinculo}) VALUES (${valsVinculo('SCOPE_IDENTITY()')});`;
        const semIdentity = `INSERT INTO ${tabela} (${idc}, ${listaColunas}) VALUES ((SELECT ISNULL(MAX(${idc}), 0) + 1 FROM ${tabela}), ${valores.join(', ')});\nINSERT INTO ${tl} (${colsVinculo}) VALUES (${valsVinculo(`(SELECT MAX(${idc}) FROM ${tabela})`)});`;
        const novo = identidade === true ? comIdentity : identidade === false ? semIdentity
          : `IF COLUMNPROPERTY(OBJECT_ID(${tabelaTexto}), ${literalTexto(cv.id, banco)}, 'IsIdentity') = 1\nBEGIN\n${recuar(comIdentity)}\nEND\nELSE\nBEGIN\n${recuar(semIdentity)}\nEND`;
        cmd = sets
          ? `IF EXISTS (${existe})\n  UPDATE ${tabela} SET ${sets} WHERE ${idc} = ${idChave};\nELSE\nBEGIN\n${recuar(novo)}\nEND`
          : `IF NOT EXISTS (${existe})\nBEGIN\n${recuar(novo)}\nEND`;
      } else if (banco === 'postgres') {
        const novoId = identidade === false ? `(SELECT COALESCE(MAX(${idc}), 0) + 1 FROM ${tabela})` : null;
        const ins = novoId
          ? `INSERT INTO ${tabela} (${idc}, ${listaColunas}) VALUES (${novoId}, ${valores.join(', ')}) RETURNING ${idc}`
          : `INSERT INTO ${tabela} (${listaColunas}) VALUES (${valores.join(', ')}) RETURNING ${idc}`;
        const novo = `WITH novo AS (${ins})\n  INSERT INTO ${tl} (${colsVinculo}) SELECT ${valsVinculo(idc)} FROM novo;`;
        cmd = sets
          ? `IF EXISTS (${existe}) THEN\n  UPDATE ${tabela} SET ${sets} WHERE ${idc} = ${idChave};\nELSE\n${recuar(novo)}\nEND IF;`
          : `IF NOT EXISTS (${existe}) THEN\n${recuar(novo)}\nEND IF;`;
        precisaBloco = true;
      } else {
        const linhasMy = [];
        if (sets) linhasMy.push(`UPDATE ${tabela} SET ${sets} WHERE ${idc} = ${idChave};`);
        linhasMy.push(`INSERT INTO ${tabela} (${listaColunas}) SELECT ${valores.join(', ')} FROM DUAL WHERE NOT EXISTS (${existe});`);
        linhasMy.push(`INSERT INTO ${tl} (${colsVinculo}) SELECT ${valsVinculo('LAST_INSERT_ID()')} FROM DUAL WHERE NOT EXISTS (${existe});`);
        cmd = linhasMy.join('\n');
      }
    } else if (modo === 'inserir' && banco === 'sqlserver') {
      // Busca de ID que não achou (ou célula vazia) não apaga o que o cadastro já tem.
      const sets = demais.map(f => `${citar(f.destino)} = ${f.alvo.tipo === 'busca' ? `COALESCE(${valorDe(f)}, ${citar(f.destino)})` : valorDe(f)}`).join(', ');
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
      const sets = demais.map(f => (f.alvo.tipo === 'busca'
        ? `${citar(f.destino)} = COALESCE(EXCLUDED.${citar(f.destino)}, ${tabela}.${citar(f.destino)})`
        : `${citar(f.destino)} = EXCLUDED.${citar(f.destino)}`)).join(', ');
      cmd = `INSERT INTO ${tabela} (${listaColunas}) VALUES (${valores.join(', ')})\n`;
      cmd += sets ? `  ON CONFLICT (${pkCitada}) DO UPDATE SET ${sets};` : `  ON CONFLICT (${pkCitada}) DO NOTHING;`;
    } else if (modo === 'inserir') {
      // VALUES() ainda é a forma que funciona no MariaDB e em qualquer MySQL.
      const sets = demais.map(f => (f.alvo.tipo === 'busca'
        ? `${citar(f.destino)} = COALESCE(VALUES(${citar(f.destino)}), ${citar(f.destino)})`
        : `${citar(f.destino)} = VALUES(${citar(f.destino)})`)).join(', ');
      cmd = `INSERT INTO ${tabela} (${listaColunas}) VALUES (${valores.join(', ')})\n`;
      cmd += `  ON DUPLICATE KEY UPDATE ${sets || `${pkCitada} = ${pkCitada}`};`;
    } else {
      cmd = `INSERT INTO ${tabela} (${listaColunas}) VALUES (${valores.join(', ')});`;
    }
    partes.push(cmd);

    // Tabelas extras (ex: codBarras, produto_empresa), ligadas pela chave.
    for (const t of tabelasExtras) {
      const c = configDe(t);
      const vinculo = valorPk;
      if (vinculo === 'NULL') continue;
      const fixos = Object.entries(c.fixos).map(([coluna, v]) => ({ coluna, sql: formatarValor(v, banco, c.tipos[coluna.toLowerCase()] || null, formato).sql }));
      const campos = extras.filter(e => igual(e.alvo.tabela, t));
      const valorCampo = (e, bruto) => (e.alvo.busca
        ? valorBusca(e.alvo.busca, bruto)
        : formatar(bruto, e.alvo, c.tipos[e.alvo.coluna.toLowerCase()] || (pareceCodigoLongo(bruto) ? 'varchar' : null), e.origem, numLinha));

      // Tabela onde está a chave (ex: produto_empresa): a linha já existe (ou acabou de ser criada); só atualiza.
      if (cv && igual(t, cv.tabela)) {
        const sets = campos.filter(e => e.origem !== cv.origem)
          .map(e => ({ e, sql: valorCampo(e, linha[e.origem]) }))
          .filter(x => x.sql !== 'NULL')
          .map(x => `${citar(x.e.alvo.coluna)} = ${x.sql}`);
        if (sets.length) partes.push(`UPDATE ${citarTabela(t, banco)} SET ${sets.join(', ')} WHERE ${ondeChave};`);
        continue;
      }

      // Vários valores numa célula (ex: dois códigos de barras "789...;789...") viram várias linhas.
      const variosValores = c.multiplos && campos.length === 1 && !campos[0].alvo.busca;
      let conjuntos;
      if (variosValores) {
        const bruto = linha[campos[0].origem];
        const partesValor = vazio(bruto) ? [] : comoTexto(bruto).split(/[;|\n]+/).map(s => s.trim()).filter(Boolean);
        conjuntos = [...new Set(partesValor)].map(p => [{ coluna: campos[0].alvo.coluna, sql: valorCampo(campos[0], p) }]);
        // "A planilha substitui": apaga os valores deste registro que não estão na célula (ex: código de barras antigo).
        // Célula vazia não apaga nada.
        const novos = conjuntos.map(x => x[0].sql).filter(v => v !== 'NULL');
        if (c.substituir && novos.length) {
          partes.push(`DELETE FROM ${citarTabela(t, banco)} WHERE ${citar(c.vinculo)} = ${vinculo} AND ${citar(campos[0].alvo.coluna)} NOT IN (${novos.join(', ')});`);
        }
      } else {
        conjuntos = [campos.map(e => ({ coluna: e.alvo.coluna, sql: valorCampo(e, linha[e.origem]) }))];
      }

      if (!conjuntos.length && c.sempre) conjuntos = [[]];

      for (const conjunto of conjuntos) {
        const preenchidos = conjunto.filter(x => x.sql !== 'NULL');
        if (!preenchidos.length && !c.sempre) continue;
        const todas = [{ coluna: c.vinculo, sql: vinculo }, ...fixos, ...preenchidos];
        // Com valores fixos (ex: empId): um registro por chave + fixos, atualizado se já existir.
        // Sem fixos e um valor só (ex: código de barras): insere se ainda não existir.
        // Sem fixos e vários valores: um registro por chave, atualizado se já existir.
        const nomesChave = fixos.length
          ? [c.vinculo, ...fixos.map(x => x.coluna)]
          : (variosValores || conjunto.length === 1 ? todas.map(x => x.coluna) : [c.vinculo]);
        const chaves = todas.filter(x => nomesChave.some(n => igual(n, x.coluna)));
        const atualizar = preenchidos.filter(x => !nomesChave.some(n => igual(n, x.coluna)));
        partes.push(sqlGravarExtra(t, todas, chaves, atualizar, banco));
        if (banco === 'postgres') precisaBloco = true;
      }
    }

    if (avisosBusca.size) {
      partes.unshift(...avisosBusca.values());
      if (banco === 'postgres') precisaBloco = true;
    }

    const corpo = partes.join('\n');
    const temExtras = !!cv || partes.length > 1 + avisosBusca.size;
    if (aoErro === 'continuar' && banco === 'sqlserver') {
      // Com tabelas extras, a linha inteira vira uma transação: ou entra tudo, ou nada.
      // Formato enxuto (sem recuo): o script de milhares de linhas fica bem mais leve no editor.
      const erro = `PRINT N'Linha ${numLinha} da planilha: ' + ERROR_MESSAGE();`;
      if (temExtras) {
        return `BEGIN TRY BEGIN TRANSACTION;\n${corpo}\nCOMMIT TRANSACTION; END TRY\nBEGIN CATCH IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION; ${erro} END CATCH;`;
      }
      return `BEGIN TRY\n${corpo}\nEND TRY\nBEGIN CATCH ${erro} END CATCH;`;
    }
    if (aoErro === 'continuar' && banco === 'postgres') {
      return `DO ${tagDolar} BEGIN\n${recuar(corpo)}\nEXCEPTION WHEN OTHERS THEN\n  RAISE NOTICE 'Linha ${numLinha} da planilha: %', SQLERRM;\nEND ${tagDolar};`;
    }
    if (precisaBloco) return `DO ${tagDolar} BEGIN\n${recuar(corpo)}\nEND ${tagDolar};`;
    return corpo;
  });

  for (const [coluna, x] of soCodigo) {
    avisosGerais.push(`${coluna}: ficou só o código antes do " - " em ${x.n} linha(s), porque o texto não cabe na coluna (ex: ${x.exemplo}).`);
  }
  if (semCodigo) avisosGerais.push(`${semCodigo} linha(s) sem ${cv.origem} ficaram fora (sem o código não dá para achar o registro).`);

  // Avisos gerais e contagem de valores com problema entram no cabeçalho.
  const extrasCabecalho = avisosGerais.map(a => `-- AVISO: ${a}`);
  if (totalAvisos > 0) {
    extrasCabecalho.push(`-- AVISO: ${totalAvisos} valor(es) precisaram de ajuste (NULL quando não deu para converter, ou texto cortado no tamanho da coluna).`);
    extrasCabecalho.push('--        A lista aparece na tela do Migrador.');
  }
  L.splice(cabecalhoFim, 0, ...extrasCabecalho);

  // ---------------- BLOCOS ----------------
  // Até TAMANHO_BLOCO linhas e até MAX_CARACTERES_BLOCO caracteres por bloco.
  const faixas = [];
  for (let i = 0; i < comandos.length;) {
    let fim = i;
    let tamanho = 0;
    while (fim < comandos.length && fim - i < TAMANHO_BLOCO && (fim === i || tamanho + comandos[fim].length <= MAX_CARACTERES_BLOCO)) {
      tamanho += comandos[fim].length + 2;
      fim++;
    }
    faixas.push([i, fim]);
    i = fim;
  }
  if (!faixas.length) faixas.push([0, 0]);
  const totalBlocos = faixas.length;

  // SQL Server: uma consulta por bloco lista os códigos que não existem nas outras tabelas.
  const conferirCodigos = (inicio, fim) => {
    const tipos = [];
    const vistos = new Set();
    const vals = [];
    for (let i = inicio; i < fim; i++) {
      for (const f of faltasPorLinha[i] || []) {
        const id = `${f.busca.tabela.toLowerCase()}|${f.busca.campoCodigo.toLowerCase()}|${(f.busca.rotulo || '').toLowerCase()}`;
        let k = tipos.findIndex(t => t.id === id);
        if (k === -1) { tipos.push({ id, busca: f.busca }); k = tipos.length - 1; }
        const chave = `${k}|${f.codigo}`;
        if (vistos.has(chave)) continue;
        vistos.add(chave);
        vals.push(`(${f.numLinha}, ${k + 1}, ${literalTexto(f.codigo, banco)})`);
      }
    }
    if (!vals.length) return '';
    const caso = (campo) => `CASE v.k ${tipos.map((t, k) => `WHEN ${k + 1} THEN ${literalTexto(campo(t.busca), banco)}`).join(' ')} END`;
    const onde = tipos.map((t, k) => `(v.k = ${k + 1} AND NOT EXISTS (SELECT 1 FROM ${citarTabela(t.busca.tabela, banco)} x WHERE x.${citar(t.busca.campoCodigo)} = v.codigo))`).join('\n   OR ');
    return '-- Códigos que não existem nas outras tabelas (o cadastro existente fica como estava; o novo fica vazio):\n'
      + `SELECT v.linha AS [Linha da planilha], ${caso(b => b.rotulo || b.campoCodigo)} AS [Coluna], v.codigo AS [Código não encontrado], ${caso(b => b.tabela)} AS [Procurado em]\n`
      + `FROM (VALUES\n${vals.join(',\n')}\n) v(linha, k, codigo)\nWHERE ${onde}\nORDER BY v.linha;\n\n`;
  };

  const blocos = [];
  const corpos = [];
  for (let b = 0; b < totalBlocos; b++) {
    const [inicio, fim] = faixas[b];
    let antes = '';
    let sql = '';
    if (b === 0) {
      antes += L.join('\n') + '\n';
      if (A.length) antes += A.join('\n') + '\n';
      sql += (A.length ? '\n' : '') + (totalBlocos > 1
        ? `-- Registros: bloco 1 de ${totalBlocos} (linhas ${inicio + 2} a ${fim + 1} da planilha)\n`
        : `-- Registros (${comandos.length})\n`);
    } else {
      antes += `-- Continuação: bloco ${b + 1} de ${totalBlocos} (linhas ${inicio + 2} a ${fim + 1} da planilha)\n`;
    }
    if (banco === 'sqlserver') sql += conferirCodigos(inicio, fim);
    sql += comandos.slice(inicio, fim).join('\n\n');
    if (b === totalBlocos - 1 && F.length) sql += '\n\n' + F.join('\n');
    sql += '\n';
    corpos.push({ antes, sql });

    blocos.push({
      titulo: totalBlocos > 1
        ? `Bloco ${b + 1} de ${totalBlocos} (linhas ${inicio + 2} a ${fim + 1} da planilha)`
        : `Script completo (${comandos.length} linhas)`,
      sql: antes + sql
    });
  }

  const sqlCompleto = corpos.map(c => c.antes + c.sql).join('\n');

  return {
    blocos,
    sqlCompleto,
    totalBlocos,
    aoErro,
    tipos: modo === 'criar' ? Object.fromEntries(principais.map(f => [f.destino, tipos[f.destino]])) : null,
    avisos,
    totalAvisos,
    avisosGerais
  };
}

// Scripts que o usuário roda no banco de destino para descobrir os tipos reais das colunas.
// O do SQL Server usa FOR XML PATH (funciona do 2008 em diante), e não STRING_AGG (só 2017+).
//
// No SQL Server e no PostgreSQL ele também procura as TABELAS DE VÍNCULO: tabelas que apontam
// para esta por chave estrangeira e em que TODO registro desta tem uma linha (ex: cliente_empresa).
// As outras colunas obrigatórias delas precisam ser chaves estrangeiras (de 1 a 3, ex: empId); o valor
// sugerido é o mais usado. Tabelas sem nenhuma dessas colunas (ex: codBarras) não contam:
// gravar só o vínculo criaria registros vazios. Elas saem no fim como  ;@schema.tabela:colunaVinculo:coluna=valor,...
function scriptConsultaEstrutura(nomeTabela, banco) {
  const partes = separarNomeTabela(nomeTabela);
  const tabela = partes[partes.length - 1];
  const schema = partes.length >= 2 ? partes[partes.length - 2] : null;
  const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;

  if (banco === 'sqlserver') {
    const completa = literalTexto(partes.map(p => citarIdentificador(p, banco)).join('.'), banco);
    // Colunas obrigatórias que o script precisa preencher: NOT NULL, sem padrão, sem IDENTITY,
    // não calculadas e não rowversion.
    const obrigatoria = (c) => `${c}.object_id = @filha AND ${c}.is_nullable = 0 AND ${c}.is_identity = 0 AND ${c}.is_computed = 0
           AND ${c}.default_object_id = 0 AND ${c}.system_type_id <> 189 AND ${c}.name <> @colFilha`;
    // Tipo com tamanho: varchar(20), nvarchar(max), decimal(18,5)...
    const tipoComTamanho = (c, t) => `${t}.name
    + CASE
        WHEN ${t}.name IN ('varchar', 'char', 'varbinary', 'binary')
          THEN '(' + CASE WHEN ${c}.max_length = -1 THEN 'max' ELSE CAST(${c}.max_length AS varchar(10)) END + ')'
        WHEN ${t}.name IN ('nvarchar', 'nchar')
          THEN '(' + CASE WHEN ${c}.max_length = -1 THEN 'max' ELSE CAST(${c}.max_length / 2 AS varchar(10)) END + ')'
        WHEN ${t}.name IN ('decimal', 'numeric')
          THEN '(' + CAST(${c}.precision AS varchar(10)) + ',' + CAST(${c}.scale AS varchar(10)) + ')'
        ELSE ''
      END`;
    return `SET NOCOUNT ON;
DECLARE @obj int = OBJECT_ID(${completa});
DECLARE @estrutura nvarchar(max) = STUFF((
  SELECT ';' + c.name + ':' + ${tipoComTamanho('c', 't')}
  FROM sys.columns c
  JOIN sys.types t ON c.user_type_id = t.user_type_id
  WHERE c.object_id = @obj
  ORDER BY c.column_id
  FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 1, '');

-- Tabelas de vínculo (ex: cliente_empresa): apontam para esta por chave estrangeira e
-- TODO registro desta tem uma linha nelas. Saem no fim como @tabela:coluna:fixo=valor.
DECLARE @vinculos nvarchar(max) = N'', @tem int = 0, @filha int, @colFilha sysname, @colPai sysname,
        @nomePai nvarchar(600), @nomeFilha nvarchar(600), @sql nvarchar(max), @faltam int,
        @fixos nvarchar(max), @col sysname, @valor nvarchar(4000), @colunasFilha nvarchar(max);
SET @nomePai = QUOTENAME(OBJECT_SCHEMA_NAME(@obj)) + N'.' + QUOTENAME(OBJECT_NAME(@obj));
IF @obj IS NOT NULL
BEGIN
  SET @sql = N'SELECT @n = COUNT(*) FROM (SELECT TOP 1 1 AS x FROM ' + @nomePai + N') a';
  EXEC sp_executesql @sql, N'@n int OUTPUT', @tem OUTPUT;
END
IF @tem > 0
BEGIN
  -- Contagem de linhas guardada pelo próprio SQL Server (instantânea): uma tabela de vínculo
  -- tem pelo menos uma linha por registro desta, então as menores já ficam de fora.
  DECLARE @linhasPai bigint = (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = @obj AND p.index_id IN (0, 1));
  DECLARE fks CURSOR LOCAL FAST_FORWARD FOR
    SELECT fkc.parent_object_id, pc.name, rc.name
    FROM sys.foreign_keys fk
    JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
    JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
    JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
    WHERE fk.referenced_object_id = @obj AND fk.parent_object_id <> @obj
      AND NOT EXISTS (SELECT 1 FROM sys.foreign_key_columns x WHERE x.constraint_object_id = fk.object_id AND x.constraint_column_id > 1)
      AND (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = fkc.parent_object_id AND p.index_id IN (0, 1)) >= @linhasPai;
  OPEN fks;
  FETCH NEXT FROM fks INTO @filha, @colFilha, @colPai;
  WHILE @@FETCH_STATUS = 0
  BEGIN
    SET @nomeFilha = QUOTENAME(OBJECT_SCHEMA_NAME(@filha)) + N'.' + QUOTENAME(OBJECT_NAME(@filha));
    IF NOT EXISTS (SELECT 1 FROM sys.columns c
                   WHERE ${obrigatoria('c')}
                     AND NOT EXISTS (SELECT 1 FROM sys.foreign_key_columns f WHERE f.parent_object_id = @filha AND f.parent_column_id = c.column_id))
       AND (SELECT COUNT(*) FROM sys.columns c WHERE ${obrigatoria('c')}) BETWEEN 1 AND 3
    BEGIN
      -- Para no primeiro registro sem vínculo (rápido para tabelas como venda).
      SET @sql = N'SELECT @n = CASE WHEN EXISTS (SELECT 1 FROM ' + @nomePai + N' p WHERE NOT EXISTS (SELECT 1 FROM ' + @nomeFilha
        + N' f WHERE f.' + QUOTENAME(@colFilha) + N' = p.' + QUOTENAME(@colPai) + N')) THEN 1 ELSE 0 END';
      EXEC sp_executesql @sql, N'@n int OUTPUT', @faltam OUTPUT;
      IF @faltam = 0
      BEGIN
        SET @fixos = N'';
        DECLARE obrig CURSOR LOCAL FAST_FORWARD FOR
          SELECT c.name FROM sys.columns c WHERE ${obrigatoria('c')} ORDER BY c.column_id;
        OPEN obrig;
        FETCH NEXT FROM obrig INTO @col;
        WHILE @@FETCH_STATUS = 0
        BEGIN
          SET @valor = NULL;
          SET @sql = N'SELECT TOP 1 @v = CONVERT(nvarchar(4000), ' + QUOTENAME(@col) + N') FROM ' + @nomeFilha
            + N' GROUP BY ' + QUOTENAME(@col) + N' ORDER BY COUNT(*) DESC';
          EXEC sp_executesql @sql, N'@v nvarchar(4000) OUTPUT', @valor OUTPUT;
          SET @fixos = @fixos + CASE WHEN @fixos = N'' THEN N'' ELSE N',' END + @col + N'=' + ISNULL(@valor, N'');
          FETCH NEXT FROM obrig INTO @col;
        END
        CLOSE obrig;
        DEALLOCATE obrig;
        -- Colunas da tabela de vínculo, para o mapeamento oferecer (ex: produto_empresa -> proVenda).
        SET @colunasFilha = STUFF((
          SELECT '|' + c.name + '/' + ${tipoComTamanho('c', 't')}
          FROM sys.columns c JOIN sys.types t ON c.user_type_id = t.user_type_id
          WHERE c.object_id = @filha AND c.is_identity = 0 AND c.is_computed = 0 AND c.name <> @colFilha AND c.system_type_id <> 189
          ORDER BY c.column_id
          FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 1, '');
        SET @vinculos = @vinculos + N';@' + OBJECT_SCHEMA_NAME(@filha) + N'.' + OBJECT_NAME(@filha) + N':' + @colFilha + N':' + @fixos
          + N':' + ISNULL(@colunasFilha, N'');
      END
    END
    FETCH NEXT FROM fks INTO @filha, @colFilha, @colPai;
  END
  CLOSE fks;
  DEALLOCATE fks;
END

-- Chaves estrangeiras desta tabela (ex: proCestId -> proCEST.cesId). O Migrador busca o ID pela coluna
-- de código da tabela de lá. Escolha da coluna: com "cod" no nome e quase só números (ex: ncmCodigoNCM;
-- nunca colunas com cript, hash ou senha); senão, a de nome (ex: fabNome); senão, a de descrição.
-- Saem como #coluna:tabela:colunaId:colunaCodigo:digitos (digitos: todos os códigos numéricos e do mesmo tamanho).
DECLARE @chaves nvarchar(max) = N'', @fkCol sysname, @refObj int, @refId sysname, @refCod sysname, @digitos int,
        @nomeRef nvarchar(600), @cand sysname, @nao int, @nota int, @notaCand int, @dist int, @distMelhor int;
IF @obj IS NOT NULL
BEGIN
  DECLARE fkp CURSOR LOCAL FAST_FORWARD FOR
    SELECT pc.name, fkc.referenced_object_id, rc.name
    FROM sys.foreign_keys fk
    JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
    JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
    JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
    WHERE fk.parent_object_id = @obj AND fk.referenced_object_id <> @obj
      AND NOT EXISTS (SELECT 1 FROM sys.foreign_key_columns x WHERE x.constraint_object_id = fk.object_id AND x.constraint_column_id > 1);
  OPEN fkp;
  FETCH NEXT FROM fkp INTO @fkCol, @refObj, @refId;
  WHILE @@FETCH_STATUS = 0
  BEGIN
    SET @nomeRef = QUOTENAME(OBJECT_SCHEMA_NAME(@refObj)) + N'.' + QUOTENAME(OBJECT_NAME(@refObj));
    SET @refCod = NULL;
    SET @nota = 0;
    SET @distMelhor = -1;
    DECLARE cand CURSOR LOCAL FAST_FORWARD FOR
      SELECT c.name FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id
      WHERE c.object_id = @refObj AND c.name <> @refId AND t.name IN ('varchar', 'nvarchar', 'char', 'nchar')
        AND (LOWER(c.name) LIKE '%cod%' OR LOWER(c.name) LIKE '%nome%' OR LOWER(c.name) LIKE '%desc%')
        AND LOWER(c.name) NOT LIKE '%cript%' AND LOWER(c.name) NOT LIKE '%hash%' AND LOWER(c.name) NOT LIKE '%senha%'
      ORDER BY c.column_id;
    OPEN cand;
    FETCH NEXT FROM cand INTO @cand;
    WHILE @@FETCH_STATUS = 0
    BEGIN
      SET @dist = 0;
      IF LOWER(@cand) LIKE '%cod%'
      BEGIN
        -- Amostra de até 1000 códigos: se quase todos (95%) são só números, é a coluna de código.
        -- Entre duas assim (ex: ncmCodigoNCM e ncmCodNaturezaReceita), fica a com mais códigos diferentes.
        SET @sql = N'SELECT @n = ISNULL(SUM(CASE WHEN a.v LIKE ''%[^0-9]%'' THEN 1 ELSE 0 END) * 100 / NULLIF(COUNT(*), 0), 0),'
          + N' @d = COUNT(DISTINCT a.v)'
          + N' FROM (SELECT TOP 1000 ' + QUOTENAME(@cand) + N' AS v FROM ' + @nomeRef + N' WHERE ' + QUOTENAME(@cand) + N' <> '''') a';
        EXEC sp_executesql @sql, N'@n int OUTPUT, @d int OUTPUT', @nao OUTPUT, @dist OUTPUT;
        SET @notaCand = CASE WHEN @nao <= 5 THEN 4 ELSE 1 END;
      END
      ELSE SET @notaCand = CASE WHEN LOWER(@cand) LIKE '%nome%' THEN 3 ELSE 2 END;
      IF @notaCand > @nota OR (@notaCand = @nota AND @dist > @distMelhor)
      BEGIN
        SET @nota = @notaCand;
        SET @distMelhor = @dist;
        SET @refCod = @cand;
      END
      FETCH NEXT FROM cand INTO @cand;
    END
    CLOSE cand;
    DEALLOCATE cand;
    IF @refCod IS NOT NULL
    BEGIN
      SET @digitos = NULL;
      IF @nota = 4
      BEGIN
        SET @sql = N'SELECT @d = CASE WHEN MIN(LEN(' + QUOTENAME(@refCod) + N')) = MAX(LEN(' + QUOTENAME(@refCod) + N'))'
          + N' THEN MAX(LEN(' + QUOTENAME(@refCod) + N')) END FROM ' + @nomeRef + N' WHERE ' + QUOTENAME(@refCod) + N' <> '''''
          + N' AND ' + QUOTENAME(@refCod) + N' NOT LIKE ''%[^0-9]%''';
        EXEC sp_executesql @sql, N'@d int OUTPUT', @digitos OUTPUT;
      END
      SET @chaves = @chaves + N';#' + @fkCol + N':' + OBJECT_SCHEMA_NAME(@refObj) + N'.' + OBJECT_NAME(@refObj)
        + N':' + @refId + N':' + @refCod + N':' + ISNULL(CAST(@digitos AS nvarchar(10)), N'');
    END
    FETCH NEXT FROM fkp INTO @fkCol, @refObj, @refId;
  END
  CLOSE fkp;
  DEALLOCATE fkp;
END

-- Tabelas filhas pequenas (até 12 colunas) que apontam para esta, ex: codBarras. O mapeamento oferece
-- as colunas delas ("Gravar em outra tabela"). Saem como &tabela:colunaVinculo:col/tipo|col/tipo.
DECLARE @filhas nvarchar(max) = (
  SELECT ';&' + OBJECT_SCHEMA_NAME(fkc.parent_object_id) + '.' + OBJECT_NAME(fkc.parent_object_id) + ':' + pc.name + ':'
    + ISNULL(STUFF((
        SELECT '|' + c.name + '/' + ${tipoComTamanho('c', 't')}
        FROM sys.columns c JOIN sys.types t ON c.user_type_id = t.user_type_id
        WHERE c.object_id = fkc.parent_object_id AND c.is_identity = 0 AND c.is_computed = 0
          AND c.column_id <> pc.column_id AND c.system_type_id <> 189
        ORDER BY c.column_id
        FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 1, ''), '')
  FROM sys.foreign_keys fk
  JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
  JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
  WHERE fk.referenced_object_id = @obj AND fk.parent_object_id <> @obj
    AND NOT EXISTS (SELECT 1 FROM sys.foreign_key_columns x WHERE x.constraint_object_id = fk.object_id AND x.constraint_column_id > 1)
    AND (SELECT COUNT(*) FROM sys.columns x WHERE x.object_id = fkc.parent_object_id) <= 12
  ORDER BY OBJECT_NAME(fkc.parent_object_id)
  FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)');
-- Coluna IDENTITY da tabela (o ID que o banco gera): sai como !coluna (vazio se não tiver).
SELECT @estrutura + @vinculos + @chaves + ISNULL(@filhas, N'')
  + N';!' + ISNULL((SELECT TOP 1 name FROM sys.identity_columns WHERE object_id = @obj), N'') AS estrutura;`;
  }
  if (banco === 'mysql') {
    return `SELECT GROUP_CONCAT(CONCAT(COLUMN_NAME, ':', COLUMN_TYPE) ORDER BY ORDINAL_POSITION SEPARATOR ';') AS estrutura
FROM INFORMATION_SCHEMA.COLUMNS
WHERE TABLE_SCHEMA = ${schema ? lit(schema) : 'DATABASE()'}
  AND TABLE_NAME = ${lit(tabela)};`;
  }

  // PostgreSQL: query_to_xml roda as contagens dentro de um SELECT só, sem precisar de função.
  const regclass = lit((schema ? `"${schema.replace(/"/g, '""')}".` : '') + `"${tabela.replace(/"/g, '""')}"`);
  const obrigatoria = (o) => `${o}.attrelid = con.conrelid AND ${o}.attnum > 0 AND NOT ${o}.attisdropped AND ${o}.attnotnull
          AND NOT ${o}.atthasdef AND ${o}.attidentity = '' AND ${o}.attgenerated = '' AND ${o}.attnum <> con.conkey[1]`;
  return `SELECT (
  SELECT string_agg(column_name || ':' || CASE
      WHEN character_maximum_length IS NOT NULL THEN data_type || '(' || character_maximum_length || ')'
      WHEN data_type = 'numeric' AND numeric_precision IS NOT NULL THEN 'numeric(' || numeric_precision || ',' || numeric_scale || ')'
      ELSE data_type END, ';' ORDER BY ordinal_position)
  FROM information_schema.columns
  WHERE table_schema = ${schema ? lit(schema) : 'current_schema()'}
    AND table_name = ${lit(tabela)}
) || COALESCE((
  -- Tabelas de vínculo (ex: cliente_empresa): apontam para esta por chave estrangeira e
  -- TODO registro desta tem uma linha nelas. Saem no fim como @tabela:coluna:fixo=valor.
  SELECT string_agg(';@' || n.nspname || '.' || c.relname || ':' || a.attname || ':' || COALESCE((
      SELECT string_agg(o.attname || '=' || COALESCE((xpath('/row/v/text()', query_to_xml(
        format('SELECT %I::text AS v FROM %s GROUP BY 1 ORDER BY count(*) DESC LIMIT 1', o.attname, con.conrelid::regclass),
        false, true, '')))[1]::text, ''), ',' ORDER BY o.attnum)
      FROM pg_attribute o WHERE ${obrigatoria('o')}
    ), '') || ':' || COALESCE((
      -- colunas da tabela de vínculo, para o mapeamento oferecer (ex: produto_empresa -> proVenda)
      SELECT string_agg(o.attname || '/' || format_type(o.atttypid, o.atttypmod), '|' ORDER BY o.attnum)
      FROM pg_attribute o WHERE o.attrelid = con.conrelid AND o.attnum > 0 AND NOT o.attisdropped
        AND o.attidentity = '' AND o.attgenerated = '' AND o.attnum <> con.conkey[1]
        AND NOT EXISTS (SELECT 1 FROM pg_constraint pk WHERE pk.conrelid = con.conrelid AND pk.contype = 'p' AND o.attnum = ANY (pk.conkey))
    ), ''), '')
  FROM pg_constraint con
  JOIN pg_class c ON c.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
  JOIN pg_attribute r ON r.attrelid = con.confrelid AND r.attnum = con.confkey[1]
  WHERE con.contype = 'f' AND array_length(con.conkey, 1) = 1
    AND con.confrelid = to_regclass(${regclass}) AND con.conrelid <> con.confrelid
    -- estimativa de linhas guardada pelo PostgreSQL: tabela bem menor que esta não é de vínculo
    AND (c.reltuples <= 0 OR (SELECT t.reltuples FROM pg_class t WHERE t.oid = con.confrelid) <= 0
         OR c.reltuples >= (SELECT t.reltuples FROM pg_class t WHERE t.oid = con.confrelid) * 0.9)
    AND NOT EXISTS (SELECT 1 FROM pg_attribute o WHERE ${obrigatoria('o')}
          AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = con.conrelid AND k.contype = 'f' AND o.attnum = ANY (k.conkey)))
    AND (SELECT count(*) FROM pg_attribute o WHERE ${obrigatoria('o')}) BETWEEN 1 AND 3
    AND (xpath('/row/n/text()', query_to_xml(
          format('SELECT count(*) AS n FROM (SELECT 1 FROM %s LIMIT 1) x', con.confrelid::regclass), false, true, '')))[1]::text::int > 0
    AND (xpath('/row/n/text()', query_to_xml(
          format('SELECT count(*) AS n FROM (SELECT 1 FROM %s p WHERE NOT EXISTS (SELECT 1 FROM %s f WHERE f.%I = p.%I) LIMIT 1) x',
                 con.confrelid::regclass, con.conrelid::regclass, a.attname, r.attname), false, true, '')))[1]::text::int = 0
), '') || COALESCE((
  -- Chaves estrangeiras desta tabela (ex: cest_id -> cest.id): o Migrador busca o ID pela coluna de código
  -- (ou de nome) da tabela de lá. Saem como #coluna:tabela:colunaId:colunaCodigo:digitos.
  SELECT string_agg(';#' || a.attname || ':' || n.nspname || '.' || c.relname || ':' || r.attname || ':' || k.attname || ':' || COALESCE((xpath('/row/d/text()', query_to_xml(
      format('SELECT CASE WHEN min(length(%1$I)) = max(length(%1$I)) THEN max(length(%1$I)) END AS d FROM %2$s WHERE %1$I ~ ''^[0-9]+$''',
             k.attname, con.confrelid::regclass), false, true, '')))[1]::text, ''), '')
  FROM pg_constraint con
  JOIN pg_class c ON c.oid = con.confrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
  JOIN pg_attribute r ON r.attrelid = con.confrelid AND r.attnum = con.confkey[1]
  JOIN LATERAL (
    -- coluna de código: com "cod" e só números; senão a de nome; senão a de descrição
    SELECT x.attname FROM pg_attribute x
    WHERE x.attrelid = con.confrelid AND x.attnum > 0 AND NOT x.attisdropped AND x.attnum <> r.attnum
      AND x.atttypid IN ('varchar'::regtype, 'bpchar'::regtype, 'text'::regtype)
      AND (x.attname ILIKE '%cod%' OR x.attname ILIKE '%nome%' OR x.attname ILIKE '%desc%')
      AND x.attname NOT ILIKE '%cript%' AND x.attname NOT ILIKE '%hash%' AND x.attname NOT ILIKE '%senha%'
    ORDER BY CASE
        WHEN x.attname ILIKE '%cod%' AND (xpath('/row/n/text()', query_to_xml(
          format('SELECT COALESCE(sum(CASE WHEN v !~ ''^[0-9]+$'' THEN 1 ELSE 0 END) * 100 / NULLIF(count(*), 0), 0) AS n FROM (SELECT %2$I AS v FROM %1$s WHERE %2$I <> '''' LIMIT 1000) z',
                 con.confrelid::regclass, x.attname),
          false, true, '')))[1]::text::int <= 5 THEN 4
        WHEN x.attname ILIKE '%nome%' THEN 3
        WHEN x.attname ILIKE '%desc%' THEN 2
        ELSE 1 END DESC,
      -- desempate: a com mais códigos diferentes (ex: ncm_codigo, e não ncm_natureza_receita)
      CASE WHEN x.attname ILIKE '%cod%' THEN (xpath('/row/d/text()', query_to_xml(
          format('SELECT count(DISTINCT v) AS d FROM (SELECT %2$I AS v FROM %1$s WHERE %2$I <> '''' LIMIT 1000) z',
                 con.confrelid::regclass, x.attname),
          false, true, '')))[1]::text::int ELSE 0 END DESC,
      x.attnum
    LIMIT 1
  ) k ON true
  WHERE con.contype = 'f' AND array_length(con.conkey, 1) = 1
    AND con.conrelid = to_regclass(${regclass}) AND con.confrelid <> con.conrelid
), '') || COALESCE((
  -- Tabelas filhas pequenas (até 12 colunas) que apontam para esta, ex: codigo_barras.
  -- Saem como &tabela:colunaVinculo:col/tipo|col/tipo.
  SELECT string_agg(';&' || n.nspname || '.' || c.relname || ':' || a.attname || ':' || COALESCE((
      SELECT string_agg(o.attname || '/' || format_type(o.atttypid, o.atttypmod), '|' ORDER BY o.attnum)
      FROM pg_attribute o WHERE o.attrelid = con.conrelid AND o.attnum > 0 AND NOT o.attisdropped
        AND o.attidentity = '' AND o.attgenerated = '' AND o.attnum <> con.conkey[1]
        AND NOT EXISTS (SELECT 1 FROM pg_constraint pk WHERE pk.conrelid = con.conrelid AND pk.contype = 'p' AND o.attnum = ANY (pk.conkey))
    ), ''), '' ORDER BY c.relname)
  FROM pg_constraint con
  JOIN pg_class c ON c.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
  WHERE con.contype = 'f' AND array_length(con.conkey, 1) = 1
    AND con.confrelid = to_regclass(${regclass}) AND con.conrelid <> con.confrelid
    AND (SELECT count(*) FROM pg_attribute x WHERE x.attrelid = con.conrelid AND x.attnum > 0 AND NOT x.attisdropped) <= 12
), '') || ';!' || COALESCE((
  -- Coluna que o banco gera sozinho (identity ou serial): sai como !coluna.
  SELECT a.attname FROM pg_attribute a
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = to_regclass(${regclass}) AND a.attnum > 0 AND NOT a.attisdropped
    AND (a.attidentity <> '' OR pg_get_expr(d.adbin, d.adrelid) LIKE 'nextval(%')
  ORDER BY a.attnum LIMIT 1
), '') AS estrutura;`;
}

// Tabelas de vínculo que o script de consulta encontrou:
//   ";@schema.tabela:coluna:fixo=valor,fixo2=valor:col/tipo|col2/tipo"
function lerVinculosColados(texto) {
  const lista = [];
  if (!texto || typeof texto !== 'string') return lista;
  texto.trim().split(';').forEach(item => {
    const s = item.trim();
    if (!s.startsWith('@')) return;
    const [tabela, vinculo, textoFixos = '', textoColunas = ''] = s.slice(1).split(':');
    if (!tabela || !vinculo) return;
    const fixos = {};
    textoFixos.split(',').forEach(par => {
      const i = par.indexOf('=');
      if (i > 0) fixos[par.slice(0, i).trim()] = par.slice(i + 1).trim();
    });
    const colunas = {};
    textoColunas.split('|').forEach(par => {
      const i = par.indexOf('/');
      if (i > 0) colunas[par.slice(0, i).trim()] = par.slice(i + 1).trim();
    });
    lista.push({ tabela: tabela.trim(), vinculo: vinculo.trim(), fixos, colunas });
  });
  return lista;
}

// Chaves estrangeiras com coluna de código: ";#coluna:schema.tabela:colunaId:colunaCodigo:digitos".
function lerChavesColadas(texto) {
  const mapa = {};
  if (!texto || typeof texto !== 'string') return mapa;
  texto.trim().split(';').forEach(item => {
    const s = item.trim();
    if (!s.startsWith('#')) return;
    const [coluna, tabela, campoId, campoCodigo, digitos] = s.slice(1).split(':');
    if (!coluna || !tabela || !campoId || !campoCodigo) return;
    mapa[coluna.trim()] = { tabela: tabela.trim(), campoId: campoId.trim(), campoCodigo: campoCodigo.trim(), digitos: digitos ? Number(digitos) : null };
  });
  return mapa;
}

// Lê a linha "coluna:tipo;coluna:tipo" que o script de consulta devolve.
function lerEstruturaColada(texto) {
  const mapa = {};
  if (!texto || typeof texto !== 'string') return mapa;
  texto.trim().split(';').forEach(par => {
    if (/^[@#&!]/.test(par.trim())) return; // vínculo, chave estrangeira, tabela filha ou IDENTITY: não é coluna
    const idx = par.indexOf(':');
    if (idx === -1) return;
    const coluna = par.slice(0, idx).trim();
    const tipo = par.slice(idx + 1).trim();
    if (coluna && tipo) mapa[coluna] = tipo;
  });
  return mapa;
}

// Coluna IDENTITY do resultado colado ("!proId"): o nome, '' se a tabela não tem, ou undefined
// se o resultado é de uma versão antiga do script de consulta (não diz).
function lerIdentidadeColada(texto) {
  if (!texto || typeof texto !== 'string') return undefined;
  const item = texto.split(';').map(p => p.trim()).find(p => p.startsWith('!'));
  return item === undefined ? undefined : item.slice(1).trim();
}

module.exports = {
  BANCOS, MODOS, TAMANHO_BLOCO,
  citarIdentificador, separarNomeTabela, citarTabela, literalTexto,
  lerNumeroTexto, numeroParaTexto, lerDataTexto, dataDoSerialExcel, lerBooleano,
  categoriaDoTipo, formatarValor, inferirTipoColuna, normalizarModo,
  transformarValor, codigoBusca, resolverAlvos,
  gerarSqlScript, scriptConsultaEstrutura, lerEstruturaColada, lerVinculosColados, lerChavesColadas, lerIdentidadeColada
};
