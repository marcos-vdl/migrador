const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { calcularVersao, ehCommitDeVersao, textoDaNota, decidir, notas } = require('../scripts/versao');

test('cada atualização soma 1, e de 9 vira para o próximo número do meio', () => {
  assert.equal(calcularVersao('1.2.0', 0), '1.2.0');
  assert.equal(calcularVersao('1.2.0', 1), '1.2.1');
  assert.equal(calcularVersao('1.2.0', 9), '1.2.9');
  assert.equal(calcularVersao('1.2.0', 10), '1.3.0');
  assert.equal(calcularVersao('1.2.0', 23), '1.4.3');
  assert.equal(calcularVersao('1.2.5', 5), '1.3.0');
  assert.throws(() => calcularVersao('1.2', 1), /Versão base inválida/);
});

test('só vira versão o commit que começa com "Atualização"', () => {
  assert.equal(ehCommitDeVersao('Atualização: corrige datas'), true);
  assert.equal(ehCommitDeVersao('atualização corrige datas'), true);
  assert.equal(ehCommitDeVersao('Atualizacao - corrige datas'), true);
  assert.equal(ehCommitDeVersao('ATUALIZAÇÃO: x'), true);
  assert.equal(ehCommitDeVersao('ajusta README'), false);
  assert.equal(ehCommitDeVersao('Corrige atualização do app'), false);
  assert.equal(ehCommitDeVersao('Atualizações gerais'), false);
  assert.equal(textoDaNota('Atualização: corrige datas no CSV'), 'corrige datas no CSV');
});

test('num repositório de verdade: conta só os commits de atualização', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'versao-'));
  const g = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 'teste@exemplo.com');
  g('config', 'user.name', 'Teste');
  const commit = (msg) => {
    fs.writeFileSync(path.join(dir, 'a.txt'), msg + Math.random());
    g('add', '.');
    g('commit', '-q', '-m', msg);
  };

  commit('ajustes iniciais');
  assert.deepEqual(decidir('1.2.0', dir), { versao: '1.2.0', publicar: false });

  commit('Atualização: versão 1.2.0');
  assert.deepEqual(decidir('1.2.0', dir), { versao: '1.2.0', publicar: true });
  g('tag', 'v1.2.0');
  assert.deepEqual(decidir('1.2.0', dir), { versao: '1.2.0', publicar: false });

  commit('ajusta README');
  assert.deepEqual(decidir('1.2.0', dir), { versao: '1.2.0', publicar: false });

  commit('Atualização: corrige datas no CSV');
  assert.deepEqual(decidir('1.2.0', dir), { versao: '1.2.1', publicar: true });
  assert.equal(notas(dir), 'O que mudou:\n\n- corrige datas no CSV\n- ajusta README\n');
  g('tag', 'v1.2.1');

  for (let i = 0; i < 9; i++) commit(`Atualização: melhoria ${i}`);
  assert.deepEqual(decidir('1.2.0', dir), { versao: '1.3.0', publicar: true });
});
