// O que há dentro de uma página de 8 KB do SQL Server: registros, tabelas internas e conferências.
// É juntado ao sqlserver-tarefa.js para rodar na thread (por isso não tem require nem exports).

/* eslint-disable no-unused-vars */
const chaveUnidade = (indice, objeto) => indice * 4294967296 + objeto;
const unidadeDaPagina = (p) => chaveUnidade(p.readUInt16LE(6), p.readUInt32LE(24));
const lerUnidade = (b, i) => chaveUnidade(b.readUInt16LE(i + 6), b.readUInt32LE(i + 2)); // auid = índice<<48 | objeto<<16

// Tamanho do registro, ou uma frase dizendo o que está errado nele.
function medirRegistro(p, o, limite) {
  const a = p[o];
  const tipo = (a >> 1) & 7;
  if (tipo === 2) return 9; // atalho para um registro que mudou de página
  if (tipo === 7) return 'tipo de registro inválido';
  if (tipo === 4) {
    const t = p.readUInt16LE(o + 2);
    return t < 14 || o + t > limite ? 'tamanho impossível' : t;
  }
  let fim;
  if (tipo === 3 || tipo === 5) fim = o + p.readUInt16LE(14);
  else {
    const f = p.readUInt16LE(o + 2);
    if (f < 4 || o + f > limite) return 'tamanho impossível';
    fim = o + f;
  }
  if (a & 0x10) {
    if (fim + 2 > limite) return 'registro passa do fim da página';
    const colunas = p.readUInt16LE(fim);
    if (!colunas || colunas > 1024) return 'quantidade de colunas impossível';
    fim += 2 + ((colunas + 7) >> 3);
  }
  if (a & 0x20) {
    if (fim + 2 > limite) return 'registro passa do fim da página';
    const n = p.readUInt16LE(fim);
    fim += 2 + n * 2;
    if (n > 1024 || fim > limite) return 'campos de texto impossíveis';
    let antes = fim - o;
    for (let i = fim - n * 2; i < fim; i += 2) {
      const x = p.readUInt16LE(i) & 0x7fff;
      if (x < antes) return 'campos de texto fora de ordem';
      antes = x;
    }
    if (n) fim = o + antes;
  }
  if (a & 0x40) fim += 14; // marca de versão (snapshot)
  return fim > limite ? 'registro passa do fim da página' : fim - o;
}

function registros(p) { // posições dos registros
  const n = p.readUInt16LE(22);
  const r = [];
  for (let i = 0; i < n && 8190 - i * 2 >= 96; i++) r.push(p.readUInt16LE(8190 - i * 2));
  return r;
}

function textoVariavel(p, o, qual) {
  let i = o + p.readUInt16LE(o + 2);
  i += 2 + ((p.readUInt16LE(i) + 7) >> 3);
  const n = p.readUInt16LE(i);
  if (qual >= n) return '';
  const ini = qual ? p.readUInt16LE(i + 2 + (qual - 1) * 2) & 0x7fff : i + 2 + n * 2 - o;
  return p.toString('utf16le', o + ini, o + (p.readUInt16LE(i + 2 + qual * 2) & 0x7fff));
}

// ------- Catálogo: de que tabela é cada página -------
class Catalogo {
  constructor() {
    this.unidades = new Map(); // unidade -> { rowset, tipo }
    this.rowsets = new Map();  // rowset -> { objeto, indice, compressao }
    this.objetos = new Map();
    this.esquemas = new Map();
    this.indices = new Map();
    this.colunas = new Map();
    this.chaves = new Map();   // rowset -> primeira coluna da chave
    this.colunasDoIndice = new Map(); // tabela:índice:ordem -> coluna da tabela
  }
  guardar(p) {
    if (p[1] !== 1 || p[3] !== 0) return;
    const ler = Catalogo.LEITORES[`${p.readUInt32LE(24)}:${p.readUInt16LE(6)}`];
    if (!ler) return;
    for (const o of registros(p)) {
      if (o < 96 || o > 8100 || (p[o] >> 1) & 7) continue; // apagado ou ilegível
      try { ler(this, p, o); } catch { /* registro ilegível: fica sem nome */ }
    }
  }
  de(p) {
    const u = this.unidades.get(unidadeDaPagina(p));
    return u && this.rowsets.get(u.rowset) ? { ...this.rowsets.get(u.rowset), rowset: u.rowset, tipoUnidade: u.tipo } : null;
  }
  colunaDaChave(info, chave) {
    const n = info.indice > 1 ? this.colunasDoIndice.get(`${info.objeto}:${info.indice}:${chave.coluna}`) : chave.coluna;
    return this.colunas.get(`${info.objeto}:${n}`);
  }
  nome(objeto) {
    const o = this.objetos.get(objeto);
    if (!o) return null;
    const e = this.esquemas.get(o.esquema);
    return e && e !== 'dbo' ? `${e}.${o.nome}` : o.nome;
  }
}
Catalogo.LEITORES = {
  '7:0': (c, p, o) => c.unidades.set(lerUnidade(p, o + 4), { tipo: p[o + 12], rowset: p.readBigUInt64LE(o + 13) }),
  '5:0': (c, p, o) => c.rowsets.set(p.readBigUInt64LE(o + 4), { objeto: p.readInt32LE(o + 13), indice: p.readInt32LE(o + 17), compressao: p[o + 39] }),
  '34:1': (c, p, o) => c.objetos.set(p.readInt32LE(o + 4), { esquema: p.readInt32LE(o + 8), tipo: p.toString('latin1', o + 17, o + 19), nome: textoVariavel(p, o, 0) }),
  '64:1': (c, p, o) => { if (p[o + 4] === 50) c.esquemas.set(p.readInt32LE(o + 5), textoVariavel(p, o, 0)); },
  '54:1': (c, p, o) => c.indices.set(`${p.readInt32LE(o + 4)}:${p.readInt32LE(o + 8)}`, { status: p.readInt32LE(o + 12), tipo: p[o + 21], nome: textoVariavel(p, o, 0) }),
  '41:1': (c, p, o) => { if (!p.readInt16LE(o + 8)) c.colunas.set(`${p.readInt32LE(o + 4)}:${p.readInt32LE(o + 10)}`, textoVariavel(p, o, 0)); },
  '55:1': (c, p, o) => c.colunasDoIndice.set(`${p.readInt32LE(o + 4)}:${p.readInt32LE(o + 8)}:${p.readInt32LE(o + 12)}`, p.readInt32LE(o + 20)),
  '3:0': (c, p, o) => {
    if (p.readInt16LE(o + 36) !== 1) return;
    c.chaves.set(p.readBigUInt64LE(o + 4), { tipo: p[o + 28], coluna: p.readInt32LE(o + 12), posicao: p.readInt16LE(o + 44), bitNulo: p.readInt16LE(o + 48) });
  }
};

const INTEIROS = { 48: (p, i) => p[i], 52: (p, i) => p.readInt16LE(i), 56: (p, i) => p.readInt32LE(i), 127: (p, i) => Number(p.readBigInt64LE(i)) };

// Valor da primeira coluna da chave neste registro (null: vazio ou de um tipo que não lemos).
function valorDaChave(p, o, chave) {
  if (!chave) return null;
  try {
    if (chave.posicao > 0 && INTEIROS[chave.tipo]) {
      const fixo = (p[o] >> 1) & 7 ? p.readUInt16LE(14) : p.readUInt16LE(o + 2);
      if (chave.posicao >= fixo) return null;
      if (p[o] & 0x10 && chave.bitNulo > 0 && p[o + fixo + 2 + ((chave.bitNulo - 1) >> 3)] & (1 << ((chave.bitNulo - 1) & 7))) return null;
      return INTEIROS[chave.tipo](p, o + chave.posicao);
    }
  } catch { /* fora da página */ }
  return null;
}

// Confere uma página por dentro. Devolve [{ regra, registro, texto }].
function conferirPagina(p, info, chave) {
  const achados = [];
  const achar = (regra, registro, texto) => achados.push({ regra, registro, texto });
  const n = p.readUInt16LE(22);
  const livreEm = p.readUInt16LE(30);
  const limite = 8192 - n * 2;
  if (limite < 96 || livreEm > limite || livreEm < 96) {
    achar('cabecalho', null, 'cabeçalho da página com valores impossíveis');
    return achados;
  }
  const pos = registros(p);
  const ordem = pos.map((o, i) => ({ o, i })).filter(x => x.o !== 0).sort((a, b) => a.o - b.o);
  let ok = true;
  for (let k = 0; k < ordem.length; k++) {
    const { o, i } = ordem[k];
    if (o < 96 || o >= livreEm) { achar('registro', i, 'registro aponta para fora da área de dados'); ok = false; continue; }
    if (info.compressao) continue;
    const t = medirRegistro(p, o, limite);
    if (typeof t === 'string') { achar('registro', i, t); ok = false; continue; }
    if (k + 1 < ordem.length && o + t > ordem[k + 1].o) { achar('registro', i, 'registro invade o seguinte'); ok = false; }
  }
  // Num índice, a primeira coluna da chave só sobe (ou só desce) dentro da página.
  if (ok && !info.compressao && p[3] === 0 && info.indice > 0 && chave) {
    const lidos = pos.map((o, i) => ({ i, v: o ? valorDaChave(p, o, chave) : null })).filter(x => x.v !== null);
    let subidas = 0;
    let descidas = 0;
    for (let k = 1; k < lidos.length; k++) { if (lidos[k].v > lidos[k - 1].v) subidas++; else if (lidos[k].v < lidos[k - 1].v) descidas++; }
    const sinal = subidas >= descidas ? 1 : -1;
    const fora = new Set();
    for (let k = 1; subidas && descidas && k < lidos.length; k++) {
      if ((lidos[k].v - lidos[k - 1].v) * sinal >= 0) continue;
      // O culpado é o anterior quando, sem ele, a ordem volta ao normal.
      const semAnterior = k < 2 || (lidos[k].v - lidos[k - 2].v) * sinal >= 0;
      fora.add(semAnterior ? lidos[k - 1].i : lidos[k].i);
    }
    for (const i of fora) achar('ordem', i, 'registro fora de ordem no índice');
  }
  return achados;
}

// Banco vindo de versões antigas usa TORN_PAGE_DETECTION: 2 bits de cada setor de 512 bytes são
// trocados por um padrão, e os originais vão para o cabeçalho. A posição exata é descoberta nas
// próprias páginas: só vale se quase todas concordarem.
class PaginaRasgada {
  constructor() {
    this.total = 0;
    this.opcoes = [];
    for (const byte of [0, 1, 2, 3, 508, 509, 510, 511]) for (const desloca of [0, 6]) this.opcoes.push({ byte, desloca, certas: 0, direta: 0, inversa: 0 });
    this.escolha = null;
  }
  static setores(p, { byte, desloca }) { const r = []; for (let s = 1; s < 16; s++) r.push((p[s * 512 + byte] >> desloca) & 3); return r; }
  static combina(p, x) {
    const s = PaginaRasgada.setores(p, x);
    const padrao = p.readUInt32LE(60) & 3;
    return (padrao === 1 || padrao === 2) && s.every(v => v === padrao);
  }
  static restaurar(p, x, inversa) {
    const bits = p.readUInt32LE(60);
    for (let s = 1; s < 16; s++) {
      const i = s * 512 + x.byte;
      p[i] = (p[i] & ~(3 << x.desloca)) | (((bits >>> (inversa ? 32 - s * 2 : s * 2)) & 3) << x.desloca);
    }
  }
  amostrar(p) {
    if (this.total >= 2000) return;
    this.total++;
    for (const x of this.opcoes) {
      if (!PaginaRasgada.combina(p, x)) continue;
      x.certas++;
      for (const inversa of [false, true]) {
        const q = Buffer.from(p);
        PaginaRasgada.restaurar(q, x, inversa);
        if (![1, 2].includes(q[1]) || !conferirPagina(q, { compressao: 0, indice: 0 }).length) x[inversa ? 'inversa' : 'direta']++;
      }
    }
  }
  decidir() {
    const m = this.opcoes.reduce((a, b) => (b.certas > a.certas ? b : a));
    if (this.total >= 20 && m.certas >= this.total * 0.95) this.escolha = { ...m, inversa: m.inversa > m.direta };
  }
  // true: inteira (e já com os bits originais); false: rasgada; null: não sabemos conferir.
  conferir(p) {
    if (!this.escolha) return null;
    if (!PaginaRasgada.combina(p, this.escolha)) return false;
    PaginaRasgada.restaurar(p, this.escolha, this.escolha.inversa);
    return true;
  }
}
