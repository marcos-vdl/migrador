// Lê um backup do SQL Server (.bak) sem precisar do SQL Server.
//
// Roda numa thread separada e é carregado como texto, então só usa módulos do próprio Node.
// O arquivo é lido aos poucos: a memória usada é a mesma para um backup de 10 MB ou de 100 GB.
//
// Formato: o backup é uma "fita" (Microsoft Tape Format) com blocos TAPE, SSET, MSDA... Dentro
// dos blocos MSDA, o fluxo MQDA traz as páginas do banco, de 8 KB cada. Cada página leva um
// código de conferência (PAGE_VERIFY CHECKSUM), que recalculamos aqui.
// Backup compactado começa com MSSQLBAK e traz a mesma fita em blocos Xpress Huffman (MS-XCA).
const { parentPort, workerData } = require('worker_threads');
const fs = require('fs');

class Dano extends Error {}         // o arquivo está errado
class Desconhecido extends Error {} // é um formato que não sabemos ler: não dá para afirmar nada
class Fim extends Error {}          // o arquivo acabou

const PAGINA = 8192;

// ------- De onde vêm os bytes -------
class Arquivo {
  constructor(caminho) {
    this.fd = fs.openSync(caminho, 'r');
    this.tamanho = fs.fstatSync(this.fd).size;
    this.pos = 0;
    this.buf = Buffer.alloc(1 << 20);
    this.ini = 0;
    this.fim = 0;
  }
  ler(n) { // o pedaço devolvido só vale até a próxima leitura
    if (this.pos < this.ini || this.pos + n > this.fim) {
      const lidos = fs.readSync(this.fd, this.buf, 0, this.buf.length, this.pos);
      this.ini = this.pos;
      this.fim = this.pos + lidos;
      if (lidos < n) throw new Fim();
    }
    const i = this.pos - this.ini;
    this.pos += n;
    return this.buf.subarray(i, i + n);
  }
  pular(n) {
    if (this.pos + n > this.tamanho) throw new Fim();
    this.pos += n;
  }
  acabou() { return this.pos >= this.tamanho; }
}

const tabela = new Uint16Array(32768);
function descompactar(ent, saida, tamanho) {
  if (ent.length < 260) throw new Dano('bloco compactado curto demais');
  let e = 0;
  for (let l = 1; l <= 15; l++) {
    const passo = 1 << (15 - l);
    for (let s = 0; s < 512; s++) {
      if (((s & 1 ? ent[s >> 1] >> 4 : ent[s >> 1] & 15)) !== l) continue;
      if (e + passo > 32768) throw new Dano('tabela de compactação inválida');
      tabela.fill((s << 4) | l, e, e + passo);
      e += passo;
    }
  }
  if (e !== 32768) throw new Dano('tabela de compactação inválida');
  let ip = 260;
  let op = 0;
  let bits = ((ent[256] | (ent[257] << 8)) << 16) | ent[258] | (ent[259] << 8);
  let sobra = 16;
  const andar = (k) => {
    bits <<= k;
    sobra -= k;
    if (sobra < 0) {
      const w = ip + 1 < ent.length ? ent[ip] | (ent[ip + 1] << 8) : 0;
      bits |= w << -sobra;
      sobra += 16;
      ip += 2;
    }
  };
  while (op < tamanho) {
    const t = tabela[bits >>> 17];
    andar(t & 15);
    let s = t >> 4;
    if (s < 256) { saida[op++] = s; continue; }
    s -= 256;
    let len = s & 15;
    const nb = s >> 4;
    if (len === 15) {
      len = ent[ip++];
      if (len === 255) { len = ent[ip] | (ent[ip + 1] << 8); ip += 2; if (len < 15) throw new Dano('bloco compactado inválido'); len -= 15; }
      len += 15;
    }
    len += 3;
    const dist = nb ? (1 << nb) + (bits >>> (32 - nb)) : 1;
    if (nb) andar(nb);
    if (!(dist <= op && op + len <= tamanho)) throw new Dano('bloco compactado inválido');
    for (const fim = op + len; op < fim; op++) saida[op] = saida[op - dist];
  }
  if (ip > ent.length + 4) throw new Dano('bloco compactado incompleto');
}

// Mostra o backup compactado como se fosse a fita aberta.
class Compactado {
  constructor(arq) {
    this.arq = arq;
    const versao = arq.ler(16).readUInt32LE(8);
    // v1: SQL Server 2008 a 2012; v2: 2014 em diante. Muda o tamanho do cabeçalho de cada bloco.
    const def = { 1: { marca: 0x81, fim: 0x8c, cab: 8 }, 2: { marca: 0x21, fim: 0x2c, cab: 28 } }[versao];
    if (!def) throw new Desconhecido(`compactação versão ${versao}`);
    this.def = def;
    this.pos = 0;
    this.bloco = Buffer.alloc(65536);
    this.i = 0;
    this.n = 0;
    this.terminou = false;
    // A fita começa depois do primeiro SFMB, que não é compactado e diz o tamanho do bloco.
    for (const t of [512, 4096, 1024, 2048, 8192, 16384, 32768, 65536]) {
      arq.pos = t;
      const c = arq.ler(52);
      if (c.toString('latin1', 0, 4) === 'SFMB' && somaCerta(c, 26)) { arq.pos = t + c.readUInt16LE(8); this.base = c.readUInt16LE(8); break; }
    }
    if (!this.base) throw new Dano('começo do backup ilegível');
  }
  proximo() {
    if (this.terminou) return false;
    const { marca, fim, cab } = this.def;
    const onde = this.arq.pos;
    const c = this.arq.ler(cab);
    if (c[0] === fim && c[1] === 0) {
      // Rodapé dos blocos. Depois dele ainda vem o fechamento da fita.
      this.terminou = true;
      let pos = Math.ceil((onde + cab) / this.base) * this.base;
      let fechado = false;
      for (; pos + 52 <= this.arq.tamanho; pos += this.base) {
        this.arq.pos = pos;
        const s = this.arq.ler(52);
        if (s.toString('latin1', 0, 4) === 'SFMB' && somaCerta(s, 26)) fechado = true;
      }
      if (!fechado) throw new Fim();
      this.arq.pos = this.arq.tamanho;
      return false;
    }
    if (c[0] !== marca || !c[1]) {
      if (c[0] !== marca && !this.pareceBloco(onde)) throw new Dano(`bloco compactado irreconhecível na posição ${onde}`);
      throw new Desconhecido(`bloco do tipo ${c[0].toString(16)}`);
    }
    this.n = c[1] * 512;
    descompactar(this.arq.ler(c.readUInt16LE(2)), this.bloco, this.n);
    this.i = 0;
    return true;
  }
  // Bloco de outro tipo, mas com tamanho de página cheio: deve ser uma variação do formato, não dano.
  pareceBloco(onde) { this.arq.pos = onde; return this.arq.ler(4)[1] === 0x80; }
  ler(n) {
    if (this.i === this.n && !this.proximo()) throw new Fim();
    if (this.i + n <= this.n) { this.i += n; this.pos += n; return this.bloco.subarray(this.i - n, this.i); }
    const r = Buffer.alloc(n);
    for (let f = 0; f < n;) {
      if (this.i === this.n && !this.proximo()) throw new Fim();
      const k = Math.min(n - f, this.n - this.i);
      this.bloco.copy(r, f, this.i, this.i + k);
      this.i += k;
      f += k;
    }
    this.pos += n;
    return r;
  }
  pular(n) { while (n > 0) { const k = Math.min(n, 65536); this.ler(k); n -= k; } }
  acabou() { return this.i === this.n && !this.proximo(); }
}

// Os cabeçalhos da fita terminam com o XOR das palavras anteriores.
function somaCerta(b, palavras) {
  let x = 0;
  for (let i = 0; i < palavras - 1; i++) x ^= b.readUInt16LE(i * 2);
  return x === b.readUInt16LE((palavras - 1) * 2);
}

// ------- Páginas do banco -------
const inteiros = new Uint32Array(PAGINA / 4);
const bytes = Buffer.from(inteiros.buffer);
function somaDaPagina(p) {
  p.copy(bytes);
  inteiros[15] = 0; // o próprio código fica fora da conta
  let total = 0;
  for (let s = 0; s < 16; s++) {
    let x = 0;
    for (let i = s * 128, f = i + 128; i < f; i++) x ^= inteiros[i];
    const g = 15 - s;
    total ^= g ? (x << g) | (x >>> (32 - g)) : x;
  }
  return total >>> 0;
}
const ZEROS = Buffer.alloc(PAGINA);

const r = { paginas: 0, conferidas: 0, semCodigo: 0, reservadas: 0, ruins: 0, zeradas: 0, rasgadas: 0, porDentro: 0, naoLidas: 0, lista: [], erros: [], totalErros: 0, ligacoes: [], totalLigacoes: 0, contagens: [], conjuntos: 0, terminou: false };

// Lemos o arquivo duas vezes. Na primeira, só o catálogo e o mapa do que está em uso, que podem
// estar em qualquer ponto do arquivo. Na segunda, conferimos cada página sabendo de que tabela ela é.
let volta = 1;
const contextos = []; // um por backup dentro do arquivo
let ctx = null;
function trocarContexto(k) {
  if (!contextos[k]) contextos[k] = { pfs: new Map(), catalogo: new Catalogo(), rasgada: new PaginaRasgada(), regras: new Map(), linhas: new Map(), arquivos: new Map() };
  ctx = contextos[k];
}

let suspeitas = [];
let anterior = null;  // última extensão com número conhecido
let semNumero = [];   // extensões seguintes a ela em que nenhuma página diz seu número

function emUso(arquivo, n) {
  const mapa = ctx.pfs.get(`${arquivo}:${n < 8088 ? 1 : n - (n % 8088)}`);
  return mapa ? !!(mapa[n % 8088] & 0x40) : null;
}

function estudar(p) {
  if (p[0] !== 1) return;
  if (p[1] === 11) ctx.pfs.set(`${p.readUInt16LE(36)}:${p.readUInt32LE(32)}`, Buffer.from(p.subarray(100, 100 + 8088)));
  const flags = p.readUInt16LE(4);
  if (flags & 0x100 && !(flags & 0x200) && p[1] <= 2) ctx.rasgada.amostrar(p);
  ctx.catalogo.guardar(p);
}

// Depois do DBCC CHECKDB: descobre que linhas ficam nas páginas que ele acusou.
const alvos = new Set(workerData.paginas || []); // "arquivo:página"
r.linhas = {};
function localizar(p) {
  if (p[0] !== 1 || p[1] !== 1 || p[3] !== 0) return;
  const cat = ctx.catalogo;
  const info = cat.de(p);
  if (!info || info.indice !== 1 || info.compressao) return;
  const chave = cat.chaves.get(info.rowset);
  const coluna = chave && cat.colunaDaChave(info, chave);
  if (!coluna) return;
  const eu = `${p.readUInt16LE(36)}:${p.readUInt32LE(32)}`;
  const depois = `${p.readUInt16LE(20)}:${p.readUInt32LE(16)}`;
  const antes = `${p.readUInt16LE(12)}:${p.readUInt32LE(8)}`;
  if (alvos.has(eu)) return;
  const valores = () => registros(p).filter(o => o >= 96 && o < 8100).map(o => valorDaChave(p, o, chave)).filter(v => v !== null);
  // A página ruim não é confiável, mas as vizinhas dizem onde ela começa e termina.
  if (alvos.has(depois)) { const v = valores(); if (v.length) r.linhas[depois] = { ...r.linhas[depois], coluna, de: v[v.length - 1] }; }
  if (alvos.has(antes)) { const v = valores(); if (v.length) r.linhas[antes] = { ...r.linhas[antes], coluna, ate: v[0] }; }
}

function conferirExtensao(paginas) { // 8 páginas seguidas do mesmo arquivo do banco
  if (volta === 1) return paginas.forEach(estudar);
  if (alvos.size) return paginas.forEach(localizar);
  let base = null;
  const ruins = [];
  const boas = [];
  paginas.forEach((p, i) => {
    r.paginas++;
    if (p.equals(ZEROS)) { ruins.push({ i, tipo: -1 }); return; } // vazia: só é normal se não estiver em uso
    const certa = somaDaPagina(p) === p.readUInt32LE(60);
    const numero = p.readUInt32LE(32);
    const cabecalhoBom = p[0] === 1 && p[1] >= 1 && p[1] <= 20 && numero % 8 === i;
    const flags = p.readUInt16LE(4);
    // Páginas reservadas para uso futuro (tipo 101): vêm sem número, sem dados e sem código.
    if (p[0] === 1 && p[1] === 101 && !flags && !numero && !p.readUInt32LE(60) && p.compare(ZEROS, 2, 28, 2, 28) === 0) { r.reservadas++; return; }
    let rasgada = false;
    if (certa) r.conferidas++;
    else if (cabecalhoBom && !(flags & 0x200)) {
      if (flags & 0x100) rasgada = ctx.rasgada.conferir(p);
      if (rasgada === false && flags & 0x100) { ruins.push({ i, tipo: p[1], rasgada: true }); r.rasgadas++; if (!base) base = { arquivo: p.readUInt16LE(36), pagina: numero - i }; return; } else if (rasgada === true) r.conferidas++; else r.semCodigo++;
    } else { ruins.push({ i, tipo: cabecalhoBom ? p[1] : 0 }); return; }
    if (!cabecalhoBom) return;
    if (!base) base = { arquivo: p.readUInt16LE(36), pagina: numero - i };
    else if (numero - i !== base.pagina) { ruins.push({ i, tipo: 0 }); return; }
    boas.push({ p, numero, naoLida: rasgada === null });
  });
  const grupo = { base, ruins };
  if (base) {
    // As extensões vêm em ordem. Se as sem número cabem exatamente entre duas conhecidas, sabemos quais são.
    if (anterior && anterior.arquivo === base.arquivo && base.pagina - anterior.pagina === 8 * (semNumero.length + 1)) {
      semNumero.forEach((g, k) => { g.base = { arquivo: base.arquivo, pagina: anterior.pagina + 8 * (k + 1) }; });
    }
    anterior = base;
    semNumero = [];
    for (const b of boas) if (emUso(base.arquivo, b.numero) !== false) porDentro(b.p, base.arquivo, b.numero, b.naoLida);
  } else semNumero.push(grupo);
  if (ruins.length) suspeitas.push(grupo);
}

function regra(nome) {
  let x = ctx.regras.get(nome);
  if (!x) ctx.regras.set(nome, x = { vistas: 0, falhas: 0, lista: [] });
  return x;
}
function descrever(info) {
  const tabela = info ? ctx.catalogo.nome(info.objeto) : null;
  const indice = info && info.indice > 1 ? ctx.catalogo.indices.get(`${info.objeto}:${info.indice}`) : null;
  return { tabela: tabela || 'Tabela não identificada', indice: indice ? indice.nome : null };
}

function porDentro(p, arquivo, numero, naoLida) {
  if (p[1] < 1 || p[1] > 4) return;
  if (naoLida) { r.naoLidas++; return; }
  r.porDentro++;
  const cat = ctx.catalogo;
  const info = cat.de(p);
  // As tabelas internas do SQL Server têm ordem e contagem próprias: essas duas regras são só para as do usuário.
  const objeto = info && cat.objetos.get(info.objeto);
  const deUsuario = !!objeto && objeto.tipo === 'U ';
  const chave = deUsuario ? cat.chaves.get(info.rowset) : null;
  // Sem saber a tabela não sabemos se os registros são compactados: confere só o cabeçalho.
  const achados = conferirPagina(p, info || { compressao: 1, indice: 0 }, chave);
  for (const nome of ['cabecalho', 'registro', 'ordem']) regra(nome).vistas++;
  const ilegiveis = new Set(achados.map(a => a.registro)); // não servem de referência para os vizinhos
  const jaContou = new Set();
  for (const a of achados) {
    const g = regra(a.regra);
    if (!jaContou.has(a.regra)) { jaContou.add(a.regra); g.falhas++; }
    g.total = (g.total || 0) + 1;
    if (g.lista.length >= 200) continue;
    const pos = registros(p);
    const e = { ...descrever(info), arquivo, pagina: numero, registro: a.registro, texto: a.texto };
    if (chave) {
      const coluna = cat.colunaDaChave(info, chave);
      const valor = (i) => (i >= 0 && i < pos.length && pos[i] >= 96 && pos[i] < 8000 ? valorDaChave(p, pos[i], chave) : null);
      const vizinho = (i, passo) => { for (i += passo; i >= 0 && i < pos.length; i += passo) if (!ilegiveis.has(i)) { const v = valor(i); if (v !== null) return v; } return null; };
      if (coluna && info.indice >= 1 && p[3] === 0) {
        if (a.registro === null) e.faixa = [vizinho(-1, 1), vizinho(pos.length, -1)];
        else if (a.regra === 'ordem') e.valor = valor(a.registro);
        // Registro ilegível: o valor dele não é confiável, mas os vizinhos dizem onde ele está.
        else e.faixa = [vizinho(a.registro, -1), vizinho(a.registro, 1)];
        e.coluna = coluna;
      }
    }
    g.lista.push(e);
  }
  if (!info || info.tipoUnidade !== 1) return;
  // Quantos registros cada índice tem: numa tabela sã, todos têm a mesma quantidade.
  if (deUsuario && p[3] === 0 && p[1] <= 2) {
    const k = `${info.objeto}:${info.indice}`;
    let q = 0;
    for (const o of registros(p)) {
      if (!o || o >= 8192) continue;
      const t = info.compressao ? 0 : (p[o] >> 1) & 7;
      if (t === 0 || t === 1 || t === 3) q++;
    }
    ctx.linhas.set(k, (ctx.linhas.get(k) || 0) + q);
  }
  if (info.indice >= 1) guardarLigacao(p, arquivo, numero);
}

// Páginas de um índice formam uma corrente: a seguinte tem que apontar de volta.
function guardarLigacao(p, arquivo, numero) {
  let a = ctx.arquivos.get(arquivo);
  if (!a) ctx.arquivos.set(arquivo, a = { tam: 0 });
  if (numero >= a.tam) {
    const tam = Math.max(65536, numero + 1, a.tam * 2);
    for (const [k, T] of [['antes', Int32Array], ['depois', Int32Array], ['unidade', Float64Array]]) {
      const novo = new T(tam);
      if (a[k]) novo.set(a[k]);
      a[k] = novo;
    }
    a.tam = tam;
  }
  const lado = (pg, arq) => (p.readUInt32LE(pg) === 0 ? 0 : p.readUInt16LE(arq) === arquivo ? p.readUInt32LE(pg) : -1); // -1: em outro arquivo
  a.antes[numero] = lado(8, 12);
  a.depois[numero] = lado(16, 20);
  a.unidade[numero] = unidadeDaPagina(p);
}

const TIPOS = { 1: 'dados de tabela', 2: 'índice', 3: 'texto longo ou imagem', 4: 'texto longo ou imagem', 8: 'controle interno', 9: 'controle interno', 10: 'controle interno', 11: 'controle interno', 13: 'informações do banco', 15: 'informações do banco' };
function fecharConjunto() {
  if (volta === 1) return ctx && ctx.rasgada.decidir();
  if (!ctx) return;
  for (const s of suspeitas.flatMap(g => g.ruins.map(x => ({ base: g.base, ...x })))) {
    // Página que o SQL Server não está usando pode ter lixo antigo do disco: não é dano.
    const uso = s.base ? emUso(s.base.arquivo, s.base.pagina + s.i) : null;
    if (uso === false) continue;
    if (s.tipo === -1 && !uso) continue; // vazia, e nada diz que deveria ter dados
    r.ruins++;
    if (s.tipo === -1) r.zeradas++;
    if (r.lista.length < 200) r.lista.push({ onde: s.base ? `Arquivo ${s.base.arquivo}, página ${s.base.pagina + s.i}` : 'Posição desconhecida', tipo: s.tipo === -1 ? 'página apagada (só zeros)' : s.rasgada ? 'página gravada pela metade' : TIPOS[s.tipo] || 'conteúdo ilegível' });
  }
  for (const [nomeRegra, g] of ctx.regras) {
    if (!g.falhas) continue;
    // Regra que falha em páginas demais: é o app que não entende este banco, não o banco que está ruim.
    if (g.falhas > Math.max(50, g.vistas * 0.02)) { r.regrasDescartadas = [...(r.regrasDescartadas || []), nomeRegra]; continue; }
    r.totalErros += g.total;
    r.erros.push(...g.lista);
  }
  const cat = ctx.catalogo;
  for (const [arquivo, a] of ctx.arquivos) {
    for (let n = 1; n < a.tam; n++) {
      const d = a.depois[n];
      if (!a.unidade[n] || d <= 0) continue;
      const certo = d < a.tam && a.unidade[d] === a.unidade[n] && a.antes[d] === n;
      if (certo) continue;
      r.totalLigacoes++;
      if (r.ligacoes.length < 100) {
        const u = cat.unidades.get(a.unidade[n]);
        r.ligacoes.push({ ...descrever(u && cat.rowsets.get(u.rowset)), arquivo, pagina: n, seguinte: d });
      }
    }
  }
  const daTabela = new Map(); // tabela -> quantos índices batem com ela
  const novas = [];
  for (const [k, q] of ctx.linhas) {
    const [objeto, indice] = k.split(':').map(Number);
    if (indice < 2) continue;
    const def = cat.indices.get(k);
    const tabela = ctx.linhas.get(`${objeto}:1`) ?? ctx.linhas.get(`${objeto}:0`);
    if (!def || def.tipo !== 2 || def.status & FILTRADO || tabela === undefined) continue;
    if (tabela === q) { daTabela.set(objeto, true); continue; }
    novas.push({ objeto, ...descrever({ objeto, indice }), registros: tabela, noIndice: q });
  }
  for (const { objeto, ...c } of novas) r.contagens.push({ ...c, todosDiferem: !daTabela.has(objeto) && novas.filter(x => x.objeto === objeto).length > 1 });
  suspeitas = [];
  anterior = null;
  semNumero = [];
}
const FILTRADO = 0x20000; // índice com WHERE: tem menos registros de propósito

// ------- A fita -------
const BLOCOS = new Set(['TAPE', 'SSET', 'VOLB', 'DIRB', 'FILE', 'CFIL', 'ESPB', 'ESET', 'EOTM', 'SFMB', 'MSCI', 'MSDA', 'MSTL', 'MSLS']);
const nome = (b) => b.toString('latin1', 0, 4);

function lerPaginas(f, tamanho) {
  if (tamanho <= 2) return f.pular(tamanho);
  if ((tamanho - 2) % PAGINA) throw new Desconhecido('fluxo de páginas com tamanho diferente');
  f.pular(2);
  let grupo = [];
  for (let n = (tamanho - 2) / PAGINA; n > 0; n--) {
    grupo.push(Buffer.from(f.ler(PAGINA)));
    if (grupo.length === 8 || n === 1) { conferirExtensao(grupo); grupo = []; avisar(); }
  }
}

function percorrer(f, compactado) {
  let aberto = false;
  let conjunto = 0;
  while (!f.acabou()) {
    const sobra = f.pos % 512;
    if (sobra) { f.pular(512 - sobra); continue; }
    const inicio = f.pos;
    const c = Buffer.from(f.ler(52));
    const tipo = nome(c);
    if (c.equals(ZEROS.subarray(0, 52)) && !aberto) return; // resto não usado do arquivo
    if (!BLOCOS.has(tipo) || !somaCerta(c, 26)) throw new Dano(`cabeçalho danificado na posição ${inicio}`);
    const evento = c.readUInt16LE(8);
    if (evento < 52) throw new Dano(`cabeçalho danificado na posição ${inicio}`);
    f.pular(evento - 52);
    if (tipo === 'SFMB') continue;
    if (tipo === 'SSET') { fecharConjunto(); trocarContexto(conjunto++); aberto = true; }
    if (tipo === 'ESET' && aberto) { aberto = false; if (volta === 2) r.conjuntos++; }
    for (;;) {
      const resto = f.pos % 4;
      if (resto) f.pular(4 - resto);
      const s = Buffer.from(f.ler(22));
      if (!somaCerta(s, 11)) throw new Dano(`cabeçalho danificado na posição ${f.pos - 22}`);
      const tamanho = Number(s.readBigUInt64LE(8));
      if (nome(s) === 'MQDA') lerPaginas(f, tamanho); else f.pular(tamanho);
      if (nome(s) === 'SPAD') break;
    }
  }
  // No compactado o fechamento (ESET) fica no rodapé, já conferido pelo leitor.
  if (aberto && compactado) { aberto = false; if (volta === 2) r.conjuntos++; }
  if (aberto) throw new Fim();
}

let ultimoAviso = 0;
let arq;
function avisar() {
  if (Date.now() - ultimoAviso < 400) return;
  ultimoAviso = Date.now();
  parentPort.postMessage({ andamento: Math.floor(((volta - 1) * 50) + (arq.pos / arq.tamanho) * 50) });
}

try {
  arq = new Arquivo(workerData.arquivo);
  const compactado = arq.ler(8).toString('latin1') === 'MSSQLBAK';
  r.compactado = compactado;
  for (volta = 1; volta <= 2; volta++) {
    arq.pos = 0;
    ctx = null;
    try {
      percorrer(compactado ? new Compactado(arq) : arq, compactado);
      if (volta === 2) r.terminou = r.conjuntos > 0;
    } catch (e) {
      if (e instanceof Fim) r.cortado = true;
      else if (e instanceof Dano) r.dano = e.message;
      else if (e instanceof Desconhecido) r.desconhecido = e.message;
      else throw e;
    }
    fecharConjunto();
  }
  parentPort.postMessage({ ok: r });
} catch (e) {
  parentPort.postMessage({ erro: e.message });
}
