// Calcula a versão do app a partir dos commits.
//
// Regra: só vira versão o commit cuja mensagem COMEÇA com "Atualização"
// (também aceita "atualização", "Atualizacao", com ou sem dois-pontos). Exemplo:
//   git commit -m "Atualização: corrige leitura de datas no CSV"   -> vira versão
//   git commit -m "ajusta README"                                  -> não vira
//
// Cada commit de atualização soma 1 no último número; de 9 passa para o do meio:
//   1.2.0 ... 1.2.9 -> 1.3.0 ... 1.3.9 -> 1.4.0
//
// A base é o "version" do package.json (ex: 1.2.0). A primeira versão de uma base é ela
// mesma, publicada no primeiro commit de atualização; a partir daí a contagem começa na
// tag dessa base (v1.2.0). Para pular para 2.0.0, mude "version" no package.json.
//
// Uso:
//   node scripts/versao.js            mostra a próxima versão e se ela seria publicada
//   node scripts/versao.js --aplicar  também grava a versão no package.json (GitHub Actions)
//   node scripts/versao.js --notas    mostra as notas da versão (mensagens desde a última release)
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const PREFIXO = /^\s*atualiza[cç][aã]o\b\s*[:\-–—]?\s*/i;

function ehCommitDeVersao(mensagem) {
  return PREFIXO.test(String(mensagem || ''));
}

// Tira o "Atualização:" do começo para mostrar a mensagem como nota da versão.
function textoDaNota(mensagem) {
  return String(mensagem || '').replace(PREFIXO, '').trim();
}

function calcularVersao(base, commits) {
  const m = String(base).match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) throw new Error(`Versão base inválida no package.json: ${base}`);
  const [maior, meio, ultimo] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (!Number.isInteger(commits) || commits < 0) throw new Error('Contagem de commits inválida.');
  const total = ultimo + commits;
  return `${maior}.${meio + Math.floor(total / 10)}.${total % 10}`;
}

function git(args, raiz) {
  return execFileSync('git', args, { cwd: raiz, encoding: 'utf8' }).trim();
}

function tagExiste(tag, raiz) {
  try {
    git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], raiz);
    return true;
  } catch {
    return false;
  }
}

function mensagens(intervalo, raiz) {
  const saida = git(['log', intervalo, '--no-merges', '--pretty=%s'], raiz);
  return saida ? saida.split('\n') : [];
}

// Decide a versão e se ela deve ser publicada agora.
function decidir(base, raiz) {
  const tagBase = `v${base}`;
  if (!tagExiste(tagBase, raiz)) {
    // Base nova (ex: acabou de mudar para 1.2.0): publica quando chegar um commit de atualização.
    const ultimo = git(['log', '-1', '--pretty=%s'], raiz);
    return { versao: base, publicar: ehCommitDeVersao(ultimo) };
  }
  const n = mensagens(`${tagBase}..HEAD`, raiz).filter(ehCommitDeVersao).length;
  const versao = calcularVersao(base, n);
  return { versao, publicar: n > 0 && !tagExiste(`v${versao}`, raiz) };
}

// Notas da versão: as mensagens dos commits desde a última release, sem o "Atualização:".
function notas(raiz) {
  let anterior = '';
  try { anterior = git(['describe', '--tags', '--abbrev=0', '--match', 'v*'], raiz); } catch { /* primeira release */ }
  const lista = anterior ? mensagens(`${anterior}..HEAD`, raiz) : mensagens('-1', raiz);
  const itens = lista.map(textoDaNota).filter(Boolean).map(t => `- ${t}`);
  return ['O que mudou:', '', ...(itens.length ? itens : ['- Melhorias gerais'])].join('\n') + '\n';
}

if (require.main === module) {
  const raiz = path.join(__dirname, '..');
  const arquivo = path.join(raiz, 'package.json');
  const pacote = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
  if (process.argv.includes('--notas')) {
    process.stdout.write(notas(raiz));
    process.exit(0);
  }
  const { versao, publicar } = decidir(pacote.version, raiz);

  if (process.argv.includes('--aplicar')) {
    pacote.version = versao;
    fs.writeFileSync(arquivo, JSON.stringify(pacote, null, 2) + '\n');
  }
  process.stdout.write(`versao=${versao}\npublicar=${publicar ? 'sim' : 'nao'}\n`);
}

module.exports = { calcularVersao, ehCommitDeVersao, textoDaNota, decidir, notas };
