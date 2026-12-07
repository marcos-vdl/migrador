const test = require('node:test');
const assert = require('node:assert/strict');
const { notasEmTexto } = require('../src/notas');

test('notas da release viram texto simples', () => {
  assert.equal(notasEmTexto('<h2>Novidades</h2><ul><li>Item &amp; outro</li></ul>'), 'Novidades\n• Item & outro');
  assert.equal(notasEmTexto([{ note: '<p>a</p>' }, { note: '<p>b</p>' }]), 'a\n\nb');
  assert.equal(notasEmTexto('<img src=x onerror=alert(1)>texto'), 'texto');
  assert.equal(notasEmTexto(null), '');
  assert.equal(notasEmTexto('x'.repeat(3000)).length, 2000);
});
