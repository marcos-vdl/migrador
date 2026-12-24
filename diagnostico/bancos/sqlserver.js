// Backup do SQL Server (.bak). O formato é fechado, então quem confere é o SQL Server instalado
// neste computador (RESTORE VERIFYONLY: só lê o arquivo, não cria nem altera banco nenhum).
// Usa o login do Windows, pelo PowerShell, e tenta cada instância instalada.
const { ErroUsuario, executar, resultado } = require('../util');

const SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
function Dizer($t) { [Console]::Out.WriteLine($t) }
$nomes = @()
foreach ($k in 'HKLM:\\SOFTWARE\\Microsoft\\Microsoft SQL Server\\Instance Names\\SQL', 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Microsoft SQL Server\\Instance Names\\SQL') {
  try { $nomes += (Get-Item $k).Property } catch { }
}
foreach ($n in ($nomes | Select-Object -Unique)) {
  $servidor = if ($n -eq 'MSSQLSERVER') { '.' } else { '.\\' + $n }
  $c = New-Object System.Data.SqlClient.SqlConnection ('Data Source=' + $servidor + ';Initial Catalog=master;Integrated Security=True;Connect Timeout=10;Pooling=False')
  $c.FireInfoMessageEventOnUserErrors = $true
  $c.add_InfoMessage({ param($s, $e) foreach ($m in $e.Errors) { [Console]::Out.WriteLine('MSG|' + $m.Number + '|' + $m.Class + '|' + ($m.Message -replace '\\s+', ' ')) } })
  Dizer ('INSTANCIA|' + $n)
  try { $c.Open() } catch { Dizer 'SEM_CONEXAO'; continue }
  foreach ($sql in 'SET LANGUAGE us_english', 'RESTORE HEADERONLY FROM DISK = @arq', 'RESTORE VERIFYONLY FROM DISK = @arq') {
    try {
      $q = $c.CreateCommand(); $q.CommandTimeout = 0; $q.CommandText = $sql
      if ($sql -like '*@arq') { [void]$q.Parameters.AddWithValue('@arq', $env:MD_ARQUIVO) }
      $r = $q.ExecuteReader()
      while ($r.Read()) { if ($sql -like '*HEADERONLY*') { Dizer ('CABECALHO|' + $r['DatabaseName'] + '|' + $r['IsDamaged'] + '|' + $r['HasBackupChecksums']) } }
      $r.Close()
    } catch { $x = $_.Exception.GetBaseException(); Dizer ('MSG|' + $x.Number + '|' + $x.Class + '|' + ($x.Message -replace '\\s+', ' ')) }
  }
  $c.Close()
}
Dizer 'FIM'
`;

// Códigos do SQL Server que falam do arquivo de backup em si.
const DANIFICADO = new Set(['3183', '3189', '3203', '3242', '3270', '3187', '3007']);

function interpretar(saida) {
  const blocos = saida.split(/^INSTANCIA\|.*$/m).slice(1);
  if (!blocos.length) throw new ErroUsuario('Para analisar um backup do SQL Server, este computador precisa ter o SQL Server instalado (o Express, gratuito, serve). Abra o Migrador no computador onde o banco fica.');
  if (blocos.every(b => /^SEM_CONEXAO/m.test(b))) throw new ErroUsuario('Não consegui entrar no SQL Server deste computador. Veja se o serviço está ligado e se o seu usuário do Windows tem acesso a ele.');
  let motivo = [];
  for (const b of blocos) {
    const msgs = [...b.matchAll(/^MSG\|(\d*)\|(\d*)\|(.*)$/gm)].map(m => ({ numero: m[1], grave: +m[2] > 10, texto: m[3].trim() }));
    const graves = msgs.filter(m => m.grave);
    const itens = graves.map(m => ({ objeto: '', detalhe: m.texto }));
    const cabecalhos = [...b.matchAll(/^CABECALHO\|(.*)\|(True|False|)\|(True|False|)\s*$/gm)];
    if (cabecalhos.some(c => c[2] === 'True')) {
      return resultado('corrompido', 'Este backup foi feito quando o banco já estava danificado. Use um backup mais antigo.', itens);
    }
    if (graves.some(m => DANIFICADO.has(m.numero))) return resultado('corrompido', 'O arquivo de backup está danificado. Use outro backup.', itens);
    if (!graves.length && cabecalhos.length && msgs.some(m => m.numero === '3262')) {
      const nome = cabecalhos[0][1];
      return cabecalhos.every(c => c[3] === 'True')
        ? resultado('ok', `O backup do banco "${nome}" está íntegro.`)
        : resultado('avisos', `O arquivo do backup do banco "${nome}" está legível. Só que ele foi feito sem a opção CHECKSUM, então o SQL Server não consegue dizer se o banco já estava danificado antes do backup.`);
    }
    if (itens.length) motivo = itens;
  }
  return resultado('inconclusivo', 'O SQL Server deste computador não conseguiu ler o backup. Ou o arquivo está danificado, ou foi feito por uma versão mais nova do SQL Server.', motivo);
}

async function analisar(ctx) {
  let r;
  try {
    r = await executar(process.env.MIGRADOR_POWERSHELL || 'powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')], { env: { MD_ARQUIVO: ctx.arquivo } });
  } catch { throw new ErroUsuario('A análise de backup do SQL Server só funciona no Windows.'); }
  if (!/^FIM\s*$/m.test(r.saida)) return resultado('inconclusivo', 'A verificação do SQL Server parou no meio. Tente de novo.');
  return interpretar(r.saida);
}

module.exports = { nome: 'Backup do SQL Server', analisar, interpretar };
