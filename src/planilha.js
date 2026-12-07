// Leitura da planilha enviada pelo usuário (.xlsx, .xls ou .csv).
const { ErroUsuario } = require('./erros');
const path = require('path');
const XLSX = require('xlsx');

const EXTENSOES = ['.xlsx', '.xls', '.csv'];

// CSV salvo pelo Excel no Brasil costuma vir em ANSI (Windows-1252), não UTF-8.
// Ler como UTF-8 estraga os acentos ("SÃ£o Paulo"), então detectamos a codificação.
function decodificarCsv(buffer) {
  try {
    const texto = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return texto.replace(/^﻿/, '');
  } catch {
    return new TextDecoder('windows-1252').decode(buffer);
  }
}

// Célula numérica com formato de zeros à esquerda (ex: "00000000" num NCM) guarda só
// o número (1012100). O que o usuário vê é "01012100", então usamos o texto exibido.
function preservarZerosFormatados(aba) {
  for (const endereco of Object.keys(aba)) {
    if (endereco[0] === '!') continue;
    const celula = aba[endereco];
    if (celula && celula.t === 'n' && typeof celula.z === 'string' && /^0{2,}/.test(celula.z) && celula.w) {
      celula.t = 's';
      celula.v = celula.w;
    }
  }
}

// Cabeçalhos: tira espaços das pontas e garante nomes únicos e não vazios.
function normalizarCabecalhos(linhasBrutas) {
  if (linhasBrutas.length === 0) return { colunas: [], linhas: [] };
  const originais = Object.keys(linhasBrutas[0]);
  const usados = new Set();
  const mapa = {};
  originais.forEach((original, i) => {
    let nome = /^__EMPTY/.test(original) ? '' : String(original).trim();
    if (!nome) nome = `coluna_${i + 1}`;
    let unico = nome;
    let n = 2;
    while (usados.has(unico.toLowerCase())) unico = `${nome}_${n++}`;
    usados.add(unico.toLowerCase());
    mapa[original] = unico;
  });
  const colunas = originais.map(o => mapa[o]);
  const linhas = linhasBrutas.map(l => {
    const nova = {};
    for (const o of originais) nova[mapa[o]] = l[o];
    return nova;
  });
  return { colunas, linhas };
}

function lerPlanilha(buffer, nomeArquivo, { aba } = {}) {
  const ext = path.extname(String(nomeArquivo || '')).toLowerCase();
  if (!EXTENSOES.includes(ext)) {
    throw new ErroUsuario('Formato não suportado. Envie um arquivo .xlsx, .xls ou .csv.');
  }

  let workbook;
  if (ext === '.csv') {
    // raw: true deixa tudo como texto. Sem isso, o SheetJS lê "01/02/2024" no formato
    // americano (2 de janeiro). Os números e datas são interpretados depois, no padrão BR.
    workbook = XLSX.read(decodificarCsv(buffer), { type: 'string', raw: true });
  } else {
    workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true, cellNF: true });
  }

  const abas = workbook.SheetNames;
  if (!abas.length) throw new ErroUsuario('A planilha não tem nenhuma aba.');
  const nomeAba = aba && abas.includes(aba) ? aba : abas[0];
  if (aba && !abas.includes(aba)) throw new ErroUsuario(`A aba "${aba}" não existe nesta planilha.`);

  const folha = workbook.Sheets[nomeAba];
  if (ext !== '.csv') preservarZerosFormatados(folha);

  const brutas = XLSX.utils.sheet_to_json(folha, { defval: '', raw: true });
  const { colunas, linhas } = normalizarCabecalhos(brutas);

  return { abas, aba: nomeAba, colunas, linhas };
}

module.exports = { lerPlanilha, decodificarCsv, EXTENSOES };
