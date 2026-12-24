const fs = require('fs');
const path = require('path');
const { ErroUsuario, executar, acharProgramas, resultado, linhasUnicas } = require('../util');
const { comparar } = require('../comparar');

const PROGRAMAS = { gfix: ['gfix'], gbak: ['gbak'], isql: ['isql-fb', 'isql'] };
const ambiente = (ctx) => ({ ISC_USER: 'SYSDBA', ...(ctx.senha ? { ISC_PASSWORD: ctx.senha } : {}) });

const TIPOS = {
  'record level': 'Registros', 'blob page': 'Textos longos e imagens', 'data page': 'Dados das tabelas', 'index page': 'Índices',
  'pointer page': 'Mapa das tabelas', 'transaction page': 'Controle de transações', 'database page': 'Estrutura do arquivo'
};

// O gfix sai com código 0 mesmo quando acha erro, então o que vale é o texto.
function interpretar({ codigo, saida }) {
  const erros = [];
  const avisos = [];
  for (const m of saida.matchAll(/Number of ([\w ]+?) (errors|warnings)\s*:\s*(\d+)/gi)) {
    if (+m[3] === 0) continue;
    const tipo = m[1].trim().toLowerCase();
    const grave = m[2].toLowerCase() === 'errors';
    (grave ? erros : avisos).push({ objeto: TIPOS[tipo] || m[1], detalhe: `${m[3]} ${grave ? 'erro(s)' : 'aviso(s)'}`, tipo });
  }
  if (erros.length) {
    return { ...resultado('corrompido', erros.every(e => e.tipo === 'index page')
      ? 'O problema está só nos índices. Seus dados estão inteiros.' : 'Uma parte do banco está danificada.', [...erros, ...avisos]), consertavel: true };
  }
  const graves = linhasUnicas(saida, /consistency check|checksum error|page appears encrypted|wrong page type|is of wrong type|database file appears corrupt|not a valid database|decompression overran/i);
  if (graves.length) return { ...resultado('corrompido', 'O Firebird não consegue ler uma parte do banco.', graves.map(l => ({ objeto: '', detalhe: l }))), consertavel: true };
  if (codigo !== 0 || saida.replace(/Summary of validation errors|Number of [^\n]*/gi, '').trim()) {
    return resultado('inconclusivo', 'O Firebird não conseguiu terminar a verificação.', linhasUnicas(saida, /./).map(l => ({ objeto: '', detalhe: l })));
  }
  if (avisos.length) return resultado('avisos', 'Nenhum erro. Há só avisos de espaço reservado e não usado, que não afetam os dados.', avisos);
  return resultado('ok', 'Conferi o banco inteiro e não achei erros.');
}

// Cada versão do Firebird só abre bancos da sua geração: tenta as instaladas até uma aceitar.
async function comVersaoCerta(ctx, programa, args) {
  const versoes = acharProgramas('firebird', PROGRAMAS);
  if (!versoes.length) throw new ErroUsuario('Para analisar um banco Firebird, este computador precisa ter o Firebird instalado. Abra o Migrador no computador onde o sistema fica.');
  for (const prog of versoes) {
    const r = await executar(prog[programa], args(prog), { env: ambiente(ctx) });
    if (/unsupported on-disk structure|expected backup version/i.test(r.saida)) continue;
    if (/user name and password|error occurred during login|no permission/i.test(r.saida)) {
      const e = new ErroUsuario(ctx.senha ? 'Senha incorreta. É a senha do usuário SYSDBA do Firebird.' : 'O Firebird deste computador pede senha (usuário SYSDBA).');
      e.pedirSenha = true;
      throw e;
    }
    ctx.programas = prog;
    return r;
  }
  throw new ErroUsuario('Este banco é de outra versão do Firebird, diferente da instalada aqui. Abra o Migrador no computador onde o sistema fica.');
}

const verificar = (arquivo) => ['-v', '-full', '-n', arquivo];

async function analisar(ctx) { return interpretar(await comVersaoCerta(ctx, 'gfix', () => verificar(ctx.arquivo))); }

const SQL_CONTAR = `SET HEADING OFF;
SET TERM ^ ;
EXECUTE BLOCK RETURNS (LINHA VARCHAR(200)) AS
DECLARE T VARCHAR(63);
DECLARE N BIGINT;
BEGIN
  FOR SELECT TRIM(RDB$RELATION_NAME) FROM RDB$RELATIONS
      WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0 AND RDB$VIEW_BLR IS NULL AND COALESCE(RDB$RELATION_TYPE, 0) = 0 INTO :T DO
  BEGIN
    BEGIN
      EXECUTE STATEMENT 'SELECT COUNT(*) FROM "' || T || '"' INTO :N;
      LINHA = 'CONTAGEM|' || T || '|' || N || '|';
      WHEN ANY DO LINHA = 'CONTAGEM|' || T || '|ERRO|';
    END
    SUSPEND;
  END
END^
`;
async function contar(ctx, arquivo) {
  const { saida } = await executar(ctx.programas.isql, ['-q', arquivo], { env: ambiente(ctx), entrada: SQL_CONTAR });
  return new Map([...saida.matchAll(/CONTAGEM\|([^|\r\n]+)\|(\d+|ERRO)\|/g)].map(m => [m[1], m[2] === 'ERRO' ? null : Number(m[2])]));
}

async function consertar(ctx, analise, { aceitaPerda }, etapa) {
  const { gfix, gbak } = ctx.programas;
  const env = ambiente(ctx);
  const destino = path.join(fs.mkdtempSync(path.join(ctx.pasta, 'saida-')), 'consertado.fdb');
  const reserva = path.join(ctx.pasta, 'reserva.fbk');
  for (const f of [destino, reserva]) fs.rmSync(f, { force: true });
  const antes = await contar(ctx, ctx.arquivo);

  let origem = ctx.arquivo;
  if (aceitaPerda) {
    etapa('Marcando o que está ilegível...');
    origem = path.join(ctx.pasta, 'trabalho.fdb');
    fs.copyFileSync(ctx.arquivo, origem);
    // Pode acusar erro e mesmo assim a leitura funcionar, por isso o código de saída não importa aqui.
    await executar(gfix, ['-mend', '-full', '-ignore', origem], { env });
  }
  etapa('Lendo os dados...');
  let r = await executar(gbak, ['-b', '-g', ...(aceitaPerda ? ['-ig'] : []), origem, reserva], { env });
  if (r.codigo === 0) {
    etapa('Montando o banco novo...');
    r = await executar(gbak, ['-c', reserva, destino], { env });
  }
  if (r.codigo !== 0) {
    if (!aceitaPerda) return { precisaPerda: true };
    throw new ErroUsuario('O dano é grande demais para recuperar por aqui. Use um backup mais antigo.');
  }
  etapa('Conferindo o banco novo...');
  if (!['ok', 'avisos'].includes(interpretar(await executar(gfix, verificar(destino), { env })).situacao)) throw new ErroUsuario('O conserto não resolveu. Use um backup mais antigo.');
  return { ...comparar(antes, await contar(ctx, destino)), arquivo: destino };
}

// Backup do Firebird (.fbk): só dá para saber se presta restaurando, e é o que fazemos, num banco temporário.
async function analisarBackup(ctx, etapa) {
  const banco = path.join(ctx.pasta, 'restaurado.fdb');
  etapa('Restaurando o backup num banco temporário...');
  const r = await comVersaoCerta(ctx, 'gbak', () => { fs.rmSync(banco, { force: true }); return ['-c', ctx.arquivo, banco]; });
  if (r.codigo !== 0) {
    return resultado('corrompido', 'O Firebird não conseguiu restaurar este backup. Use um backup mais antigo ou envie o próprio banco (.fdb).', linhasUnicas(r.saida, /error/i).map(l => ({ objeto: '', detalhe: l.replace(/^gbak:\s*(ERROR:)?\s*/i, '') })));
  }
  etapa('Conferindo o banco restaurado...');
  const v = interpretar(await executar(ctx.programas.gfix, verificar(banco), { env: ambiente(ctx) }));
  if (v.situacao !== 'ok') return { ...v, consertavel: false };
  const n = await contar(ctx, banco);
  return resultado('ok', `Restaurei o backup num banco temporário e deu certo: ${n.size} tabela(s), sem erros.`);
}

module.exports = { nome: 'Firebird', analisar, consertar, interpretar, backup: { nome: 'Backup do Firebird', analisar: analisarBackup } };
