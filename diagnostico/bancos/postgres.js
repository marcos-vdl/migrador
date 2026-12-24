const { ErroUsuario, WINDOWS, executar, acharProgramas, resultado, linhasUnicas } = require('../util');

// Backup .dump/.backup: o pg_restore lê e descompacta o arquivo inteiro, sem precisar de servidor.
async function analisar(ctx) {
  const versoes = acharProgramas('postgres', { restore: ['pg_restore'] });
  if (!versoes.length) throw new ErroUsuario('Para analisar este backup, este computador precisa ter o PostgreSQL instalado. Abra o Migrador no computador onde o banco fica.');
  const lista = await executar(versoes[0].restore, ['-l', ctx.arquivo]);
  if (/unsupported version/i.test(lista.saida)) throw new ErroUsuario('Este backup foi feito por um PostgreSQL mais novo que o instalado aqui. Abra o Migrador no computador onde o banco fica.');
  const r = lista.codigo === 0 ? await executar(versoes[0].restore, ['-f', WINDOWS ? 'NUL' : '/dev/null', ctx.arquivo]) : lista;
  if (r.codigo !== 0) {
    return resultado('corrompido', 'O backup não pode ser lido até o fim. Gere outro backup ou use um mais antigo.',
      linhasUnicas(r.saida, /error/i).map(l => ({ objeto: '', detalhe: l.replace(/^pg_restore: (error: )?/, '') })));
  }
  const tabelas = (lista.saida.match(/ TABLE DATA /g) || []).length;
  if (!tabelas) return resultado('avisos', 'O backup está legível, mas não tem os dados de nenhuma tabela.');
  return resultado('ok', `Li o backup inteiro sem erros: ${tabelas} tabela(s) com dados.`);
}

module.exports = { nome: 'Backup do PostgreSQL', analisar };
