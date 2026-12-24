// Roda numa thread separada (o SQLite do Node trava quem chama). É carregado como texto,
// então só pode usar módulos do próprio Node.
const { parentPort, workerData } = require('worker_threads');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const abrir = (arq) => new DatabaseSync(arq, { enableForeignKeyConstraints: false, enableDoubleQuotedStringLiterals: true });
const id = (n) => `"${String(n).replace(/"/g, '""')}"`;
const nomesTabelas = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND substr(name,1,7)<>'sqlite_' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all().map(r => r.name);

function analisar(arq) {
  const linhas = [];
  const orfaos = [];
  let tabelas = null;
  let db;
  try {
    db = abrir(arq);
    for (const r of db.prepare('PRAGMA integrity_check').all()) linhas.push(...String(Object.values(r)[0]).split('\n'));
    tabelas = nomesTabelas(db).length;
    if (linhas.length === 1 && linhas[0] === 'ok') {
      try {
        orfaos.push(...db.prepare('SELECT "table" AS tabela, parent AS pai, count(*) AS n FROM pragma_foreign_key_check GROUP BY 1, 2').all().map(r => ({ ...r })));
      } catch { /* chave estrangeira mal declarada: não é corrupção */ }
    }
  } catch (e) { linhas.push(`ERRO: ${e.message}`); }
  try { db && db.close(); } catch { /* já não importa */ }
  return { linhas, tabelas, orfaos };
}

function contar(arq) {
  const r = [];
  const db = abrir(arq);
  for (const n of nomesTabelas(db)) {
    let total = null;
    try { total = Number(db.prepare(`SELECT count(*) AS n FROM ${id(n)}`).get().n); } catch { /* ilegível */ }
    r.push([n, total]);
  }
  db.close();
  return r;
}

function reindexar({ origem, destino }) {
  fs.copyFileSync(origem, destino);
  const db = abrir(destino);
  try { db.exec('REINDEX'); } finally { db.close(); }
}

// Lê uma tabela pulando só o pedaço ilegível: quando dá erro, procura (dobrando o passo e
// depois por busca binária) o próximo registro que dá para ler.
function salvarTabela(de, para, tabela) {
  const info = para.prepare(`PRAGMA table_xinfo(${id(tabela)})`).all();
  const colunas = info.filter(c => Number(c.hidden) === 0).map(c => String(c.name));
  const nomes = new Set(info.map(c => String(c.name).toLowerCase()));
  const pk = info.filter(c => Number(c.pk) > 0);
  const chaveInteira = pk.length === 1 && String(pk[0].type).toUpperCase() === 'INTEGER';
  let rid = ['rowid', '_rowid_', 'oid'].find(n => !nomes.has(n));
  if (rid) { try { para.prepare(`SELECT ${rid} FROM ${id(tabela)} LIMIT 1`).all(); } catch { rid = null; } }
  const alvo = [...(rid && !chaveInteira ? [rid] : []), ...colunas.map(id)];
  const inserir = para.prepare(`INSERT OR IGNORE INTO ${id(tabela)} (${alvo.join(',')}) VALUES (${alvo.map(() => '?').join(',')})`);
  const gravar = (linha) => inserir.run(...(rid && chaveInteira ? linha.slice(1) : linha));

  const lista = [...(rid ? [rid] : []), ...colunas.map(id)].join(',');
  const preparar = (sql) => { const s = de.prepare(sql); s.setReadBigInts(true); s.setReturnArrays(true); return s; };
  if (!rid) { // WITHOUT ROWID: vai até onde der
    try { for (const l of preparar(`SELECT ${lista} FROM ${id(tabela)}`).iterate()) gravar(l); } catch { /* resto ilegível */ }
    return;
  }
  const MAX = 9223372036854775807n;
  // Depois de um erro, a mesma consulta devolve o erro antigo ao ser reaproveitada e faria pular
  // um registro bom. Por isso cada leitura prepara a consulta de novo.
  const ler = (x, limite = '') => preparar(`SELECT ${lista} FROM ${id(tabela)} NOT INDEXED WHERE ${rid} >= ? ORDER BY ${rid} ${limite}`).iterate(x);
  const legivel = (x) => { try { [...ler(x, 'LIMIT 1')]; return true; } catch { return false; } };
  let inicio = -MAX - 1n;
  let primeira = true;
  for (;;) {
    let ultimo = null;
    try {
      for (const l of ler(inicio)) { gravar(l); ultimo = l[0]; }
      return;
    } catch {
      let ruim = ultimo === null ? inicio : ultimo + 1n;
      // Começo da tabela ilegível: parte do 0, porque os números quase sempre são positivos.
      if (primeira && ultimo === null) ruim = legivel(0n) ? -1n : 0n;
      primeira = false;
      let passo = 1n;
      let bom = ruim + passo;
      while (bom < MAX && !legivel(bom)) { ruim = bom; passo *= 2n; bom = ruim + passo > MAX ? MAX : ruim + passo; }
      if (bom >= MAX) return;
      while (bom - ruim > 1n) { const meio = (bom + ruim) / 2n; if (legivel(meio)) bom = meio; else ruim = meio; }
      inicio = bom;
    }
  }
}

function salvar({ origem, destino }) {
  const de = abrir(origem);
  const problemas = [];
  let itens = [];
  try { itens = de.prepare('SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL').all(); } catch { /* lista de tabelas ilegível */ }
  if (!itens.length) { de.close(); return { vazio: true, problemas }; }
  const para = abrir(destino);
  for (const nome of ['encoding', 'user_version', 'application_id']) {
    try { const v = Object.values(de.prepare(`PRAGMA ${nome}`).get())[0]; para.exec(`PRAGMA ${nome} = ${typeof v === 'string' ? `'${v}'` : Number(v)}`); } catch { /* não é essencial */ }
  }
  para.exec('BEGIN');
  for (const t of itens.filter(i => i.type === 'table' && !i.name.startsWith('sqlite_'))) {
    if (/^CREATE VIRTUAL/i.test(t.sql)) { problemas.push(`A tabela de busca "${t.name}" não foi recriada.`); continue; }
    try { para.exec(t.sql); salvarTabela(de, para, t.name); } catch (e) { problemas.push(`Tabela "${t.name}": ${e.message}`); }
  }
  try { // próximo número do AUTOINCREMENT
    for (const s of de.prepare('SELECT name, seq FROM sqlite_sequence').all()) {
      para.prepare('DELETE FROM sqlite_sequence WHERE name = ? AND seq < ?').run(s.name, s.seq);
      para.prepare('INSERT INTO sqlite_sequence (name, seq) SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ?1)').run(s.name, s.seq);
    }
  } catch { /* não usa AUTOINCREMENT */ }
  for (const tipo of ['index', 'view', 'trigger']) {
    for (const i of itens.filter(x => x.type === tipo)) {
      try { para.exec(i.sql); } catch (e) { problemas.push(`"${i.name}" não foi recriado: ${e.message}`); }
    }
  }
  para.exec('COMMIT');
  para.close();
  de.close();
  return { vazio: false, problemas };
}

try {
  parentPort.postMessage({ ok: { analisar, contar, reindexar, salvar }[workerData.tarefa](workerData.dados) });
} catch (e) {
  parentPort.postMessage({ erro: e.message });
}
