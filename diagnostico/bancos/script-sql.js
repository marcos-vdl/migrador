// Backup em texto (.sql) do MySQL, MariaDB ou PostgreSQL.
// Confere se o arquivo chegou até o fim e se não há pedaços apagados no meio.
const fs = require('fs');
const { resultado } = require('../util');

const TAMANHO_PONTA = 8192;

async function ler(arquivo) {
  let inicio = Buffer.alloc(0);
  let fim = Buffer.alloc(0);
  let nulos = 0;
  let linha = 1;
  let linhaNulo = 0;
  let tabelas = 0;
  let resto = '';
  for await (const b of fs.createReadStream(arquivo, { highWaterMark: 1 << 20 })) {
    if (inicio.length < TAMANHO_PONTA) inicio = Buffer.concat([inicio, b.subarray(0, TAMANHO_PONTA)]);
    fim = Buffer.concat([fim, b.subarray(-TAMANHO_PONTA)]).subarray(-TAMANHO_PONTA);
    const utf16 = inicio[0] === 0xff && inicio[1] === 0xfe;
    const texto = resto + (utf16 ? b.toString('utf16le') : b.toString('latin1'));
    const corte = texto.lastIndexOf('\n') + 1;
    const pronto = corte ? texto.slice(0, corte) : '';
    // Guarda só o começo da linha incompleta: linhas de INSERT podem ter vários MB.
    resto = texto.slice(corte).slice(0, 200);
    tabelas += (pronto.match(/^CREATE TABLE/gm) || []).length;
    const p = utf16 ? -1 : b.indexOf(0);
    if (p >= 0) {
      if (!nulos) linhaNulo = linha + (b.subarray(0, p).toString('latin1').match(/\n/g) || []).length;
      for (const x of b) if (x === 0) nulos++;
    }
    linha += (b.toString('latin1').match(/\n/g) || []).length;
  }
  const texto = (b) => (inicio[0] === 0xff && inicio[1] === 0xfe ? b.toString('utf16le') : b.toString('utf8'));
  return { inicio: texto(inicio), fim: texto(fim), nulos, linhaNulo, tabelas };
}

async function analisar(ctx) {
  const { inicio, fim, nulos, linhaNulo, tabelas } = await ler(ctx.arquivo);
  if (nulos) {
    return resultado('corrompido', 'Há um pedaço apagado no meio do arquivo. Isso costuma acontecer por falta de luz, disco com defeito ou cópia interrompida.',
      [{ objeto: `Linha ${linhaNulo}`, detalhe: `${nulos} byte(s) vazios` }]);
  }
  const pg = /PostgreSQL database (cluster )?dump/i.test(inicio);
  const my = /(MySQL|MariaDB) dump/i.test(inicio);
  const completo = pg ? /PostgreSQL database (cluster )?dump complete/i.test(fim) : my ? /-- Dump completed/i.test(fim) : null;
  const terminaBem = /(;|\*\/|\\\.|^\s*(--|GO\b)[^\n]*)\s*$/im.test(fim.trimEnd().split('\n').pop() || '');
  // Com a marca de fim conhecida, só ela vale: o pg_dump novo escreve um "\unrestrict" depois dela.
  if (completo === false || (completo === null && !terminaBem)) {
    return resultado('corrompido', 'O backup está incompleto: o arquivo termina antes do fim. Quem fez o backup foi interrompido ou deu erro no meio. Gere outro.');
  }
  if (completo) return resultado('ok', `O backup está completo, do começo ao fim: ${tabelas} tabela(s).`);
  return resultado('avisos', 'Não achei defeito, mas este arquivo não tem a marca de "fim do backup". Para ter certeza, restaure num banco de teste.');
}

module.exports = { nome: 'Backup em SQL', analisar };
