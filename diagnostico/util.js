// Peças comuns: execução dos programas do banco e localização deles no computador.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { ErroUsuario } = require('../src/erros');

const WINDOWS = process.platform === 'win32';

// Roda um programa sem passar por shell: nomes e caminhos nunca viram comando.
function executar(programa, args, { env = {}, entrada = '', aoLer, aoIniciar } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(programa, args, { env: { ...process.env, LC_ALL: 'C', LC_MESSAGES: 'C', ...env }, windowsHide: true });
    if (aoIniciar) aoIniciar(p);
    let saida = '';
    const juntar = (t) => { if (saida.length < 5e6) saida += t; };
    let resto = '';
    p.stdout.setEncoding('utf8').on('data', (t) => {
      juntar(t);
      if (!aoLer) return;
      const linhas = (resto + t).split(/\r?\n/);
      resto = linhas.pop();
      linhas.forEach(aoLer);
    });
    p.stderr.setEncoding('utf8').on('data', juntar);
    p.stdin.on('error', () => {}); // o programa pode fechar antes de ler tudo
    p.stdin.end(entrada);
    p.on('error', reject);
    p.on('close', (codigo) => resolve({ codigo, saida }));
  });
}

function subpastas(p) {
  try { return fs.readdirSync(p, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(p, d.name)); } catch { return []; }
}

// Pastas onde os instaladores costumam deixar os programas, da versão mais nova para a mais antiga.
function pastasDe(banco) {
  const pf = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432].filter(Boolean);
  const lista = [];
  if (banco === 'postgres') {
    for (const p of [...pf.map(x => path.join(x, 'PostgreSQL')), '/usr/lib/postgresql']) lista.push(...subpastas(p).map(s => path.join(s, 'bin')));
  } else {
    for (const p of pf) for (const s of [path.join(p, 'Firebird'), ...subpastas(path.join(p, 'Firebird'))]) lista.push(s, path.join(s, 'bin'));
  }
  lista.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  return new Set([...lista, ...String(process.env.PATH || '').split(path.delimiter)].filter(Boolean));
}

// Pastas que têm TODOS os programas pedidos. Cada um pode ter mais de um nome
// (ex: isql no Windows, isql-fb no Linux).
function acharProgramas(banco, nomes) {
  const achados = [];
  for (const pasta of pastasDe(banco)) {
    const r = {};
    for (const [chave, opcoes] of Object.entries(nomes)) {
      const nome = opcoes.map(n => path.join(pasta, n + (WINDOWS ? '.exe' : ''))).find(n => fs.existsSync(n));
      if (nome) r[chave] = nome;
    }
    if (Object.keys(r).length === Object.keys(nomes).length) achados.push(r);
  }
  return achados;
}

// situacao: ok | avisos | corrompido | inconclusivo. Na dúvida é "inconclusivo", nunca "ok".
const resultado = (situacao, resumo, itens = []) => ({ situacao, resumo, itens: itens.slice(0, 200) });

function linhasUnicas(texto, regex) {
  const vistas = new Set();
  for (const l of texto.split(/\r?\n/)) { const t = l.trim(); if (t && regex.test(t)) vistas.add(t.slice(0, 400)); }
  return [...vistas].slice(0, 200);
}

module.exports = { ErroUsuario, WINDOWS, executar, acharProgramas, resultado, linhasUnicas };
