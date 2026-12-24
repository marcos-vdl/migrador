const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { ErroUsuario, resultado } = require('../util');
const { comparar } = require('../comparar');

const CODIGO = fs.readFileSync(path.join(__dirname, 'sqlite-tarefa.js'), 'utf8');

function tarefa(nome, dados) {
  return new Promise((resolve, reject) => {
    const w = new Worker(CODIGO, { eval: true, workerData: { tarefa: nome, dados } });
    w.once('message', (m) => (m.erro === undefined ? resolve(m.ok) : reject(new Error(m.erro))));
    w.once('error', (e) => reject(/node:sqlite/.test(e.message)
      ? new ErroUsuario('Esta versão do Node não abre SQLite. Use o app instalado ou o Node 22.13 ou mais novo.') : e));
  });
}

function interpretar({ linhas, tabelas, orfaos }) {
  const texto = linhas.filter(l => l.trim() && !/^\*\*\* in database/.test(l));
  if (texto.length === 1 && texto[0] === 'ok') {
    if (!tabelas) return resultado('avisos', 'O arquivo está íntegro, mas não tem nenhuma tabela.');
    if (orfaos.length) {
      return resultado('avisos', 'O banco não está corrompido, mas há registros que apontam para um cadastro que não existe.',
        orfaos.map(o => ({ objeto: o.tabela, detalhe: `${o.n} registro(s) sem o cadastro em ${o.pai}` })));
    }
    return resultado('ok', `Conferi o banco inteiro: ${tabelas} tabela(s), sem erros.`);
  }
  if (!texto.length || texto.some(l => /^ERRO: .*(locked|unable to open|out of memory|disk is full)/i.test(l))) {
    return resultado('inconclusivo', 'Não consegui ler o arquivo até o fim. Tente de novo.');
  }
  const soIndice = texto.every(l => /^(row \d+ missing from index|wrong # of entries in index|non-unique entry in index)/i.test(l));
  return {
    ...resultado('corrompido', soIndice ? 'O problema está só nos índices. Seus dados estão inteiros.' : 'Uma parte do banco está danificada.',
      texto.map(l => ({ objeto: '', detalhe: l.replace(/^ERRO: /, '') }))),
    soIndice, consertavel: true
  };
}

const analisar = async (ctx) => interpretar(await tarefa('analisar', ctx.arquivo));

async function consertar(ctx, analise, { aceitaPerda }, etapa) {
  if (!analise.soIndice && !aceitaPerda) return { precisaPerda: true };
  const antes = new Map(await tarefa('contar', ctx.arquivo).catch(() => []));
  const destino = path.join(ctx.pasta, 'consertado');
  fs.rmSync(destino, { force: true });
  let problemas = [];
  if (analise.soIndice) {
    etapa('Recriando os índices...');
    await tarefa('reindexar', { origem: ctx.arquivo, destino });
  } else {
    etapa('Salvando o que dá para ler...');
    const r = await tarefa('salvar', { origem: ctx.arquivo, destino });
    if (r.vazio) throw new ErroUsuario('O dano atingiu a lista de tabelas, então não há como recuperar por aqui. Use um backup mais antigo.');
    problemas = r.problemas;
  }
  etapa('Conferindo o banco novo...');
  if (!['ok', 'avisos'].includes(interpretar(await tarefa('analisar', destino)).situacao)) throw new ErroUsuario('O conserto não resolveu. Use um backup mais antigo.');
  return { ...comparar(antes, new Map(await tarefa('contar', destino))), problemas, arquivo: destino };
}

module.exports = { nome: 'SQLite', analisar, consertar, interpretar };
