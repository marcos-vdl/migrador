// Tela do Migrador. Todo texto que vem da planilha entra com textContent,
// nunca com innerHTML: um cabeçalho malicioso não consegue virar código na tela.
(() => {
  const $ = (id) => document.getElementById(id);

  const form = $('migradorForm');
  const fileInput = $('planilha');
  const loadingOverlay = $('loadingOverlay');
  const loadingMessage = $('loadingMessage');
  const btnGerar = $('btnGerar');
  const resultadoDiv = $('resultado');
  const blocosContainer = $('blocosContainer');
  const btnDownload = $('btnDownload');
  const statusTexto = $('statusTexto');
  const grupoColunas = $('grupoColunas');
  const containerColunas = $('containerColunas');
  const colunaChaveSelect = $('colunaChave');
  const grupoAba = $('grupoAba');
  const abaSelect = $('aba');
  const estruturaColada = $('estruturaColada');
  const mapeamentoBox = $('mapeamentoBox');
  const mapeamentoContainer = $('mapeamentoContainer');
  const desfazerTudo = $('desfazerTudo');
  const aoErroDica = $('aoErroDica');
  const grupoChavePrimaria = $('grupoChavePrimaria');

  let sqlCompletoAtual = '';

  // ------------------------------------------------------------------
  // ABAS POR TIPO DE CADASTRO
  // Todas usam o mesmo gerador; o que muda é a configuração lembrada e as regras (tags).
  // Uma tag com "colunas" aplica a transformação às colunas de destino cujo nome bate.
  // ------------------------------------------------------------------
  const ABAS = {
    clientes: {
      nome: '👥 Clientes', tabela: 'cliente',
      tags: [
        { id: 'cpf', texto: 'CPF/CNPJ só números (repõe o zero que o Excel tira)', padrao: true, colunas: /cpf|cnpj|cgc/i, transformar: 'cpfcnpj' },
        { id: 'cep', texto: 'CEP só números', padrao: true, colunas: /cep/i, transformar: 'digitos' },
        { id: 'fone', texto: 'Telefone só números', padrao: false, colunas: /fone|celular|telefone|whats|fax/i, transformar: 'digitos' },
        { id: 'nome', texto: 'Nome em MAIÚSCULAS', padrao: false, colunas: /nome|fantasia|razao/i, transformar: 'maiusculo' }
      ]
    },
    produtos: {
      nome: '📦 Produtos', tabela: 'produto',
      tags: [
        { id: 'barras', texto: 'Código de barras da planilha substitui o que o produto já tem', padrao: true },
        { id: 'zeros', texto: 'NCM e CEST: completar zeros à esquerda', padrao: true },
        { id: 'un', texto: 'Unidade em MAIÚSCULAS', padrao: true, colunas: /un$|unid/i, transformar: 'maiusculo' },
        { id: 'desc', texto: 'Descrição em MAIÚSCULAS', padrao: false, colunas: /desc/i, transformar: 'maiusculo' }
      ]
    },
    contas: {
      nome: '💰 Contas', tabela: 'contas',
      tags: [
        { id: 'cpf', texto: 'CPF/CNPJ só números', padrao: true, colunas: /cpf|cnpj|cgc/i, transformar: 'cpfcnpj' },
        { id: 'positivo', texto: 'Valores sempre positivos (tira o sinal de menos)', padrao: false, colunas: /valor|vlr|total|saldo|juros|multa|desconto/i, transformar: 'absoluto' }
      ]
    },
    outros: { nome: '⚙️ Outros', tabela: 'minha_tabela', tags: [] }
  };
  let abaAtual = 'outros';
  let estadoAbas = {};          // configuração salva de cada aba
  let escolhasSalvas = {};      // mapeamento lembrado da aba: só o que o usuário escolheu (coluna da planilha -> destino)
  const escolhasManuais = new Set(); // colunas da planilha cujo destino o usuário escolheu (não é sugestão)

  // Tag ligada na aba atual? Se a aba não tem essa tag, vale o "semTag".
  function tagLigada(id, semTag) {
    const def = ABAS[abaAtual].tags.find(t => t.id === id);
    if (!def) return semTag;
    const chk = document.querySelector(`#tagsAba input[data-tag="${id}"]`);
    return chk ? chk.checked : def.padrao;
  }
  // Transformação que as tags ligadas aplicam a uma coluna de destino (ex: cliCpfCgc -> 'cpfcnpj').
  function transformacaoDasTags(colunaDestino) {
    if (!colunaDestino) return null;
    const tag = ABAS[abaAtual].tags.find(t => t.colunas && t.transformar && t.colunas.test(colunaDestino) && tagLigada(t.id, false));
    return tag ? tag.transformar : null;
  }

  function limpar(el) { while (el.firstChild) el.removeChild(el.firstChild); }
  const valorTag = (nome) => (document.querySelector(`input[name="${nome}"]:checked`) || {}).value;

  function carregando(msg) {
    loadingMessage.textContent = msg;
    loadingOverlay.style.display = 'flex';
  }
  function pronto() { loadingOverlay.style.display = 'none'; }

  async function lerResposta(response) {
    try { return await response.json(); } catch { return { erro: 'Resposta inválida do servidor.' }; }
  }

  // Versão do app no título.
  fetch('/api/info').then(r => r.json()).then(info => {
    $('tituloJanela').textContent = `📊 Migrador de Planilhas para SQL v${info.versao}`;
  }).catch(() => {});

  // Botões da barra estilo Windows 98 (só existem dentro do Electron).
  if (window.electronAPI) {
    $('btnJanelaMinimizar').addEventListener('click', () => window.electronAPI.minimizar());
    $('btnJanelaMaximizar').addEventListener('click', () => window.electronAPI.maximizar());
    $('btnJanelaFechar').addEventListener('click', () => window.electronAPI.fechar());
  }

  const modoAtual = () => document.querySelector('input[name="modoMigracao"]:checked').value;
  const colunasMarcadas = () => Array.from(document.querySelectorAll('.chk-coluna:checked')).map(c => c.value);

  // ------- Opções que dependem do modo -------
  function atualizarOpcoesDoModo() {
    const modo = modoAtual();
    grupoChavePrimaria.style.display = modo === 'criar' ? 'block' : 'none';
    if (modo === 'substituir') {
      desfazerTudo.checked = true;
      desfazerTudo.disabled = true;
      aoErroDica.textContent = 'No modo Substituir é sempre tudo ou nada. Ele apaga TODOS os registros da tabela: se houver vendas ou outros registros ligados, nada é apagado. Para atualizar, use "Apenas Inserir".';
    } else {
      desfazerTudo.disabled = false;
      if (desfazerTudo.checked) aoErroDica.textContent = 'Erro marcado: se uma linha falhar, nada é gravado.';
      else if ($('bancoDados').value === 'mysql') aoErroDica.textContent = 'Erro desmarcado: a linha com erro é pulada (no MySQL, rode com "mysql --force" ou ligue "Continue on SQL script error" no Workbench).';
      else aoErroDica.textContent = 'Erro desmarcado: a linha com erro é pulada e as outras seguem.';
    }
  }
  document.querySelectorAll('input[name="modoMigracao"]').forEach(r => r.addEventListener('change', atualizarOpcoesDoModo));
  desfazerTudo.addEventListener('change', atualizarOpcoesDoModo);
  $('bancoDados').addEventListener('change', atualizarOpcoesDoModo);
  atualizarOpcoesDoModo();

  // ------- Coluna chave e mapeamento -------
  function atualizarOpcoesColunaChave() {
    const valorAtual = colunaChaveSelect.value;
    const marcadas = colunasMarcadas();
    limpar(colunaChaveSelect);
    marcadas.forEach(coluna => colunaChaveSelect.appendChild(new Option(coluna, coluna)));
    if (marcadas.includes(valorAtual)) colunaChaveSelect.value = valorAtual;
    else if (marcadas.length) colunaChaveSelect.value = marcadas[0];
  }

  function colunasDestinoColadas() {
    const texto = estruturaColada.value || '';
    return texto.trim().split(';')
      .filter(par => !/^[@#&!]/.test(par.trim())) // vínculos, chaves, tabelas filhas e IDENTITY: não são colunas
      .map(par => { const i = par.indexOf(':'); return (i === -1 ? par : par.slice(0, i)).trim(); })
      .filter(Boolean);
  }

  // Tabelas de vínculo do resultado colado: "@schema.tabela:vinculo:fixo=valor,...:col/tipo|col/tipo".
  const lerColunasTipos = (texto) => {
    const tipos = {};
    (texto || '').split('|').forEach(par => { const i = par.indexOf('/'); if (i > 0) tipos[par.slice(0, i).trim()] = par.slice(i + 1).trim(); });
    return tipos;
  };
  function vinculosColados() {
    return (estruturaColada.value || '').split(';').map(t => t.trim()).filter(t => t.startsWith('@')).map(item => {
      const [tabela = '', vinculo = '', fixos = '', colunas = ''] = item.slice(1).split(':');
      const tipos = lerColunasTipos(colunas);
      return { tabela: tabela.trim(), vinculo: vinculo.trim(), fixos: fixos.split(',').filter(Boolean), colunas: Object.keys(tipos), tipos };
    }).filter(v => v.tabela && v.vinculo);
  }

  // Tabelas filhas pequenas (ex: codBarras): "&schema.tabela:colunaVinculo:col/tipo|col/tipo".
  // As de vínculo (ex: cliente_empresa) ficam de fora: já aparecem como vínculo.
  function filhasColadas() {
    const vinculos = vinculosColados().map(v => v.tabela.toLowerCase());
    return (estruturaColada.value || '').split(';').map(t => t.trim()).filter(t => t.startsWith('&')).map(item => {
      const [tabela = '', vinculo = '', colunas = ''] = item.slice(1).split(':');
      const tipos = lerColunasTipos(colunas);
      return { tabela: tabela.trim(), vinculo: vinculo.trim(), colunas: Object.keys(tipos), tipos };
    }).filter(f => f.tabela && f.vinculo && !vinculos.includes(f.tabela.toLowerCase()));
  }

  // Chaves estrangeiras com coluna de código: "#coluna:schema.tabela:colunaId:colunaCodigo:digitos".
  // Ex: proCestId -> proCEST (cesId, pelo código cesCodigo, 7 dígitos).
  function chavesColadas() {
    const mapa = {};
    (estruturaColada.value || '').split(';').map(t => t.trim()).filter(t => t.startsWith('#')).forEach(item => {
      const [coluna, tabela, campoId, campoCodigo, digitos] = item.slice(1).split(':');
      if (coluna && tabela && campoId && campoCodigo) {
        mapa[coluna.trim().toLowerCase()] = { tabela: tabela.trim(), campoId: campoId.trim(), campoCodigo: campoCodigo.trim(), digitos: (digitos || '').trim() };
      }
    });
    return mapa;
  }
  const nomeCurto = (tabela) => tabela.split('.').pop();

  // Nome parecido: ignora maiúsculas, acentos, símbolos e o prefixo comum da tabela
  // (Fone -> cliFone, cliRgInscr -> cliRgInsc, cliFatCidadeCodIBGE -> cliFatCidCodIBGE).
  const normalizar = (t) => String(t).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  function semelhanca(a, b) {
    a = normalizar(a); b = normalizar(b);
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return 0;
    const pares = (t) => Array.from({ length: t.length - 1 }, (_, i) => t.slice(i, i + 2));
    const A = pares(a);
    const B = pares(b);
    const total = A.length + B.length;
    let iguais = 0;
    for (const x of A) { const k = B.indexOf(x); if (k >= 0) { iguais++; B.splice(k, 1); } }
    return (2 * iguais) / total;
  }
  function prefixoComum(nomes) {
    const contagem = {};
    for (const n of nomes) { const m = /^([a-z]{2,4})[A-Z_]/.exec(n); if (m) contagem[m[1]] = (contagem[m[1]] || 0) + 1; }
    const [melhor, qtd] = Object.entries(contagem).sort((x, y) => y[1] - x[1])[0] || [];
    return qtd && qtd >= nomes.length * 0.4 ? melhor : '';
  }
  // Coluna desativada pelo sistema (ex: zzz_proVenda, preco_old): só é sugerida se o nome for idêntico.
  const desativada = (nome) => /^(zzz|old_|xxx)/i.test(nome) || /_old$/i.test(nome);

  // candidatos: [{ valor, nomes: [...], bonus }] na ordem de preferência.
  function sugerirDestino(origem, candidatos, prefixo) {
    const alvo = normalizar(origem);
    const tira = (n) => { const x = normalizar(n); return prefixo && x.startsWith(prefixo) ? x.slice(prefixo.length) : x; };
    const semPrefixo = tira(origem);
    const ativos = candidatos.filter(c => !desativada(c.nomes[0]) && !c.soExato);
    const daPrincipal = (c) => !String(c.valor).startsWith('#extra:');
    // 1. Nome igual (na tabela principal, ou em outra tabela se a principal não tem nem sem o prefixo:
    //    DESCRIÇÃO -> proDescricao, e não automaxProdutoCodigos.descricao)
    const igualPrincipal = candidatos.find(c => daPrincipal(c) && c.nomes.some(n => normalizar(n) === alvo));
    if (igualPrincipal) return { destino: igualPrincipal.valor, parecido: false };
    const semPrefPrincipal = ativos.find(c => daPrincipal(c) && c.nomes.some(n => tira(n) === semPrefixo));
    const igual = candidatos.find(c => c.nomes.some(n => normalizar(n) === alvo));
    if (igual && !semPrefPrincipal) return { destino: igual.valor, parecido: false };
    if (semPrefPrincipal) return { destino: semPrefPrincipal.valor, parecido: true };
    // 2. Igual sem o prefixo da tabela (Fone -> cliFone, CEST -> proCestId)
    const semPref = ativos.find(c => c.nomes.some(n => tira(n) === semPrefixo));
    if (semPref) return { destino: semPref.valor, parecido: true };
    // Várias colunas começam igual (Estoque -> proEstoqueAtual e proEstoqueMin): não chuta, pede para escolher.
    if (semPrefixo.length >= 4) {
      const comecam = ativos.filter(c => c.nomes.some(n => tira(n).startsWith(semPrefixo)));
      if (comecam.length >= 2) return { destino: '', ambiguo: true };
    }
    // 3. Nome parecido
    let melhor = null;
    for (const c of ativos) {
      for (const n of c.nomes) {
        const nota = Math.max(semelhanca(origem, n), semelhanca(semPrefixo, tira(n))) + (c.bonus || 0);
        if (nota >= 0.72 && (!melhor || nota > melhor.nota)) melhor = { nota, destino: c.valor };
      }
    }
    return melhor ? { destino: melhor.destino, parecido: true } : null;
  }

  // Configuração das opções "buscar ID" e "gravar em outra tabela", guardada por coluna.
  const configMapeamento = {};
  const sugeridosParecidos = new Set(); // colunas pré-selecionadas por nome parecido (o usuário deve conferir)
  const ambiguos = new Set(); // colunas com várias opções parecidas: o usuário escolhe

  function campoConfig(origem, chave, placeholder, titulo) {
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = placeholder;
    input.title = titulo;
    input.value = (configMapeamento[origem] || {})[chave] || '';
    input.addEventListener('input', () => {
      configMapeamento[origem] = configMapeamento[origem] || {};
      configMapeamento[origem][chave] = input.value.trim();
    });
    return input;
  }

  // ------- Campo com busca (combo): clica e vê tudo, digita e filtra pelo que contém -------
  function criarCombo(opcoes, valorInicial, aoMudar) {
    const caixa = document.createElement('div');
    caixa.className = 'combo';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'select-mapeamento combo-input';
    input.autocomplete = 'off';
    input.spellcheck = false;
    const lista = document.createElement('div');
    lista.className = 'combo-lista';
    lista.style.display = 'none';
    caixa.append(input, lista);

    const textoDe = (valor) => (opcoes.find(o => o.valor === valor) || {}).texto ?? valor;
    let marcado = -1;
    let visiveis = [];

    function definir(valor) {
      input.dataset.valor = valor;
      input.value = valor === '' ? '' : textoDe(valor);
      const conhecido = valor === '' || opcoes.some(o => o.valor === valor);
      input.classList.toggle('combo-desconhecido', !conhecido);
      input.title = conhecido ? '' : 'Esta coluna não existe na estrutura colada: ela vai ficar fora do script.';
    }
    function desenhar(filtro) {
      limpar(lista);
      const f = normalizar(filtro || '');
      visiveis = opcoes.filter(o => !f || normalizar(o.texto).includes(f));
      if (f) { // digitando: colunas desativadas (zzz_...) vão para o fim da lista
        const fim = visiveis.filter(o => desativada(o.texto));
        visiveis = visiveis.filter(o => !desativada(o.texto)).concat(fim);
      }
      if (marcado === -2) marcado = Math.max(0, visiveis.findIndex(o => !o.especial)); // digitando: 1ª coluna que bate
      visiveis.slice(0, 300).forEach((o, i) => {
        const item = document.createElement('div');
        item.className = 'combo-item' + (o.especial ? ' combo-especial' : '') + (i === marcado ? ' combo-marcado' : '');
        item.textContent = o.texto;
        item.addEventListener('mousedown', (e) => { e.preventDefault(); escolher(o); });
        lista.appendChild(item);
      });
      if (!visiveis.length) {
        const vazio = document.createElement('div');
        vazio.className = 'combo-item combo-especial';
        vazio.textContent = 'Nenhuma coluna com esse nome';
        lista.appendChild(vazio);
      }
      lista.style.display = 'block';
    }
    function escolher(o) {
      definir(o.valor);
      lista.style.display = 'none';
      input.blur();
      aoMudar(o.valor);
    }
    input.addEventListener('focus', () => { marcado = -1; input.select(); desenhar(''); });
    input.addEventListener('input', () => { marcado = -2; desenhar(input.value); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        marcado = Math.max(0, Math.min(visiveis.length - 1, marcado + (e.key === 'ArrowDown' ? 1 : -1)));
        desenhar(input.value === textoDe(input.dataset.valor) ? '' : input.value);
        const el = lista.children[marcado];
        if (el) el.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (visiveis[marcado >= 0 ? marcado : 0]) escolher(visiveis[marcado >= 0 ? marcado : 0]);
      } else if (e.key === 'Escape') {
        definir(input.dataset.valor || '');
        lista.style.display = 'none';
        input.blur();
      }
    });
    input.addEventListener('blur', () => {
      lista.style.display = 'none';
      // Digitou e saiu sem escolher: aceita se bater com alguma opção; senão volta ao que era.
      const texto = input.value.trim();
      if (texto === textoDe(input.dataset.valor)) return;
      const achou = opcoes.find(o => normalizar(o.texto) === normalizar(texto));
      if (achou) { definir(achou.valor); aoMudar(achou.valor); }
      else if (!texto) { definir(''); aoMudar(''); }
      else definir(input.dataset.valor || '');
    });
    definir(valorInicial);
    return { caixa, input };
  }

  function desenharConfig(linha, select, origem, destinos) {
    const antigo = linha.querySelector('.mapeamento-extra');
    if (antigo) antigo.remove();
    const valor = select.dataset.valor;
    // Tabela filha (ex: codBarras): a planilha substitui os valores que o registro já tem?
    if (valor && valor.startsWith('#extra:')) {
      const tabela = valor.split(':')[1];
      if (filhasColadas().some(f => f.tabela.toLowerCase() === tabela.toLowerCase())) {
        configMapeamento[origem] = configMapeamento[origem] || {};
        const rotulo = document.createElement('label');
        rotulo.className = 'mapeamento-extra mapeamento-nota win98-chk-item';
        rotulo.style.cssText = 'font-weight: normal; padding: 0; gap: 4px;';
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = configMapeamento[origem].substituir !== undefined ? configMapeamento[origem].substituir !== false : tagLigada('barras', true);
        chk.addEventListener('change', () => { configMapeamento[origem].substituir = chk.checked; });
        const texto = document.createElement('span');
        texto.textContent = `A planilha substitui os que o registro já tem em ${nomeCurto(tabela)} (só quando a célula tiver valor). Desmarcado: só acrescenta.`;
        rotulo.append(chk, texto);
        linha.appendChild(rotulo);
      }
      return;
    }
    const fk = valor && !valor.startsWith('#') ? chavesColadas()[valor.toLowerCase()] : null;
    if (fk) {
      const nota = document.createElement('div');
      nota.className = 'mapeamento-extra mapeamento-nota';
      nota.textContent = `🔎 ${valor} guarda o ID de ${nomeCurto(fk.tabela)}: o valor da planilha é procurado em ${fk.campoCodigo}`
        + (fk.digitos ? ` (${fk.digitos} dígitos)` : '') + '. Se não achar, o banco avisa a linha e o cadastro que já existe fica como estava.';
      linha.appendChild(nota);
      return;
    }
    if (valor !== '#busca' && valor !== '#extra') return;
    const caixa = document.createElement('div');
    caixa.className = 'mapeamento-extra';
    if (valor === '#busca') {
      const coluna = campoConfig(origem, 'coluna', 'coluna desta tabela', 'Coluna da tabela de destino que recebe o ID (ex: proCestId)');
      coluna.setAttribute('list', 'listaDestinos');
      caixa.append(coluna,
        campoConfig(origem, 'tabela', 'buscar na tabela', 'Tabela onde procurar (ex: proCEST)'),
        campoConfig(origem, 'campoCodigo', 'pela coluna', 'Coluna com o código igual ao da planilha (ex: cesCodigo)'),
        campoConfig(origem, 'campoId', 'e pegar o ID', 'Coluna do ID a gravar (ex: cesId)'),
        campoConfig(origem, 'digitos', 'dígitos (opcional)', 'Só números, completando com zeros à esquerda até este tamanho (ex: 7 no CEST, 8 no NCM)'));
    } else {
      caixa.append(
        campoConfig(origem, 'tabela', 'outra tabela', 'Tabela onde gravar (ex: codBarras)'),
        campoConfig(origem, 'coluna', 'coluna', 'Coluna onde gravar o valor (ex: cdbCodigo). Vários valores na célula separados por ; viram vários registros.'),
        campoConfig(origem, 'vinculo', 'coluna do vínculo', 'Coluna da outra tabela que guarda a chave deste registro (ex: cdbIdProd)'));
    }
    linha.appendChild(caixa);
  }

  function atualizarMapeamentoColunas() {
    const marcadas = colunasMarcadas();
    const destinos = colunasDestinoColadas();
    // Guarda o que o usuário já escolheu, para não perder ao redesenhar.
    // Só as escolhas feitas pelo usuário (agora ou da última vez nesta aba) ficam;
    // o resto é sugerido de novo, de acordo com a estrutura colada.
    const escolhidos = { ...escolhasSalvas };
    document.querySelectorAll('.select-mapeamento').forEach(s => {
      if (escolhasManuais.has(s.dataset.colunaOrigem)) escolhidos[s.dataset.colunaOrigem] = s.dataset.valor;
    });
    limpar(mapeamentoContainer);
    if (!marcadas.length || !destinos.length) {
      mapeamentoBox.style.display = 'none';
      return;
    }
    let lista = $('listaDestinos');
    if (!lista) { lista = document.createElement('datalist'); lista.id = 'listaDestinos'; document.body.appendChild(lista); }
    limpar(lista);
    destinos.forEach(d => lista.appendChild(new Option(d, d)));
    const prefixo = prefixoComum(destinos);
    const chaves = chavesColadas();
    const vinculos = vinculosColados();
    // Opções das tabelas de vínculo (ex: produto_empresa -> proVenda), menos o vínculo e os valores fixos.
    const opcoesVinculo = [];
    vinculos.forEach(v => {
      const fixos = v.fixos.map(f => f.split('=')[0].trim().toLowerCase());
      v.colunas.filter(c => c.toLowerCase() !== v.vinculo.toLowerCase() && !fixos.includes(c.toLowerCase()))
        .forEach(c => opcoesVinculo.push({ texto: `${nomeCurto(v.tabela)} → ${c}`, valor: `#extra:${v.tabela}:${c}`, coluna: c }));
    });
    // Opções das tabelas filhas (ex: codBarras -> cdbCodigo). A coluna principal delas (1ª de texto)
    // também responde pelo nome da tabela: "cod_barras" na planilha acha codBarras -> cdbCodigo.
    const opcoesFilha = [];
    filhasColadas().forEach(f => {
      const principal = f.colunas.find(c => /char|text/i.test(f.tipos[c] || ''));
      f.colunas.forEach(c => opcoesFilha.push({
        texto: `${nomeCurto(f.tabela)} → ${c}  (vários por registro)`, valor: `#extra:${f.tabela}:${c}`,
        nomes: c === principal ? [c, nomeCurto(f.tabela)] : [c]
      }));
    });
    const textoColuna = (d) => {
      const fk = chaves[d.toLowerCase()];
      return fk ? `${d}  (🔎 busca pelo código em ${nomeCurto(fk.tabela)})` : d;
    };
    const candidatos = [
      ...destinos.map(d => {
        const fk = chaves[d.toLowerCase()];
        return { valor: d, nomes: [d, ...(fk ? [d.replace(/_?id$/i, ''), fk.campoCodigo, nomeCurto(fk.tabela)] : [])] };
      }),
      ...opcoesVinculo.map(o => ({ valor: o.valor, nomes: [o.coluna], bonus: 0.04 })),
      ...opcoesFilha.map(o => ({ valor: o.valor, nomes: o.nomes, soExato: true }))
    ];
    marcadas.forEach(origem => {
      const linha = document.createElement('div');
      linha.style.cssText = 'display:grid; grid-template-columns:1fr auto 1fr; align-items:center; gap:8px; margin-bottom:6px; font-size:11px;';
      const nome = document.createElement('span');
      nome.textContent = origem;
      nome.style.fontWeight = 'bold';
      const seta = document.createElement('span');
      seta.textContent = '→';
      const opcoes = [
        { texto: `(mesmo nome: ${origem})`, valor: '', especial: true },
        ...destinos.map(d => ({ texto: textoColuna(d), valor: d })),
        ...opcoesVinculo.map(o => ({ texto: o.texto, valor: o.valor })),
        ...opcoesFilha.map(o => ({ texto: o.texto, valor: o.valor })),
        { texto: '🔎 Buscar o ID em outra tabela…', valor: '#busca', especial: true },
        { texto: '➕ Gravar em outra tabela…', valor: '#extra', especial: true },
        { texto: '🚫 Não levar esta coluna', valor: '#ignorar', especial: true }
      ];
      let inicial = '';
      if (escolhidos[origem] !== undefined && opcoes.some(o => o.valor === escolhidos[origem])) {
        inicial = escolhidos[origem];
      } else {
        sugeridosParecidos.delete(origem);
        const s = sugerirDestino(origem, candidatos, prefixo);
        ambiguos.delete(origem);
        if (s && s.ambiguo) ambiguos.add(origem);
        else if (s) {
          inicial = s.destino;
          if (s.parecido) sugeridosParecidos.add(origem);
        }
      }
      let select;
      const combo = criarCombo(opcoes, inicial, (valor) => {
        escolhasManuais.add(origem);
        escolhasSalvas[origem] = valor;
        salvarAbaDepois();
        sugeridosParecidos.delete(origem);
        ambiguos.delete(origem);
        const aviso = nome.querySelector('.mapeamento-sugerido');
        if (aviso) aviso.remove();
        desenharConfig(linha, select, origem, destinos);
      });
      select = combo.input;
      select.dataset.colunaOrigem = origem;
      select.placeholder = `(mesmo nome: ${origem}) — digite para buscar`;
      if (sugeridosParecidos.has(origem) || ambiguos.has(origem)) {
        const aviso = document.createElement('span');
        aviso.className = 'mapeamento-sugerido';
        aviso.textContent = ambiguos.has(origem) ? ' (várias colunas parecidas: escolha)' : ' (nome parecido: confira)';
        nome.appendChild(aviso);
      }
      linha.append(nome, seta, combo.caixa);
      mapeamentoContainer.appendChild(linha);
      desenharConfig(linha, select, origem, destinos);
    });
    mapeamentoBox.style.display = 'block';
  }

  // ------- Tabelas de vínculo (um registro em outra tabela para cada linha) -------
  function adicionarVinculo(dados = {}) {
    const linha = document.createElement('div');
    linha.className = 'vinculo-linha';
    const campo = (classe, placeholder, titulo, valor) => {
      const i = document.createElement('input');
      i.type = 'text'; i.className = classe; i.placeholder = placeholder; i.title = titulo; i.value = valor || '';
      return i;
    };
    const remover = document.createElement('button');
    remover.type = 'button';
    remover.textContent = '✕';
    remover.title = 'Remover';
    remover.addEventListener('click', () => linha.remove());
    linha.append(
      campo('vinculo-tabela', 'tabela (ex: cliente_empresa)', 'Tabela onde gravar um registro para cada linha', dados.tabela),
      campo('vinculo-coluna', 'coluna do vínculo (ex: cliId)', 'Coluna dessa tabela que recebe a chave do registro principal', dados.vinculo),
      campo('vinculo-fixos', 'valores fixos (ex: empId=1)', 'Valores iguais em toda linha, separados por ; (ex: empId=1; ativo=1)', dados.fixos),
      remover);
    if (dados.auto) {
      linha.dataset.auto = '1';
      linha.title = 'Encontrada pelo script de consulta: toda linha da tabela de destino tem um registro nela. Confira os valores fixos.';
    }
    $('vinculosContainer').appendChild(linha);
  }
  $('btnAddVinculo').addEventListener('click', () => adicionarVinculo());

  // O script de consulta (SQL Server e PostgreSQL) devolve no fim as tabelas de vínculo que encontrou:
  // ";@dbo.cliente_empresa:cliId:empId=1". Elas entram sozinhas na lista, se ainda não estiverem lá.
  function aplicarVinculosDetectados() {
    const achadas = [];
    // As que vieram de um resultado anterior (outra tabela) saem: cliente_empresa não serve para produto.
    const atuais = (estruturaColada.value || '').split(';').map(t => t.trim()).filter(t => t.startsWith('@'))
      .map(t => t.slice(1).split(':')[0].trim().toLowerCase());
    document.querySelectorAll('.vinculo-linha[data-auto="1"]').forEach(l => {
      if (!atuais.includes(l.querySelector('.vinculo-tabela').value.trim().toLowerCase())) l.remove();
    });
    (estruturaColada.value || '').split(';').map(t => t.trim()).filter(t => t.startsWith('@')).forEach(item => {
      const [tabela, vinculo, ...resto] = item.slice(1).split(':');
      if (!tabela || !vinculo) return;
      achadas.push(tabela.trim());
      const jaTem = [...document.querySelectorAll('.vinculo-tabela')].some(i => i.value.trim().toLowerCase() === tabela.trim().toLowerCase());
      if (jaTem) return;
      adicionarVinculo({ tabela: tabela.trim(), vinculo: vinculo.trim(), fixos: (resto[0] || '').split(',').filter(Boolean).join('; '), auto: true });
    });
    $('vinculosDetectados').textContent = achadas.length
      ? `✔ O script de consulta encontrou: ${achadas.join(', ')}. Confira os valores fixos.`
      : '';
  }

  function lerFixos(texto) {
    const fixos = {};
    String(texto || '').split(';').forEach(par => {
      const i = par.indexOf('=');
      if (i > 0) fixos[par.slice(0, i).trim()] = par.slice(i + 1).trim();
    });
    return fixos;
  }

  // Monta o mapeamento que vai para o servidor.
  function montarMapeamento() {
    const mapeamento = {};
    const extras = {};
    const chaves = chavesColadas();
    const vinculos = vinculosColados();
    const filhas = filhasColadas();
    document.querySelectorAll('.vinculo-linha').forEach(l => {
      const tabela = l.querySelector('.vinculo-tabela').value.trim();
      const vinculo = l.querySelector('.vinculo-coluna').value.trim();
      if (tabela || vinculo) extras[tabela] = { vinculo, fixos: lerFixos(l.querySelector('.vinculo-fixos').value), sempre: true };
    });
    document.querySelectorAll('.select-mapeamento').forEach(el => {
      const s = { value: el.dataset.valor || '' };
      const origem = el.dataset.colunaOrigem;
      const c = configMapeamento[origem] || {};
      const fk = s.value && !s.value.startsWith('#') ? chaves[s.value.toLowerCase()] : null;
      if (s.value.startsWith('#extra:')) {
        const [, tabela, coluna] = s.value.split(':');
        mapeamento[origem] = { tipo: 'extra', tabela, coluna };
        const v = vinculos.find(x => x.tabela.toLowerCase() === tabela.toLowerCase());
        const f = filhas.find(x => x.tabela.toLowerCase() === tabela.toLowerCase());
        const chave = Object.keys(extras).find(t => t.toLowerCase() === tabela.toLowerCase());
        if (chave) extras[chave].tipos = extras[chave].tipos || (v || f || {}).tipos;
        else if (v) extras[tabela] = { vinculo: v.vinculo, fixos: lerFixos(v.fixos.join(';')), tipos: v.tipos };
        else if (f) {
          const marcado = (configMapeamento[origem] || {}).substituir;
          extras[tabela] = { vinculo: f.vinculo, tipos: f.tipos, substituir: marcado !== undefined ? marcado !== false : tagLigada('barras', true) };
        }
      } else if (fk) {
        mapeamento[origem] = { tipo: 'busca', coluna: s.value, tabela: fk.tabela, campoCodigo: fk.campoCodigo, campoId: fk.campoId,
          digitos: fk.digitos || undefined, ordem: [[fk.campoId, 'asc']], rotulo: origem };
      } else if (s.value === '#ignorar') mapeamento[origem] = false;
      else if (s.value === '#busca') {
        mapeamento[origem] = { tipo: 'busca', coluna: c.coluna, tabela: c.tabela, campoCodigo: c.campoCodigo, campoId: c.campoId, digitos: c.digitos || undefined, rotulo: origem };
      } else if (s.value === '#extra') {
        mapeamento[origem] = { tipo: 'extra', tabela: c.tabela, coluna: c.coluna };
        const jaTem = Object.keys(extras).some(t => t.toLowerCase() === String(c.tabela || '').toLowerCase());
        if (c.tabela && c.vinculo && !jaTem) extras[c.tabela] = { vinculo: c.vinculo };
      } else if (s.value) mapeamento[origem] = s.value;
    });
    // Regras (tags) da aba.
    const nomesMarcados = colunasMarcadas();
    nomesMarcados.forEach(origem => {
      const m = mapeamento[origem];
      if (m === false) return;
      if (m && m.tipo === 'busca') {
        if (!tagLigada('zeros', true)) delete m.digitos; // "completar zeros" desligado
        return;
      }
      const destino = m === undefined ? origem : (typeof m === 'string' ? m : m.coluna);
      const transformar = transformacaoDasTags(destino);
      if (!transformar) return;
      if (m && typeof m === 'object') m.transformar = m.transformar || transformar;
      else mapeamento[origem] = { tipo: 'coluna', coluna: destino, transformar };
    });
    return { mapeamento, extras };
  }

  // ------- Leitura das colunas -------
  async function lerColunas(aba) {
    const file = fileInput.files[0];
    if (!file) { grupoColunas.style.display = 'none'; grupoAba.style.display = 'none'; return; }

    carregando('Lendo colunas da planilha...');
    const fd = new FormData();
    fd.append('planilha', file);
    if (aba) fd.append('aba', aba);

    try {
      const response = await fetch('/api/ler-colunas', { method: 'POST', body: fd });
      const data = await lerResposta(response);

      if (data.abas) {
        limpar(abaSelect);
        data.abas.forEach(nome => abaSelect.appendChild(new Option(nome, nome)));
        abaSelect.value = data.aba;
        grupoAba.style.display = data.abas.length > 1 ? 'block' : 'none';
      }

      if (response.ok && data.colunas) {
        limpar(containerColunas);
        data.colunas.forEach(coluna => {
          const item = document.createElement('label');
          item.className = 'win98-chk-item';
          const chk = document.createElement('input');
          chk.type = 'checkbox';
          chk.className = 'chk-coluna';
          chk.value = coluna;
          chk.checked = !(estadoAbas[abaAtual] && (estadoAbas[abaAtual].desmarcadas || []).includes(coluna));
          const span = document.createElement('span');
          span.textContent = coluna;
          item.append(chk, span);
          containerColunas.appendChild(item);
        });
        grupoColunas.style.display = 'block';
        atualizarOpcoesColunaChave();
        const chaveLembrada = estadoAbas[abaAtual] && estadoAbas[abaAtual].chave;
        if (chaveLembrada && colunasMarcadas().includes(chaveLembrada)) colunaChaveSelect.value = chaveLembrada;
        atualizarMapeamentoColunas();
        salvarAbaDepois();
      } else {
        grupoColunas.style.display = 'none';
        alert(data.erro || 'Erro ao carregar as colunas.');
      }
    } catch {
      grupoColunas.style.display = 'none';
      alert('Não foi possível falar com o servidor do app para ler as colunas.');
    } finally {
      pronto();
    }
  }

  fileInput.addEventListener('change', () => lerColunas());
  abaSelect.addEventListener('change', () => lerColunas(abaSelect.value));

  $('btnMarcarTodas').addEventListener('click', () => {
    document.querySelectorAll('.chk-coluna').forEach(c => { c.checked = true; });
    atualizarOpcoesColunaChave();
    atualizarMapeamentoColunas();
  });
  $('btnDesmarcarTodas').addEventListener('click', () => {
    document.querySelectorAll('.chk-coluna').forEach(c => { c.checked = false; });
    atualizarOpcoesColunaChave();
    atualizarMapeamentoColunas();
  });
  containerColunas.addEventListener('change', (e) => {
    if (e.target.classList.contains('chk-coluna')) {
      atualizarOpcoesColunaChave();
      atualizarMapeamentoColunas();
    }
  });
  estruturaColada.addEventListener('input', atualizarMapeamentoColunas);
  estruturaColada.addEventListener('input', aplicarVinculosDetectados);
  // Trocou a tabela de destino: a estrutura e os vínculos colados eram da tabela anterior.
  $('nomeTabela').addEventListener('change', () => {
    document.querySelectorAll('.vinculo-linha[data-auto="1"]').forEach(l => l.remove());
    $('vinculosDetectados').textContent = (estruturaColada.value || '').trim()
      ? '⚠️ A tabela mudou: gere o script de consulta de novo e cole o novo resultado.'
      : '';
  });

  // ------- Resultado -------
  // No app instalado a cópia vai pelo processo principal do Electron (a página não tem
  // permissão de área de transferência). No navegador usa a API normal, com plano B.
  async function copiarTexto(texto) {
    if (window.electronAPI && window.electronAPI.copiarTexto) {
      try { if (await window.electronAPI.copiarTexto(texto)) return; } catch { /* tenta o próximo */ }
    }
    if (navigator.clipboard && window.isSecureContext) {
      try { await navigator.clipboard.writeText(texto); return; } catch { /* tenta o próximo */ }
    }
    const area = document.createElement('textarea');
    area.value = texto;
    area.style.cssText = 'position: fixed; top: 0; left: 0; opacity: 0;';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    if (!ok) throw new Error('não copiou');
  }

  function copiar(texto, botao, erroMsg) {
    copiarTexto(texto).then(() => {
      const original = botao.textContent;
      botao.textContent = '✅ Copiado!';
      setTimeout(() => { botao.textContent = original; }, 1500);
    }).catch(() => alert(erroMsg));
  }

  function renderizarBlocos(blocos) {
    limpar(blocosContainer);
    blocos.forEach(bloco => {
      const fieldset = document.createElement('div');
      fieldset.className = 'fieldset-win98';
      const titulo = document.createElement('span');
      titulo.className = 'fieldset-title';
      titulo.textContent = bloco.titulo;
      const textarea = document.createElement('textarea');
      textarea.readOnly = true;
      textarea.value = bloco.sql;
      textarea.style.height = '180px';
      const botoes = document.createElement('div');
      botoes.className = 'botoes-acao';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-copiar';
      btn.textContent = '📋 Copiar este bloco';
      btn.addEventListener('click', () => copiar(bloco.sql, btn, 'Erro ao copiar o bloco.'));
      botoes.appendChild(btn);
      fieldset.append(titulo, textarea, botoes);
      blocosContainer.appendChild(fieldset);
    });
  }

  function renderizarAvisos(data) {
    const gerais = data.avisosGerais || [];
    const linhas = data.avisos || [];
    const lista = $('avisosGeraisLista');
    const tbody = $('avisosTabela').querySelector('tbody');
    limpar(lista);
    limpar(tbody);

    gerais.forEach(a => {
      const li = document.createElement('li');
      li.textContent = a;
      lista.appendChild(li);
    });

    if (data.totalAvisos > 0) {
      $('avisosResumo').textContent = `${data.totalAvisos} valor(es) precisaram de ajuste (NULL ou texto cortado)`
        + (data.totalAvisos > linhas.length ? ` (mostrando os primeiros ${linhas.length})` : '') + ':';
      linhas.forEach(a => {
        const tr = document.createElement('tr');
        [a.linha, a.coluna, a.valor, a.motivo].forEach(v => {
          const td = document.createElement('td');
          td.textContent = String(v);
          td.style.cssText = 'padding: 2px 4px; border-top: 1px solid #c0c0c0;';
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      $('avisosLinhas').style.display = 'block';
    } else {
      $('avisosLinhas').style.display = 'none';
    }

    $('avisosBox').style.display = gerais.length || data.totalAvisos ? 'block' : 'none';
    $('avisoTransacao').style.display = data.aoErro === 'desfazer' && data.blocos.length > 1 ? 'block' : 'none';
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const colunas = colunasMarcadas();
    if (!fileInput.files[0]) { alert('Escolha uma planilha.'); return; }
    if (!colunas.length) { alert('Selecione ao menos uma coluna para gerar o script SQL.'); return; }
    // "Criar do zero" apaga a tabela. Se a estrutura foi colada, a tabela já existe no banco: confirma antes.
    if (modoAtual() === 'criar' && colunasDestinoColadas().length) {
      const tabela = $('nomeTabela').value || 'minha_tabela';
      const ok = confirm(`ATENÇÃO: a tabela "${tabela}" já existe no banco (você colou a estrutura dela).\n\n`
        + '"Criar do zero" APAGA essa tabela e todos os dados dela, e cria outra só com as colunas da planilha.\n\n'
        + 'Para atualizar os registros que já existem e inserir os novos, cancele e use "Apenas Inserir".\n\n'
        + 'Quer mesmo gerar o script que apaga a tabela?');
      if (!ok) return;
    }

    carregando('Gerando script SQL... Por favor, aguarde.');
    btnGerar.disabled = true;
    resultadoDiv.style.display = 'none';

    const { mapeamento, extras } = montarMapeamento();

    const fd = new FormData();
    fd.append('planilha', fileInput.files[0]);
    fd.append('aba', abaSelect.value || '');
    fd.append('nomeTabela', $('nomeTabela').value);
    fd.append('bancoDados', $('bancoDados').value);
    fd.append('modoMigracao', modoAtual());
    fd.append('colunasSelecionadas', JSON.stringify(colunas));
    fd.append('colunaChave', colunaChaveSelect.value);
    fd.append('estruturaReal', estruturaColada.value || '');
    fd.append('mapeamentoColunas', JSON.stringify(mapeamento));
    fd.append('extras', JSON.stringify(extras));
    fd.append('formatoNumero', valorTag('formatoNumero') || 'br');
    fd.append('aoErro', desfazerTudo.checked ? 'desfazer' : 'continuar');
    fd.append('criarChavePrimaria', String($('criarChavePrimaria').checked));

    try {
      const response = await fetch('/api/gerar-sql', { method: 'POST', body: fd });
      const data = await lerResposta(response);
      if (response.ok) {
        sqlCompletoAtual = data.sqlCompleto;
        renderizarBlocos(data.blocos);
        renderizarAvisos(data);
        const sufixo = data.blocos.length > 1 ? ` em ${data.blocos.length} blocos` : '';
        statusTexto.textContent = `✅ ${data.totalLinhas} registros processados${sufixo}.`;
        resultadoDiv.style.display = 'block';
      } else {
        alert(data.erro || 'Erro ao gerar o SQL.');
      }
    } catch {
      alert('Não foi possível falar com o servidor do app.');
    } finally {
      pronto();
      btnGerar.disabled = false;
    }
  });

  btnDownload.addEventListener('click', () => {
    const base = ($('nomeTabela').value || 'migracao').replace(/[^\w.-]+/g, '_');
    const blob = new Blob([sqlCompletoAtual], { type: 'text/plain;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `${base}_migracao.sql`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  });

  // ------- Atualização automática (só no app instalado) -------
  if (window.electronAPI && window.electronAPI.aoAtualizar) {
    const modal = $('modalAtualizacao');
    const msg = $('modalAtualizacaoMensagem');
    const notas = $('modalAtualizacaoNotas');
    const progresso = $('modalAtualizacaoProgresso');
    const barra = $('modalAtualizacaoBarra');
    const icone = $('modalAtualizacaoIcone');
    const btnSim = $('modalAtualizacaoSim');
    const btnNao = $('modalAtualizacaoNao');
    let acaoSim = null;
    let versaoAtual = '';

    fetch('/api/info').then(r => r.json()).then(i => { versaoAtual = i.versao; }).catch(() => {});
    $('areaAtualizacao').style.display = 'inline';

    function abrir({ icon, texto, textoNotas, porcentagem, sim, nao }) {
      icone.textContent = icon;
      msg.textContent = texto;
      notas.textContent = textoNotas || '';
      notas.style.display = textoNotas ? 'block' : 'none';
      progresso.style.display = porcentagem === undefined ? 'none' : 'block';
      if (porcentagem !== undefined) barra.style.width = `${porcentagem}%`;
      btnSim.style.display = sim ? 'inline-block' : 'none';
      btnNao.style.display = nao ? 'inline-block' : 'none';
      if (sim) { btnSim.textContent = sim.texto; acaoSim = sim.acao; }
      if (nao) btnNao.textContent = nao;
      modal.style.display = 'flex';
      (sim ? btnSim : btnNao).focus();
    }
    const fechar = () => { modal.style.display = 'none'; };

    btnSim.addEventListener('click', () => { if (acaoSim) acaoSim(); });
    btnNao.addEventListener('click', fechar);
    modal.addEventListener('keydown', (e) => { if (e.key === 'Escape' && btnNao.style.display !== 'none') fechar(); });

    $('btnVerificarAtualizacao').addEventListener('click', () => {
      abrir({ icon: '🔎', texto: 'Procurando versão nova...', porcentagem: undefined, nao: 'Fechar' });
      window.electronAPI.verificarAtualizacao();
    });

    window.electronAPI.aoAtualizar((d) => {
      if (d.estado === 'disponivel') {
        abrir({
          icon: '💾',
          texto: `Saiu a versão ${d.versao} do Migrador${versaoAtual ? ` (você está na ${versaoAtual})` : ''}. Quer atualizar agora?`,
          textoNotas: d.notas,
          sim: { texto: 'Sim, atualizar', acao: () => window.electronAPI.baixarAtualizacao() },
          nao: 'Agora não'
        });
      } else if (d.estado === 'baixando') {
        abrir({ icon: '⏳', texto: `Baixando a atualização... ${d.porcentagem}%`, porcentagem: d.porcentagem });
      } else if (d.estado === 'pronto') {
        abrir({
          icon: '✅',
          texto: 'Atualização baixada. O Migrador vai fechar e abrir de novo já na versão nova. Se preferir depois, ela é instalada quando você fechar o app.',
          sim: { texto: 'Reiniciar agora', acao: () => window.electronAPI.instalarAtualizacao() },
          nao: 'Depois'
        });
      } else if (d.estado === 'atualizado') {
        abrir({ icon: '👍', texto: `Você já está na versão mais nova (${d.versao}).`, nao: 'OK' });
      } else if (d.estado === 'erro') {
        abrir({ icon: '⚠️', texto: d.mensagem, nao: 'OK' });
      }
    });
  }

  // ------- Script de consulta da estrutura -------
  $('btnGerarConsulta').addEventListener('click', async () => {
    try {
      const response = await fetch('/api/script-consulta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nomeTabela: ($('nomeTabela').value || 'nome_da_tabela').trim(),
          bancoDados: $('bancoDados').value
        })
      });
      const data = await lerResposta(response);
      if (!response.ok) { alert(data.erro || 'Erro ao gerar o script de consulta.'); return; }
      $('consultaOutput').value = data.sql;
      $('consultaResultado').style.display = 'block';
    } catch {
      alert('Não foi possível falar com o servidor do app.');
    }
  });

  $('btnCopiarConsulta').addEventListener('click', () => {
    copiar($('consultaOutput').value, $('btnCopiarConsulta'), 'Erro ao copiar o script de consulta.');
  });

  // ------------------------------------------------------------------
  // ABAS: salvar, restaurar e trocar
  // ------------------------------------------------------------------
  async function lerEstados() {
    try {
      if (window.electronAPI && window.electronAPI.lerConfig) return (await window.electronAPI.lerConfig()) || {};
      return JSON.parse(localStorage.getItem('migrador-abas') || '{}');
    } catch { return {}; }
  }
  function gravarEstados() {
    try {
      if (window.electronAPI && window.electronAPI.salvarConfig) window.electronAPI.salvarConfig(estadoAbas);
      else localStorage.setItem('migrador-abas', JSON.stringify(estadoAbas));
    } catch { /* sem onde salvar: segue sem lembrar */ }
  }

  // Fotografia da configuração da aba atual.
  function capturarEstado() {
    const anterior = estadoAbas[abaAtual] || {};
    const temPlanilha = document.querySelectorAll('.chk-coluna').length > 0;
    const escolhas = { ...escolhasSalvas };
    document.querySelectorAll('.select-mapeamento').forEach(el => {
      if (escolhasManuais.has(el.dataset.colunaOrigem)) escolhas[el.dataset.colunaOrigem] = el.dataset.valor || '';
    });
    const tags = {};
    document.querySelectorAll('#tagsAba input[data-tag]').forEach(c => { tags[c.dataset.tag] = c.checked; });
    return {
      nomeTabela: $('nomeTabela').value,
      banco: $('bancoDados').value,
      modo: modoAtual(),
      desfazer: desfazerTudo.checked,
      formato: valorTag('formatoNumero') || 'br',
      estrutura: estruturaColada.value,
      vinculos: [...document.querySelectorAll('.vinculo-linha')].map(l => ({
        tabela: l.querySelector('.vinculo-tabela').value,
        vinculo: l.querySelector('.vinculo-coluna').value,
        fixos: l.querySelector('.vinculo-fixos').value,
        auto: l.dataset.auto === '1'
      })),
      escolhas,
      config: JSON.parse(JSON.stringify(configMapeamento)),
      desmarcadas: temPlanilha ? [...document.querySelectorAll('.chk-coluna')].filter(c => !c.checked).map(c => c.value) : (anterior.desmarcadas || []),
      chave: (temPlanilha ? colunaChaveSelect.value : '') || anterior.chave || '',
      tags
    };
  }

  let esperaSalvar = null;
  function salvarAbaDepois() {
    clearTimeout(esperaSalvar);
    esperaSalvar = setTimeout(() => {
      estadoAbas[abaAtual] = capturarEstado();
      estadoAbas._ultima = abaAtual;
      gravarEstados();
    }, 400);
  }

  function desenharTags() {
    const caixa = $('tagsAba');
    limpar(caixa);
    const defs = ABAS[abaAtual].tags;
    if (!defs.length) return;
    const rotulo = document.createElement('span');
    rotulo.className = 'rotulo-tags';
    rotulo.textContent = `Regras de ${ABAS[abaAtual].nome.replace(/^\S+\s/, '')}:`;
    caixa.appendChild(rotulo);
    const salvas = (estadoAbas[abaAtual] && estadoAbas[abaAtual].tags) || {};
    defs.forEach(t => {
      const item = document.createElement('label');
      item.className = 'win98-chk-item config-chk';
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.dataset.tag = t.id;
      chk.checked = salvas[t.id] !== undefined ? salvas[t.id] : t.padrao;
      chk.addEventListener('change', () => { atualizarMapeamentoColunas(); salvarAbaDepois(); });
      const span = document.createElement('span');
      span.textContent = t.texto;
      item.append(chk, span);
      caixa.appendChild(item);
    });
  }

  // Coloca na tela a configuração lembrada da aba (ou a padrão, na primeira vez).
  function aplicarEstado() {
    const e = estadoAbas[abaAtual] || {};
    $('nomeTabela').value = e.nomeTabela || ABAS[abaAtual].tabela;
    $('bancoDados').value = e.banco || 'sqlserver';
    const modo = document.querySelector(`input[name="modoMigracao"][value="${e.modo || 'inserir'}"]`);
    if (modo) modo.checked = true;
    desfazerTudo.checked = !!e.desfazer;
    const formato = document.querySelector(`input[name="formatoNumero"][value="${e.formato || 'br'}"]`);
    if (formato) formato.checked = true;
    estruturaColada.value = e.estrutura || '';

    // Planilha e resultado são de cada migração: começam vazios ao trocar de aba.
    fileInput.value = '';
    limpar(containerColunas);
    limpar(mapeamentoContainer);
    grupoColunas.style.display = 'none';
    grupoAba.style.display = 'none';
    mapeamentoBox.style.display = 'none';
    resultadoDiv.style.display = 'none';
    $('consultaResultado').style.display = 'none';

    limpar($('vinculosContainer'));
    $('vinculosDetectados').textContent = '';
    (e.vinculos || []).forEach(v => adicionarVinculo(v));
    Object.keys(configMapeamento).forEach(k => delete configMapeamento[k]);
    Object.assign(configMapeamento, e.config || {});
    escolhasSalvas = { ...(e.escolhas || {}) };
    escolhasManuais.clear();
    Object.keys(escolhasSalvas).forEach(k => escolhasManuais.add(k));
    sugeridosParecidos.clear();
    ambiguos.clear();

    document.querySelectorAll('.aba-tipo').forEach(b => {
      const ativa = b.dataset.aba === abaAtual;
      b.classList.toggle('ativa', ativa);
      b.setAttribute('aria-selected', String(ativa));
    });
    desenharTags();
    atualizarOpcoesDoModo();
  }

  function trocarAba(nova) {
    if (nova === abaAtual || !ABAS[nova]) return;
    clearTimeout(esperaSalvar);
    estadoAbas[abaAtual] = capturarEstado();
    abaAtual = nova;
    estadoAbas._ultima = nova;
    gravarEstados();
    aplicarEstado();
  }

  // Barra de abas
  Object.entries(ABAS).forEach(([id, def]) => {
    const botao = document.createElement('button');
    botao.type = 'button';
    botao.className = 'aba-tipo';
    botao.dataset.aba = id;
    botao.setAttribute('role', 'tab');
    botao.textContent = def.nome;
    botao.addEventListener('click', () => trocarAba(id));
    $('abasTipo').appendChild(botao);
  });

  // Qualquer mudança no formulário fica lembrada na aba.
  form.addEventListener('change', salvarAbaDepois);
  form.addEventListener('input', salvarAbaDepois);
  $('vinculosContainer').addEventListener('click', () => salvarAbaDepois());

  (async () => {
    estadoAbas = await lerEstados();
    abaAtual = ABAS[estadoAbas._ultima] ? estadoAbas._ultima : 'clientes';
    aplicarEstado();
  })();
})();
