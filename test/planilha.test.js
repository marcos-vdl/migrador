const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const { lerPlanilha } = require('../src/planilha');

function xlsxComAbas(abas) {
  const wb = XLSX.utils.book_new();
  for (const [nome, dados] of Object.entries(abas)) {
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(dados), nome);
  }
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

test('CSV em ANSI (Windows-1252) com ponto e vírgula: acentos e datas BR preservados', () => {
  const texto = 'Código;Cidade;Data;Valor\r\n007;São Paulo;01/02/2024;1.234,56\r\n';
  const ansi = Buffer.from(texto, 'latin1');
  const r = lerPlanilha(ansi, 'clientes.csv');
  assert.deepEqual(r.colunas, ['Código', 'Cidade', 'Data', 'Valor']);
  assert.equal(r.linhas[0]['Cidade'], 'São Paulo');
  assert.equal(r.linhas[0]['Código'], '007');
  assert.equal(r.linhas[0]['Data'], '01/02/2024'); // não vira 2 de janeiro
  assert.equal(r.linhas[0]['Valor'], '1.234,56');
});

test('CSV em UTF-8 com BOM', () => {
  const r = lerPlanilha(Buffer.from('﻿nome,cidade\nAna,Goiânia\n', 'utf8'), 'a.csv');
  assert.deepEqual(r.colunas, ['nome', 'cidade']);
  assert.equal(r.linhas[0].cidade, 'Goiânia');
});

test('xlsx: escolhe a aba e informa todas as abas', () => {
  const buf = xlsxComAbas({ Resumo: [['x'], [1]], Clientes: [['id', 'nome'], [1, 'Ana']] });
  const padrao = lerPlanilha(buf, 'a.xlsx');
  assert.deepEqual(padrao.abas, ['Resumo', 'Clientes']);
  assert.equal(padrao.aba, 'Resumo');
  const outra = lerPlanilha(buf, 'a.xlsx', { aba: 'Clientes' });
  assert.deepEqual(outra.colunas, ['id', 'nome']);
  assert.throws(() => lerPlanilha(buf, 'a.xlsx', { aba: 'Nao existe' }), /não existe/);
});

test('xlsx: número formatado com zeros à esquerda (NCM) chega como o usuário vê', () => {
  const ws = XLSX.utils.aoa_to_sheet([['ncm'], [1012100]]);
  ws.A2.z = '00000000';
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Plan1');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const r = lerPlanilha(buf, 'ncm.xlsx');
  assert.equal(r.linhas[0].ncm, '01012100');
});

test('cabeçalhos vazios, repetidos e com espaços viram nomes válidos', () => {
  const buf = xlsxComAbas({ P: [[' nome ', '', 'nome'], ['a', 'b', 'c']] });
  const r = lerPlanilha(buf, 'a.xlsx');
  assert.deepEqual(r.colunas, ['nome', 'coluna_2', 'nome_2']);
  assert.equal(r.linhas[0].nome_2, 'c');
});

test('extensão não suportada é recusada com mensagem clara', () => {
  assert.throws(() => lerPlanilha(Buffer.from('x'), 'virus.exe'), /Formato não suportado/);
});
