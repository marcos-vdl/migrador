// Compara quantos registros cada tabela tinha antes e tem depois do conserto.
// Map: tabela -> número, ou null quando não deu para contar.
function comparar(antes, depois) {
  const linhas = [];
  let perdidos = 0;
  let semBase = 0;
  for (const [tabela, a] of antes) {
    const d = depois.has(tabela) ? depois.get(tabela) : undefined;
    let estado = null;
    if (d === undefined) estado = 'sumiu';
    else if (d === null) estado = 'ilegivel';
    else if (a === null) { estado = 'sem_base'; semBase++; } else if (d < a) estado = 'perdeu';
    else if (d > a) estado = 'aumentou';
    if (a !== null && d !== null && (d || 0) < a) perdidos += a - (d || 0);
    if (estado) linhas.push({ tabela, antes: a, depois: d === undefined ? null : d, estado });
  }
  if (!depois.size) return { situacao: 'corrompido', resumo: 'O conserto não recuperou nenhuma tabela.', linhas };
  if (linhas.some(l => ['sumiu', 'ilegivel', 'perdeu'].includes(l.estado))) {
    return { situacao: 'avisos', resumo: `O banco voltou a funcionar, mas ${perdidos} registro(s) que estavam na parte danificada se perderam.`, linhas };
  }
  if (semBase || !antes.size) {
    return { situacao: 'avisos', resumo: 'O banco voltou a funcionar, mas o original não deixou contar tudo. Não dá para garantir que nada se perdeu, então confira os números.', linhas };
  }
  if (linhas.length) return { situacao: 'avisos', resumo: 'O banco voltou a funcionar. Algumas tabelas têm mais registros do que o original mostrava.', linhas };
  return { situacao: 'ok', resumo: `Nada se perdeu: ${antes.size} tabela(s) com a mesma quantidade de registros.`, linhas };
}

module.exports = { comparar };
