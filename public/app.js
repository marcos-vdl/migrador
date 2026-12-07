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
  const aoErroSelect = $('aoErro');
  const aoErroDica = $('aoErroDica');
  const grupoChavePrimaria = $('grupoChavePrimaria');

  let sqlCompletoAtual = '';

  function limpar(el) { while (el.firstChild) el.removeChild(el.firstChild); }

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
      aoErroSelect.value = 'desfazer';
      aoErroSelect.disabled = true;
      aoErroDica.textContent = 'No modo Substituir é sempre tudo ou nada: se algo falhar, os dados antigos continuam lá.';
    } else {
      aoErroSelect.disabled = false;
      aoErroDica.textContent = $('bancoDados').value === 'mysql' && aoErroSelect.value === 'continuar'
        ? 'No MySQL, para pular linhas com erro, rode o script com "mysql --force" ou ligue "Continue on SQL script error" no Workbench.'
        : '';
    }
  }
  document.querySelectorAll('input[name="modoMigracao"]').forEach(r => r.addEventListener('change', atualizarOpcoesDoModo));
  aoErroSelect.addEventListener('change', atualizarOpcoesDoModo);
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
      .map(par => { const i = par.indexOf(':'); return (i === -1 ? par : par.slice(0, i)).trim(); })
      .filter(Boolean);
  }

  function atualizarMapeamentoColunas() {
    const marcadas = colunasMarcadas();
    const destinos = colunasDestinoColadas();
    limpar(mapeamentoContainer);
    if (!marcadas.length || !destinos.length) {
      mapeamentoBox.style.display = 'none';
      return;
    }
    marcadas.forEach(origem => {
      const linha = document.createElement('div');
      linha.style.cssText = 'display:grid; grid-template-columns:1fr auto 1fr; align-items:center; gap:8px; margin-bottom:6px; font-size:11px;';
      const nome = document.createElement('span');
      nome.textContent = origem;
      nome.style.fontWeight = 'bold';
      const seta = document.createElement('span');
      seta.textContent = '→';
      const select = document.createElement('select');
      select.className = 'select-mapeamento';
      select.dataset.colunaOrigem = origem;
      select.style.cssText = 'font-size:11px; padding:3px;';
      select.appendChild(new Option(`(mesmo nome: ${origem})`, ''));
      destinos.forEach(d => select.appendChild(new Option(d, d)));
      const igual = destinos.find(d => d.toLowerCase() === origem.toLowerCase());
      if (igual) select.value = igual;
      linha.append(nome, seta, select);
      mapeamentoContainer.appendChild(linha);
    });
    mapeamentoBox.style.display = 'block';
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
          chk.checked = true;
          const span = document.createElement('span');
          span.textContent = coluna;
          item.append(chk, span);
          containerColunas.appendChild(item);
        });
        grupoColunas.style.display = 'block';
        atualizarOpcoesColunaChave();
        atualizarMapeamentoColunas();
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

  // ------- Resultado -------
  function copiar(texto, botao, erroMsg) {
    navigator.clipboard.writeText(texto).then(() => {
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
      $('avisosResumo').textContent = `${data.totalAvisos} valor(es) não puderam ser convertidos e vão como NULL`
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

    carregando('Gerando script SQL... Por favor, aguarde.');
    btnGerar.disabled = true;
    resultadoDiv.style.display = 'none';

    const mapeamento = {};
    document.querySelectorAll('.select-mapeamento').forEach(s => { if (s.value) mapeamento[s.dataset.colunaOrigem] = s.value; });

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
    fd.append('formatoNumero', $('formatoNumero').value);
    fd.append('aoErro', aoErroSelect.value);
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
})();
