// Aba Debug: escolher o arquivo -> ver o resultado -> consertar, se precisar.
// Monta a própria aba e o próprio painel, sem usar nada do app.js.
// Texto vindo do servidor ou do arquivo entra com textContent, nunca como HTML.
(() => {
  const barra = document.getElementById('abasTipo');
  const form = document.getElementById('migradorForm');
  if (!barra || !form) return;

  const TITULOS = { ok: '✅ Tudo certo', avisos: '⚠️ Atenção', corrompido: '❌ Está corrompido', inconclusivo: '❔ Não deu para concluir' };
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
  const aba = el('button', { type: 'button', classe: 'aba-tipo aba-diagnostico', textContent: '🐞 Debug' });
  aba.setAttribute('role', 'tab');
  aba.setAttribute('aria-selected', 'false');
  barra.append(aba);
  barra.addEventListener('click', (e) => {
    const clicada = e.target.closest('.aba-tipo');
    if (!clicada) return;
    document.body.classList.toggle('modo-diagnostico', clicada === aba);
    if (clicada === aba) conferirApp();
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

  // A tela é relida do disco, mas o resto do app só ao abrir de novo. Depois de trocar os arquivos do
  // projeto com o app aberto, a tela nova falaria com o app antigo: avisa em vez de dar resultado errado.
  async function conferirApp() {
    let atual = true;
    try { const r = await fetch('/diagnostico/api/atual'); atual = r.ok && (await r.json()).atual; } catch { return; }
    if (atual) return;
    nomeArquivo = '';
    cartao('erro', '🔄 O app aberto é o antigo', 'Os arquivos do Migrador mudaram, mas o app que está aberto ainda é o de antes. Feche tudo e abra de novo. Se continuar, rode no terminal: taskkill /F /IM electron.exe');
  }

  let nomeArquivo = '';
  let id = null;

  async function acompanhar(titulo, comecar, aoTerminar) {
    const etapa = el('span', { textContent: 'Começando...' });
    const numero = el('b');
    const barra = el('div', { classe: 'win98-progress-bar' });
    const trilho = el('div', { classe: 'win98-progress' }, barra);
    const mostrar = (texto, pct) => {
      const temPct = pct !== null && pct !== undefined;
      if (texto) etapa.textContent = texto;
      numero.textContent = temPct ? `${pct}%` : '';
      trilho.classList.toggle('determinado', temPct); // sem %, a barra só vai e volta
      barra.style.width = temPct ? `${pct}%` : '';
    };
    const linha = el('p', { classe: 'diag-etapa' }, etapa, numero);
    linha.setAttribute('role', 'status');
    painel.replaceChildren(el('div', { classe: 'diag-cartao' }, el('h2', { textContent: titulo }),
      el('p', { classe: 'diag-arquivo', textContent: nomeArquivo }), linha, trilho));
    try {
      ({ id } = await comecar(mostrar));
      for (;;) {
        const a = await pedir(`andamento/${id}`);
        if (a.estado === 'pronto') return aoTerminar(a.resultado);
        if (a.estado === 'erro') return a.pedirSenha ? telaSenha(a.erro) : telaErro(a.erro);
        mostrar(a.etapa, a.pct);
        await new Promise(ok => setTimeout(ok, 500));
      }
    } catch (e) { telaErro(e.message); }
  }

  // XMLHttpRequest porque o fetch não informa quanto do arquivo já foi enviado.
  function enviarArquivo(arquivo, mostrar) {
    return new Promise((ok, erro) => {
      const x = new XMLHttpRequest();
      x.open('POST', `/diagnostico/api/arquivo?nome=${encodeURIComponent(arquivo.name)}`);
      x.setRequestHeader('Content-Type', 'application/octet-stream');
      x.upload.onprogress = (e) => { if (e.total) mostrar('Copiando o arquivo...', Math.floor((e.loaded / e.total) * 100)); };
      x.onerror = () => erro(new Error('Não consegui ler o arquivo até o fim. Se ele ainda está sendo baixado ou copiado, espere terminar e tente de novo. Se for um banco em uso, feche o sistema antes.'));
      x.onload = () => {
        let d;
        try { d = JSON.parse(x.responseText); } catch { d = { erro: 'Resposta inválida do app.' }; }
        if (x.status === 200) ok(d); else erro(new Error(d.erro || 'Erro inesperado.'));
      };
      x.send(arquivo);
    });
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

  // Painel com cara de SSMS: comando, abas Resultados/Mensagens e barra de status.
  const COLUNAS = [['msg', 'Msg'], ['nivel', 'Nível'], ['objeto', 'Tabela'], ['linha', 'Linha'], ['pagina', 'Página'], ['detalhe', 'Problema']];
  function painelSql(r) {
    const itens = r.itens || [];
    const mensagens = r.mensagens || [];
    if (!itens.length && !mensagens.length) return null;
    const colunas = COLUNAS.filter(([c]) => itens.some(l => l[c]));
    const grade = el('div', { classe: 'sql-grade' }, itens.length
      ? el('table', {}, el('thead', {}, el('tr', {}, el('th'), ...colunas.map(([, t]) => el('th', { textContent: t })))),
        el('tbody', {}, ...itens.map((l, k) => el('tr', {}, el('th', { textContent: k + 1 }), ...colunas.map(([c]) => el('td', l[c] ? { textContent: l[c], title: l[c] } : { textContent: 'NULL', classe: 'nulo' }))))))
      : el('p', { textContent: '(0 linhas com erro)' }));
    const texto = el('div', { classe: 'sql-mensagens' }, ...mensagens.map(m => el('div', { classe: m.cabecalho ? 'erro' : '' }, m.cabecalho ? el('div', { textContent: m.cabecalho }) : null, el('div', { textContent: m.texto }))));
    const abas = [['▦ Resultados', grade]];
    if (mensagens.length) abas.push(['🗎 Mensagens', texto]);
    const botoes = abas.map(([t, alvo]) => el('button', { type: 'button', textContent: t, onclick: () => mostrar(alvo) }));
    const mostrar = (alvo) => abas.forEach(([, a], k) => { a.hidden = a !== alvo; botoes[k].classList.toggle('ativa', a === alvo); });
    mostrar(itens.length ? grade : texto);
    const comando = (r.passou && !itens.length ? '-- depois do conserto: DBCC CHECKDB sem erros' : r.comando) || '-- análise rápida: leitura direta do backup';
    const consulta = el('div', { classe: 'sql-consulta' });
    for (const parte of comando.startsWith('--') ? [comando] : comando.split(/\b(DBCC|CHECKDB|WITH|ALL_ERRORMSGS)\b/)) consulta.append(/^(DBCC|CHECKDB|WITH|ALL_ERRORMSGS)$/.test(parte) ? el('b', { textContent: parte }) : parte.startsWith('--') ? el('i', { textContent: parte }) : parte);
    return el('div', { classe: 'sql-janela' }, consulta, el('div', { classe: 'sql-abas' }, ...botoes), grade, texto,
      el('div', { classe: 'sql-status' }, el('span', { textContent: itens.length && !r.passou ? '⚠ Consulta concluída com erros.' : '✔ Consulta executada com êxito.' }), el('span', { textContent: `${itens.length} linha(s)` })));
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
    acompanhar('🔎 Analisando...', (mostrar) => enviarArquivo(arquivo, mostrar), telaResultado);
  }

  function telaResultado(r) {
    if (r.banco && !nomeArquivo.endsWith(r.banco)) nomeArquivo = `${nomeArquivo} · ${r.banco}`;
    cartao(r.situacao, r.titulo || TITULOS[r.situacao], r.resumo,
      r.itens.some(i => 'pagina' in i) || r.mensagens ? painelSql(r)
        : r.itens.some(i => i.objeto)
          ? detalhes('Ver detalhes técnicos', ['Onde', 'Problema'], r.itens.map(i => [i.objeto, i.detalhe]))
          : detalhes('Ver detalhes técnicos', ['Problema'], r.itens.map(i => [i.detalhe])),
      el('div', { classe: 'diag-botoes' },
        r.consertavel ? el('button', { type: 'button', textContent: '🔧 Consertar', onclick: () => consertar(false) }) : null,
        r.completa ? el('button', { type: 'button', textContent: '🔬 Análise completa', onclick: telaCompleta }) : null, botaoOutro()));
  }

  function telaCompleta() {
    cartao('avisos', '🔬 Análise completa', 'O app vai restaurar este backup num banco temporário do SQL Server deste computador, rodar a verificação oficial (DBCC CHECKDB) e apagar o banco temporário no fim. Os seus bancos não são alterados. Precisa de espaço livre no disco do tamanho do banco e pode demorar.',
      el('div', { classe: 'diag-botoes' }, el('button', { type: 'button', textContent: 'Começar', onclick: () => acompanhar('🔬 Analisando...', () => mandar('completa', { id }), telaResultado) }), botaoOutro()));
  }

  function consertar(aceitaPerda) {
    acompanhar('🔧 Consertando...', () => mandar('consertar', { id, aceitaPerda }), telaConserto);
  }

  function telaConserto(r) {
    if (r.precisaPerda) {
      return cartao('avisos', '⚠️ Uma parte não pode mais ser lida',
        r.motivo || 'Dá para montar um banco novo com o resto, pulando só o pedaço danificado. Os registros desse pedaço se perdem, e o seu arquivo original continua como está. Se você tiver um backup mais antigo que esteja bom, compare os dois antes de decidir.',
        el('div', { classe: 'diag-botoes' }, el('button', { type: 'button', textContent: r.motivo ? '🔧 Consertar mesmo assim' : '🔧 Salvar o que der', onclick: () => consertar(true) }), botaoOutro()));
    }
    cartao(r.situacao, { ok: '✅ Banco consertado', avisos: '⚠️ Consertado, mas confira', corrompido: '❌ Não deu para recuperar' }[r.situacao], r.resumo,
      r.mensagens ? painelSql(r) : null,
      detalhes('Ver as tabelas com diferença', ['Tabela', 'Antes', 'Depois', 'Situação'], r.linhas.map(l => [l.tabela, l.antes, l.depois, ESTADOS[l.estado]])),
      detalhes('Ver o que não foi recriado', ['Aviso'], (r.problemas || []).map(p => [p])),
      el('div', { classe: 'diag-botoes' },
        r.temArquivo && r.situacao !== 'corrompido' ? el('button', { type: 'button', textContent: '💾 Baixar o banco consertado', onclick: salvar }) : null, botaoOutro()));
  }

  function salvar() {
    acompanhar('💾 Salvando...', () => mandar('salvar', { id }), telaSalvo);
  }

  function telaSalvo(r) {
    const mb = r.tamanho / 1048576;
    cartao('ok', '✅ Backup salvo', `Arquivo completo (${mb >= 1024 ? `${(mb / 1024).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} GB` : `${Math.max(1, Math.round(mb))} MB`}): ${r.caminho}`,
      el('div', { classe: 'diag-botoes' },
        r.podeAbrir ? el('button', { type: 'button', textContent: '📂 Abrir a pasta', onclick: () => mandar('abrir-pasta', { id }).catch(() => {}) }) : null,
        el('button', { type: 'button', textContent: '🔎 Analisar o consertado', onclick: () => {
          nomeArquivo = r.caminho.split(/[\\/]/).pop();
          acompanhar('🔎 Analisando...', () => mandar('conferir', { id }), telaResultado);
        } }), botaoOutro()));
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
