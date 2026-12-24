// Aba Diagnóstico: escolher o arquivo -> ver o resultado -> consertar, se precisar.
// Monta a própria aba e o próprio painel, sem usar nada do app.js.
// Texto vindo do servidor ou do arquivo entra com textContent, nunca como HTML.
(() => {
  const barra = document.getElementById('abasTipo');
  const form = document.getElementById('migradorForm');
  if (!barra || !form) return;

  const TITULOS = { ok: '✅ Tudo certo', avisos: '⚠️ Sem corrupção, mas atenção', corrompido: '❌ Está corrompido', inconclusivo: '❔ Não deu para concluir' };
  const ESTADOS = { sumiu: 'Não foi recuperada', ilegivel: 'Não dá para ler', perdeu: 'Perdeu registros', aumentou: 'Tem mais registros', sem_base: 'Original não deixou contar' };

  function el(tag, props = {}, ...filhos) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'classe') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e[k] = v;
    }
    e.append(...filhos.filter(Boolean));
    return e;
  }

  // ------- Aba -------
  document.head.append(el('link', { rel: 'stylesheet', href: '/diagnostico/diagnostico.css' }));
  const painel = el('div', { id: 'painelDiagnostico' });
  form.before(painel);
  const aba = el('button', { type: 'button', classe: 'aba-tipo aba-diagnostico', textContent: '🩺 Diagnóstico' });
  aba.setAttribute('role', 'tab');
  aba.setAttribute('aria-selected', 'false');
  barra.append(aba);
  barra.addEventListener('click', (e) => {
    const clicada = e.target.closest('.aba-tipo');
    if (!clicada) return;
    document.body.classList.toggle('modo-diagnostico', clicada === aba);
    barra.querySelectorAll('.aba-tipo').forEach(b => b.setAttribute('aria-selected', String(b === clicada)));
  });

  // ------- Servidor -------
  async function pedir(rota, opcoes) {
    let r;
    try { r = await fetch(`/diagnostico/api/${rota}`, opcoes); } catch { throw new Error('Não consegui ler o arquivo ou falar com o app. Se o banco estiver em uso, feche o sistema e tente de novo.'); }
    const d = await r.json().catch(() => ({ erro: 'Resposta inválida do app.' }));
    if (!r.ok) throw new Error(d.erro || 'Erro inesperado.');
    return d;
  }
  const mandar = (rota, corpo) => pedir(rota, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) });

  let nomeArquivo = '';
  let id = null;

  async function acompanhar(titulo, comecar, aoTerminar) {
    const etapa = el('p', { textContent: 'Copiando o arquivo...' });
    etapa.setAttribute('role', 'status');
    painel.replaceChildren(el('div', { classe: 'diag-cartao' }, el('h2', { textContent: titulo }),
      el('p', { classe: 'diag-arquivo', textContent: nomeArquivo }), etapa,
      el('div', { classe: 'win98-progress' }, el('div', { classe: 'win98-progress-bar' }))));
    try {
      ({ id } = await comecar());
      for (;;) {
        const a = await pedir(`andamento/${id}`);
        if (a.estado === 'pronto') return aoTerminar(a.resultado);
        if (a.estado === 'erro') return a.pedirSenha ? telaSenha(a.erro) : telaErro(a.erro);
        if (a.etapa) etapa.textContent = a.etapa;
        await new Promise(ok => setTimeout(ok, 500));
      }
    } catch (e) { telaErro(e.message); }
  }

  // ------- Telas -------
  const botaoOutro = () => el('button', { type: 'button', textContent: 'Analisar outro arquivo', onclick: telaInicial });

  function cartao(situacao, titulo, resumo, ...resto) {
    const c = el('div', { classe: `diag-cartao ${situacao}`, tabIndex: -1 }, el('h2', { textContent: titulo }),
      el('p', { classe: 'diag-arquivo', textContent: nomeArquivo }), el('p', { textContent: resumo }), ...resto);
    painel.replaceChildren(c);
    c.focus();
  }

  function detalhes(rotulo, cabecalho, linhas) {
    if (!linhas.length) return null;
    return el('details', {}, el('summary', { textContent: rotulo }), el('div', { classe: 'diag-lista' }, el('table', {},
      el('thead', {}, el('tr', {}, ...cabecalho.map(t => el('th', { textContent: t })))),
      el('tbody', {}, ...linhas.map(l => el('tr', {}, ...l.map(v => el('td', { textContent: v === null || v === '' ? '-' : String(v) }))))))));
  }

  function telaInicial() {
    const botao = el('button', { type: 'button', classe: 'btn-submit', textContent: '🔎 Analisar', disabled: true, onclick: () => analisar(entrada.files[0]) });
    // Sem filtro de extensão: o tipo é reconhecido pelo conteúdo, e há backup com qualquer nome.
    const entrada = el('input', { type: 'file', id: 'diagArquivo', onchange: () => { botao.disabled = !entrada.files.length; } });
    painel.replaceChildren(
      el('p', { textContent: 'Escolha o arquivo e descubra se ele está corrompido. O seu arquivo não é alterado e não sai deste computador.' }),
      el('div', { classe: 'form-group' },
        el('label', { htmlFor: 'diagArquivo', textContent: 'Arquivo do banco de dados ou backup' }), entrada,
        el('div', { classe: 'chave-pk-hint', textContent: 'SQL Server (.bak), MySQL (.sql), PostgreSQL (.dump, .backup, .sql), Firebird (.fdb, .fbk) ou SQLite (.db)' })),
      botao);
  }

  function analisar(arquivo) {
    nomeArquivo = arquivo.name;
    acompanhar('🔎 Analisando...', () => pedir(`arquivo?nome=${encodeURIComponent(arquivo.name)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: arquivo
    }), telaResultado);
  }

  function telaResultado(r) {
    if (r.banco) nomeArquivo = `${nomeArquivo} · ${r.banco}`;
    cartao(r.situacao, TITULOS[r.situacao], r.resumo,
      detalhes('Ver detalhes técnicos', ['Onde', 'Problema'], r.itens.map(i => [i.objeto, i.detalhe])),
      el('div', { classe: 'diag-botoes' },
        r.consertavel ? el('button', { type: 'button', textContent: '🔧 Consertar', onclick: () => consertar(false) }) : null, botaoOutro()));
  }

  function consertar(aceitaPerda) {
    acompanhar('🔧 Consertando...', () => mandar('consertar', { id, aceitaPerda }), telaConserto);
  }

  function telaConserto(r) {
    if (r.precisaPerda) {
      return cartao('avisos', '⚠️ Uma parte não pode mais ser lida',
        'Dá para montar um banco novo com o resto, pulando só o pedaço danificado. Os registros desse pedaço se perdem, e o seu arquivo original continua como está. Se você tiver um backup mais antigo que esteja bom, compare os dois antes de decidir.',
        el('div', { classe: 'diag-botoes' }, el('button', { type: 'button', textContent: '🔧 Salvar o que der', onclick: () => consertar(true) }), botaoOutro()));
    }
    cartao(r.situacao, { ok: '✅ Banco consertado', avisos: '⚠️ Consertado, mas confira', corrompido: '❌ Não deu para recuperar' }[r.situacao], r.resumo,
      detalhes('Ver as tabelas com diferença', ['Tabela', 'Antes', 'Depois', 'Situação'], r.linhas.map(l => [l.tabela, l.antes, l.depois, ESTADOS[l.estado]])),
      detalhes('Ver o que não foi recriado', ['Aviso'], (r.problemas || []).map(p => [p])),
      el('div', { classe: 'diag-botoes' },
        r.temArquivo && r.situacao !== 'corrompido' ? el('button', { type: 'button', textContent: '💾 Baixar o banco consertado', onclick: () => el('a', { href: `/diagnostico/api/baixar/${id}`, download: '' }).click() }) : null, botaoOutro()));
  }

  function telaSenha(mensagem) {
    const senha = el('input', { type: 'password', id: 'diagSenha', autocomplete: 'off', onkeydown: (e) => { if (e.key === 'Enter') enviar(); } });
    const enviar = () => acompanhar('🔎 Analisando...', () => mandar('senha', { id, senha: senha.value }), telaResultado);
    cartao('avisos', '🔑 Falta a senha', mensagem, el('label', { htmlFor: 'diagSenha', textContent: 'Senha' }), senha,
      el('div', { classe: 'diag-botoes' }, el('button', { type: 'button', textContent: 'Continuar', onclick: enviar }), botaoOutro()));
    senha.focus();
  }

  const telaErro = (mensagem) => cartao('erro', '⚠️ Não consegui analisar', mensagem, el('div', { classe: 'diag-botoes' }, botaoOutro()));

  telaInicial();
})();
