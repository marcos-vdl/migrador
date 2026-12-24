// Backup do SQL Server (.bak). O próprio app lê o arquivo (sqlserver-tarefa.js), sem precisar do
// SQL Server instalado nem de permissão nenhuma.
//
// Só se o backup for de um tipo que o app não conhece é que pedimos ao SQL Server deste computador
// (RESTORE VERIFYONLY: só lê o arquivo, não cria nem altera banco nenhum), com o login do Windows.
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { Worker } = require('worker_threads');
const { ErroUsuario, executar, resultado } = require('../util');
const { comparar } = require('../comparar');

const CODIGO = ['sqlserver-paginas.js', 'sqlserver-tarefa.js'].map(a => fs.readFileSync(path.join(__dirname, a), 'utf8')).join('\n');

function lerBackup(arquivo, etapa, paginas) {
  return new Promise((resolve, reject) => {
    const w = new Worker(CODIGO, { eval: true, workerData: { arquivo, paginas } });
    w.on('message', (m) => {
      if (m.andamento !== undefined) etapa(paginas ? 'Localizando as linhas com erro...' : 'Lendo o backup...', m.andamento);
      else if (m.erro !== undefined) reject(new Error(m.erro));
      else resolve(m.ok);
    });
    w.once('error', reject);
  });
}

const n = (x) => x.toLocaleString('pt-BR');

// Que linha da tabela é esta: o código dela ou, se estiver ilegível, o das vizinhas.
const tem = (v) => v !== null && v !== undefined;
function faixa(coluna, a, b) {
  if (!coluna) return '';
  if (tem(a) && a === b) return `${coluna} = ${a} (pelas vizinhas)`;
  if (tem(a) && tem(b)) return `${coluna} entre ${a} e ${b}`;
  return tem(a) ? `${coluna} depois de ${a}` : tem(b) ? `${coluna} antes de ${b}` : '';
}
const linhaDe = (e) => (tem(e.valor) ? `${e.coluna} = ${e.valor}` : faixa(e.coluna, ...(e.faixa || [])));
const paginaDe = (e) => `${e.arquivo}:${e.pagina}${tem(e.registro) ? `:${e.registro}` : ''}`;
const daTabela = (e) => (e.indice ? `${e.tabela} (índice ${e.indice})` : e.tabela);

// null = o app não conhece este tipo de backup e não pode afirmar nada.
function interpretarLeitura(r) {
  const graves = r.ruins + r.totalErros;
  // Backup feito com o sistema em uso pega a tabela e os índices em momentos diferentes: aí TODOS os
  // índices de uma tabela diferem dela. Nesse caso a contagem não é sinal de nada.
  const emUso = r.contagens.some(c => c.todosDiferem);
  const contagens = graves || emUso ? [] : r.contagens;
  const ligacoes = graves ? [] : r.ligacoes; // com erro certo na mão, a suspeita só atrapalha a leitura
  const itens = [
    ...r.erros.map(e => ({ objeto: daTabela(e), linha: linhaDe(e), pagina: paginaDe(e), detalhe: e.texto })),
    ...r.lista.map(x => ({ objeto: '', linha: '', pagina: x.onde.replace(/^Arquivo (\d+), página /, '$1:'), detalhe: `página danificada (${x.tipo})` })),
    ...contagens.map(e => ({ objeto: daTabela(e), linha: '', pagina: '', detalhe: `a tabela tem ${n(e.registros)} registros e o índice tem ${n(e.noIndice)}` })),
    ...ligacoes.map(e => ({ objeto: daTabela(e), linha: '', pagina: paginaDe(e), detalhe: `aponta para a página ${e.seguinte}, que não aponta de volta` }))
  ];
  const antesDisso = graves ? ` Além disso, a parte lida tem ${n(graves)} erro(s).` : '';
  if (r.cortado) return resultado('corrompido', `O backup está incompleto: o arquivo termina antes do fim. Copie ou gere o backup de novo.${antesDisso}`, itens);
  if (r.dano) return resultado('corrompido', `O arquivo de backup está danificado e não pode ser lido até o fim. Use outro backup.${antesDisso}`, [{ objeto: '', linha: '', pagina: '', detalhe: r.dano }, ...itens]);
  if (graves && !(r.ruins === r.zeradas && r.ruins < 8 && !r.totalErros)) {
    const tabelas = [...new Set(r.erros.map(e => e.tabela))];
    const onde = tabelas.length ? ` ${tabelas.length === 1 ? 'Tabela' : 'Tabelas'}: ${tabelas.slice(0, 5).join(', ')}${tabelas.length > 5 ? ` e mais ${tabelas.length - 5}` : ''}.` : '';
    return resultado('corrompido', `Encontrei ${n(graves)} erro(s) dentro do banco.${onde}`, itens);
  }
  if (r.desconhecido) return null;
  if (!r.terminou) return resultado('inconclusivo', 'O arquivo não tem nenhum backup completo dentro dele.');
  if (graves || r.totalLigacoes || contagens.length) {
    // Num banco em uso, o backup pode pegar uma alteração pela metade, e a restauração completa.
    return { ...resultado('avisos', 'Há partes do banco que não batem entre si. Isso é sinal de corrupção, mas também pode acontecer num backup feito com o sistema em uso. A análise completa tira a dúvida.', itens), titulo: '⚠️ Suspeita de corrupção' };
  }
  if (!r.paginas) return resultado('ok', 'O backup está completo. Ele é só do log de transações, então não traz as tabelas.');
  if (r.naoLidas > r.paginas * 0.02 || r.regrasDescartadas) {
    return { ...resultado('inconclusivo', 'O backup está completo, mas não consegui conferir o conteúdo deste banco. Faça a análise completa.') };
  }
  // Poucas páginas de controle nunca têm código. Muitas sem código: o banco está com PAGE_VERIFY desligado.
  if (r.semCodigo > Math.max(50, r.paginas * 0.02)) {
    return { ...resultado('rapida', `Conferi os registros e os índices de ${n(r.paginas)} páginas. Este banco está com o PAGE_VERIFY desligado, e por isso a análise rápida não vê todos os tipos de dano. Se quiser certeza, faça a análise completa.`), titulo: '🔎 Nenhum erro na análise rápida' };
  }
  return resultado('ok', `Li o backup inteiro: ${n(r.paginas)} páginas do banco, nenhuma danificada.`);
}

const SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
function Dizer($t) { [Console]::Out.WriteLine($t) }
$nomes = @()
foreach ($k in 'HKLM:\\SOFTWARE\\Microsoft\\Microsoft SQL Server\\Instance Names\\SQL', 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Microsoft SQL Server\\Instance Names\\SQL') {
  try { $nomes += (Get-Item $k).Property } catch { }
}
$pasta = Split-Path -Parent $env:MD_ARQUIVO
function Liberar($conta) { # só leitura, e só na pasta da cópia temporária
  try { $null = & icacls.exe $pasta /grant ($conta + ':(OI)(CI)RX') /T /C /Q 2>&1 } catch { }
}
Liberar '*S-1-5-32-545'
function Servico($n) { if ($n -eq 'MSSQLSERVER') { 'NT SERVICE\\MSSQLSERVER' } else { 'NT SERVICE\\MSSQL$' + $n } }
function Conectar($n) {
  Liberar (Servico $n)
  $servidor = if ($n -eq 'MSSQLSERVER') { '.' } else { '.\\' + $n }
  $c = New-Object System.Data.SqlClient.SqlConnection ('Data Source=' + $servidor + ';Initial Catalog=master;Integrated Security=True;Connect Timeout=10;Pooling=False;Application Name=' + $(if ($env:MD_BANCO) { $env:MD_BANCO } else { 'Migrador' }))
  $c.FireInfoMessageEventOnUserErrors = $true
  $c.add_InfoMessage({ param($s, $e) foreach ($m in $e.Errors) { [Console]::Out.WriteLine('MSG|' + $m.Number + '|' + $m.Class + '|' + ($m.Message -replace '\\s+', ' ')) } })
  Dizer ('INSTANCIA|' + $n)
  try { $c.Open(); return $c } catch { Dizer 'SEM_CONEXAO'; return $null }
}
#--
foreach ($n in ($nomes | Select-Object -Unique)) {
  $c = Conectar $n
  if (-not $c) { continue }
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
  if (!blocos.length) throw new ErroUsuario('Este tipo de backup o app não consegue ler sozinho. Abra o Migrador num computador que tenha o SQL Server instalado.');
  if (blocos.every(b => /^SEM_CONEXAO/m.test(b))) throw new ErroUsuario('Não consegui entrar no SQL Server deste computador. Veja se o serviço está ligado e se o seu usuário do Windows tem acesso a ele.');
  let motivo = [];
  let semAcesso = null;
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
    // 3201: não conseguiu nem abrir o arquivo, então nada foi dito sobre o backup em si.
    const abrir = graves.find(m => m.numero === '3201');
    if (abrir) semAcesso = abrir.texto;
    else if (itens.length) motivo = itens;
  }
  if (semAcesso && !motivo.length) throw new ErroUsuario(`O SQL Server não teve permissão para abrir a cópia do backup, então ele não foi analisado. Isso não quer dizer que o backup esteja ruim. Detalhe: ${semAcesso}`);
  return resultado('inconclusivo', 'O SQL Server deste computador não conseguiu ler o backup. Ou o arquivo está danificado, ou foi feito por uma versão mais nova do SQL Server.', motivo);
}

async function analisar(ctx, etapa) {
  const leitura = await lerBackup(ctx.arquivo, etapa);
  const r = interpretarLeitura(leitura) || await pedirAoSqlServer(ctx);
  // Arquivo cortado não restaura, então não adianta oferecer a análise completa.
  return { ...r, completa: temPowerShell && !leitura.cortado && !leitura.dano && leitura.paginas > 0 };
}

async function powershell(script, env, aoLer, aoIniciar) {
  try {
    return await executar(process.env.MIGRADOR_POWERSHELL || 'powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { env, aoLer, aoIniciar });
  } catch { throw new ErroUsuario('Este tipo de backup do SQL Server ainda não é reconhecido pelo app.'); }
}

async function pedirAoSqlServer(ctx) {
  const r = await powershell(SCRIPT, { MD_ARQUIVO: ctx.arquivo });
  if (!/^FIM\s*$/m.test(r.saida)) return resultado('inconclusivo', 'A verificação do SQL Server parou no meio. Tente de novo.');
  return interpretar(r.saida);
}

// ------- Análise completa: restaura num banco temporário, roda o DBCC CHECKDB e apaga o temporário -------
const temPowerShell = process.platform === 'win32' || !!process.env.MIGRADOR_POWERSHELL;

const COMPLETA = `
$banco = $env:MD_BANCO
$db = '[' + $banco + ']'
function Rodar($c, $sql, $ler) {
  $q = $c.CreateCommand(); $q.CommandTimeout = 0; $q.CommandText = $sql
  if ($sql -like '*@arq*') { [void]$q.Parameters.AddWithValue('@arq', $env:MD_ARQUIVO) }
  $r = $q.ExecuteReader()
  try { while ($r.Read()) { if ($ler) { & $ler $r } } } finally { $r.Close() }
}
function Fixo($t) { "N'" + ([string]$t).Replace("'", "''") + "'" }
function Nome($t) { '[' + ([string]$t).Replace(']', ']]') + ']' }

function Consertar($c) {
  $script:tabelas = @()
  # Contagem de antes: a anotada pelo SQL Server, porque ler uma página ruim derruba a conexão.
  Rodar $c ('SELECT s.name AS e, t.name AS t, SUM(p.rows) AS n FROM ' + $db + '.sys.tables t JOIN ' + $db + '.sys.schemas s ON s.schema_id = t.schema_id JOIN ' + $db + '.sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0, 1) WHERE t.is_ms_shipped = 0 GROUP BY s.name, t.name') { param($r)
    $script:tabelas += , @([string]$r['e'], [string]$r['t']); Dizer ('CONTA|A|' + $r['e'] + '.' + $r['t'] + '|' + $r['n'])
  }
  # Os outros índices da tabela guardam o código de cada linha: com eles sabemos quais se perderam.
  $script:guardadas = @()
  foreach ($o in ($env:MD_OBJETOS -split ',')) {
    if (-not $o) { continue }
    $script:chave = @(); $script:t = $null
    Rodar $c ('SELECT s.name AS e, t.name AS t, c.name AS c, (SELECT MIN(i.index_id) FROM ' + $db + '.sys.indexes i WHERE i.object_id = t.object_id AND i.type = 2 AND i.is_disabled = 0 AND i.is_hypothetical = 0 AND i.has_filter = 0) AS i FROM ' + $db + '.sys.tables t JOIN ' + $db + '.sys.schemas s ON s.schema_id = t.schema_id JOIN ' + $db + '.sys.index_columns k ON k.object_id = t.object_id AND k.index_id = 1 AND k.key_ordinal > 0 JOIN ' + $db + '.sys.columns c ON c.object_id = t.object_id AND c.column_id = k.column_id WHERE t.object_id = ' + [int]$o + ' ORDER BY k.key_ordinal') { param($r)
      if ([string]$r['i']) { $script:chave += [string]$r['c']; $script:t = @([string]$r['e'], [string]$r['t'], [int]$r['i']) }
    }
    if (-not $script:t) { continue }
    $g = @{ Tabela = $script:t[0] + '.' + $script:t[1]; De = $db + '.' + (Nome $script:t[0]) + '.' + (Nome $script:t[1]); Chave = $script:chave; Temp = '#k' + $script:guardadas.Count }
    Rodar $c ('SELECT ' + (($g.Chave | ForEach-Object { Nome $_ }) -join ', ') + ' INTO ' + $g.Temp + ' FROM ' + $g.De + ' WITH (INDEX(' + $script:t[2] + '))') $null
    $script:guardadas += $g
  }
  Dizer 'ETAPA|Consertando a cópia do banco...'
  Rodar $c ('ALTER DATABASE ' + $db + ' SET SINGLE_USER WITH ROLLBACK IMMEDIATE') $null
  # Um conserto pode revelar outro erro, por isso roda duas vezes.
  foreach ($vez in 1, 2) { Rodar $c ('DBCC CHECKDB (' + $db + ', ' + $env:MD_NIVEL + ') WITH ALL_ERRORMSGS') $null }
  Rodar $c ('ALTER DATABASE ' + $db + ' SET MULTI_USER') $null
  Dizer 'ETAPA|Conferindo o banco consertado (DBCC CHECKDB)...'
  Dizer 'CHECKDB'
  Rodar $c ('DBCC CHECKDB (' + $db + ') WITH ALL_ERRORMSGS') $null
  Dizer 'FIM_CHECKDB'
  Dizer 'ETAPA|Comparando com o original...'
  $k = 0
  foreach ($t in $script:tabelas) {
    $k++; Dizer ('PCT|' + [int]($k * 100 / $script:tabelas.Count))
    Rodar $c ('SELECT COUNT_BIG(*) AS n FROM ' + $db + '.' + (Nome $t[0]) + '.' + (Nome $t[1])) { param($r) Dizer ('CONTA|D|' + $t[0] + '.' + $t[1] + '|' + $r['n']) }
  }
  foreach ($g in $script:guardadas) {
    $igual = ($g.Chave | ForEach-Object { 'b.' + (Nome $_) + ' = a.' + (Nome $_) }) -join ' AND '
    Rodar $c ('SELECT TOP 500 a.* FROM ' + $g.Temp + ' a WHERE NOT EXISTS (SELECT 1 FROM ' + $g.De + ' b WHERE ' + $igual + ') ORDER BY 1') { param($r)
      Dizer ('PERDIDA|' + $g.Tabela + '|' + (($g.Chave | ForEach-Object { $_ + ' = ' + (([string]$r[$_]) -replace '\\s+', ' ') }) -join ', '))
    }
  }
  if ($env:MD_NIVEL -eq 'REPAIR_ALLOW_DATA_LOSS') {
    Dizer 'ETAPA|Procurando registros que ficaram sem o cadastro...'
    $script:orfaos = 0
    Rodar $c ('USE ' + $db + '; DBCC CHECKCONSTRAINTS WITH ALL_CONSTRAINTS') { param($r) $script:orfaos++; if ($script:orfaos -le 200) { Dizer ('ORFAO|' + $r[0] + '|' + $r[2]) } }
    Rodar $c 'USE master' $null
  }
  Dizer 'ETAPA|Gerando o backup consertado...'
  Rodar $c ('BACKUP DATABASE ' + $db + ' TO DISK = ' + (Fixo $env:MD_SAIDA) + ' WITH COPY_ONLY, INIT, CHECKSUM; IF @@ERROR = 0 SELECT 1 AS ok') { param($r) Dizer 'COPIA_OK' }
}

$feito = $false
foreach ($n in ($nomes | Select-Object -Unique)) {
  if ($feito) { break }
  $c = Conectar $n
  if (-not $c) { continue }
  if ($env:MD_SAIDA) { try { $null = & icacls.exe (Split-Path -Parent $env:MD_SAIDA) /grant ((Servico $n) + ':(OI)(CI)M') /C /Q 2>&1 } catch { } }
  $script:criou = $false
  try {
    Rodar $c 'SET LANGUAGE us_english' $null
    $script:posicao = 0
    Rodar $c 'RESTORE HEADERONLY FROM DISK = @arq' { param($r) if ([int]$r['BackupType'] -eq 1) { $script:posicao = [int]$r['Position']; Dizer ('BANCO|' + $r['DatabaseName']) } }
    if (-not $script:posicao) { Dizer 'SEM_BACKUP_COMPLETO'; continue }
    $script:pasta = ''
    Rodar $c "SELECT LEFT(physical_name, LEN(physical_name) - CHARINDEX('\\', REVERSE(physical_name))) AS p FROM sys.master_files WHERE database_id = 1 AND file_id = 1" { param($r) $script:pasta = [string]$r['p'] }
    $script:mover = @(); $script:i = 0
    Rodar $c ('RESTORE FILELISTONLY FROM DISK = @arq WITH FILE = ' + $script:posicao) { param($r)
      $script:i++
      $script:mover += 'MOVE ' + (Fixo $r['LogicalName']) + ' TO ' + (Fixo ($script:pasta + '\\' + $banco + '_' + $script:i + '.dat'))
    }
    Dizer 'ETAPA|Restaurando num banco temporário...'
    $script:criou = $true
    Rodar $c ('RESTORE DATABASE ' + $db + ' FROM DISK = @arq WITH FILE = ' + $script:posicao + ', RECOVERY, CONTINUE_AFTER_ERROR, ' + ($script:mover -join ', ')) $null
    $script:estado = ''
    Rodar $c ('SELECT state_desc AS e FROM sys.databases WHERE name = ' + (Fixo $banco)) { param($r) $script:estado = [string]$r['e'] }
    Dizer ('ESTADO|' + $script:estado)
    if ($script:estado -eq 'ONLINE' -or $script:estado -eq 'EMERGENCY') {
      $feito = $true
      if ($env:MD_NIVEL) { Consertar $c } else {
        Dizer 'ETAPA|Rodando a verificação do SQL Server (DBCC CHECKDB)...'
        Dizer 'CHECKDB'
        Rodar $c ('DBCC CHECKDB (' + $db + ') WITH ALL_ERRORMSGS') $null
        Dizer 'FIM_CHECKDB'
      }
    }
  } catch { $x = $_.Exception.GetBaseException(); Dizer ('MSG|' + $x.Number + '|' + $x.Class + '|' + ($x.Message -replace '\\s+', ' ')) }
  finally {
    if ($script:criou) {
      Dizer 'ETAPA|Apagando o banco temporário...'
      # Só apaga o banco com o nome sorteado nesta análise.
      try {
        if ($c.State -ne 'Open') { $c = Conectar $n } # um erro grave pode ter derrubado a conexão
        Rodar $c 'USE master' $null
        Rodar $c ('IF DB_ID(' + (Fixo $banco) + ') IS NOT NULL DROP DATABASE ' + $db) $null
        $script:sobrou = $false
        Rodar $c ('SELECT 1 AS s WHERE DB_ID(' + (Fixo $banco) + ') IS NOT NULL') { param($r) $script:sobrou = $true }
        if ($script:sobrou) { Dizer 'SOBROU' }
      } catch { Dizer 'SOBROU' }
    }
    if ($c) { $c.Close() }
  }
}
Dizer 'FIM'
`;

// O que cada mensagem do DBCC quer dizer.
const PROBLEMAS = {
  2511: 'registro fora de ordem no índice', 2512: 'chave repetida', 2570: 'valor inválido para o tipo da coluna',
  8904: 'página usada por duas tabelas', 8905: 'espaço reservado sem dono', 8906: 'espaço marcado errado no mapa', 8909: 'cabeçalho da página não é desta página',
  8914: 'mapa de espaço livre errado', 8928: 'página ilegível', 8929: 'campo de texto longo ilegível', 8935: 'ligação com a página anterior quebrada',
  8936: 'ligação com a página seguinte quebrada', 8937: 'página ligada em dois lugares', 8938: 'página esperada não está lá', 8939: 'cabeçalho da página inválido',
  8941: 'registro aponta para fora da página', 8942: 'registro invade o anterior', 8943: 'registro passa da área usada', 8944: 'colunas do registro ilegíveis', 8945: 'registro invade a área livre',
  8946: 'página de controle danificada', 8951: 'linha falta num índice', 8952: 'índice aponta para uma linha que não existe',
  8961: 'texto longo com ligação quebrada', 8964: 'texto longo sem dono', 8965: 'texto longo que falta', 8974: 'texto longo usado duas vezes',
  8976: 'a página existe no índice, mas não pôde ser lida', 8977: 'página sem ligação com o nível de cima do índice', 8978: 'a página anterior não aponta para esta',
  8979: 'página sem ligação com o índice', 8980: 'o índice aponta para uma página que falta', 8981: 'a próxima página do índice falta', 8988: 'registro com tamanho inválido'
};

function interpretarCompleta(saida, banco) {
  if (/^SOBROU\s*$/m.test(saida)) {
    throw new ErroUsuario(`A análise terminou, mas não consegui apagar o banco temporário "${banco}" do seu SQL Server. Pode apagá-lo pelo SSMS: ele é só uma cópia do backup. Depois, analise de novo.`);
  }
  const msgs = (t) => [...t.matchAll(/^MSG\|(\d*)\|(\d*)\|(.*)$/gm)].map(m => ({ numero: m[1], nivel: m[2], grave: +m[2] > 10, texto: m[3].trim() }));
  const [antes, depois] = saida.split(/^CHECKDB\s*$/m);
  if (depois === undefined) {
    if (!/^INSTANCIA\|/m.test(saida)) throw new ErroUsuario('A análise completa precisa do SQL Server instalado neste computador.');
    if (/^SEM_BACKUP_COMPLETO/m.test(saida)) throw new ErroUsuario('Este arquivo não tem um backup completo (é diferencial ou de log), então não dá para restaurar só com ele.');
    const graves = msgs(antes).filter(m => m.grave);
    const itens = graves.map(m => ({ msg: m.numero, nivel: m.nivel, objeto: '', linha: '', pagina: '', detalhe: m.texto }));
    if (graves.some(m => m.numero === '3257' || /insufficient free space/i.test(m.texto))) throw new ErroUsuario('Não há espaço no disco para restaurar o banco temporário.');
    if (graves.some(m => m.numero === '3169')) throw new ErroUsuario('O backup é de uma versão mais nova que o SQL Server deste computador. Faça a análise completa num SQL Server igual ou mais novo.');
    if (graves.some(m => m.numero === '262' || m.numero === '3110')) throw new ErroUsuario('O seu usuário do Windows não tem permissão para restaurar bancos neste SQL Server.');
    if (graves.some(m => ['823', '824', '3183', '3189', '3203', '3270', '3414', '3456', '3313'].includes(m.numero)) || /^ESTADO\|(SUSPECT|RECOVERY_PENDING)/m.test(antes)) {
      return resultado('corrompido', 'O SQL Server não conseguiu abrir o banco deste backup.', itens);
    }
    return resultado('inconclusivo', 'O SQL Server deste computador não conseguiu restaurar o backup.', itens);
  }
  const lista = msgs(depois.split(/^FIM_CHECKDB\s*$/m)[0]);
  const textos = lista.map(m => m.texto);
  const nomes = new Map(); // id -> nome da tabela, que só aparece em algumas mensagens
  for (const t of textos) {
    for (const m of t.matchAll(/(?:table|object) '([^']+)' \((?:object )?ID (\d+)\)/gi)) nomes.set(m[2], m[1].replace(/^dbo\./, ''));
  }
  const itens = [];
  const danificadas = new Set(); // tabelas em que só os dados (índice 0 ou 1) têm erro
  const comIndiceRuim = new Set();
  for (const m of lista.filter(x => x.grave)) {
    const linha = m.texto.match(/^(?:Data|Index) row \(([\d:]+)\)(?: with values \(.*?\)| identified by)? ?(?:\((.*?)\))?/i);
    if (linha && itens.length) { // detalha o erro anterior
      Object.assign(itens[itens.length - 1], { linha: linha[2] || '', pagina: linha[1] });
      continue;
    }
    const o = (m.texto.match(/Object ID (\d+)/i) || m.texto.match(/\bID (\d+)\)/) || [])[1];
    const indice = (m.texto.match(/index ID (\d+)/i) || [])[1];
    if (o && indice) (+indice <= 1 ? danificadas : comIndiceRuim).add(o);
    const p = m.texto.match(/page (?:ID )?\((\d+:\d+)\)(?:,? (?:row|slot) (\d+))?/i) || [];
    const noIndice = (m.texto.match(/in the index '([^']+)'/i) || [])[1];
    const item = {
      msg: m.numero, nivel: m.nivel, objeto: nomes.get(o) || (m.texto.match(/(?:table|object) '([^']+)'/i) || [])[1] || '',
      linha: '', pagina: p[1] ? p[1] + (p[2] ? `:${p[2]}` : '') : '',
      detalhe: (PROBLEMAS[m.numero] || m.texto) + (noIndice ? ` (${noIndice})` : '')
    };
    const { msg, objeto, pagina, detalhe } = item;
    if (!itens.some(i => i.msg === msg && i.objeto === objeto && i.pagina === pagina && i.detalhe === detalhe && msg !== '8951' && msg !== '8952')) itens.push(item);
  }
  const final = textos.map(t => t.match(/CHECKDB found (\d+) allocation errors and (\d+) consistency errors in database/i)).find(Boolean);
  const erros = final ? +final[1] + +final[2] : 0;
  const comum = {
    comando: `DBCC CHECKDB ([${nomeDoBanco(saida) || banco}]) WITH ALL_ERRORMSGS`,
    mensagens: lista.filter(m => m.grave || /CHECKDB|repair_/i.test(m.texto)).slice(0, 500).map(m => (m.grave ? { cabecalho: `Msg ${m.numero}, Level ${m.nivel}`, texto: m.texto } : { texto: m.texto }))
  };
  if (erros || itens.length) {
    const nivel = ((textos.join('\n').match(/repair_(allow_data_loss|rebuild)/i) || [])[0] || '').toUpperCase();
    const tabelas = [...new Set(itens.map(i => i.objeto).filter(Boolean))];
    const onde = tabelas.length ? ` na${tabelas.length > 1 ? 's tabelas' : ' tabela'} ${tabelas.slice(0, 5).join(', ')}` : '';
    const como = !nivel ? ' O SQL Server não tem conserto automático para este caso: use um backup anterior ao erro.'
      : nivel === 'REPAIR_REBUILD' ? ' Dá para consertar sem perder dados.'
        : ' Dá para consertar, mas as linhas da parte danificada podem se perder. Se houver um backup anterior ao erro, compare antes de decidir.';
    return {
      ...resultado('corrompido', `O SQL Server encontrou ${n(erros || itens.length)} erro(s)${onde}.${como}`, itens), ...comum,
      consertavel: !!nivel, nivel, objetos: [...danificadas].filter(o => !comIndiceRuim.has(o))
    };
  }
  if (!final || !/^FIM_CHECKDB\s*$/m.test(depois)) return resultado('inconclusivo', 'A verificação do SQL Server não chegou ao fim. Tente de novo.');
  return { ...resultado('ok', 'O SQL Server conferiu o banco inteiro (DBCC CHECKDB) e não achou erros.'), ...comum };
}
const nomeDoBanco = (saida) => (saida.match(/^BANCO\|(.+?)\s*$/m) || [])[1];

// O próprio SQL Server informa quanto falta (percent_complete). Como a conexão principal fica presa
// no comando, quem pergunta é uma segunda, só de leitura. Se ela falhar, a análise segue sem a %.
const VIGIA = `
$vazias = 0
$abertas = @()
foreach ($n in ($nomes | Select-Object -Unique)) {
  $s = if ($n -eq 'MSSQLSERVER') { '.' } else { '.\\' + $n }
  $c = New-Object System.Data.SqlClient.SqlConnection ('Data Source=' + $s + ';Initial Catalog=master;Integrated Security=True;Connect Timeout=10;Pooling=False;Application Name=MigradorVigia')
  try { $c.Open(); $abertas += $c } catch { }
}
while ($abertas.Count -and $vazias -lt 300) {
  $vazias++
  foreach ($c in $abertas) {
    try {
      $q = $c.CreateCommand(); $q.CommandTimeout = 10
      $q.CommandText = 'SELECT TOP 1 CAST(r.percent_complete AS int) FROM sys.dm_exec_requests r JOIN sys.dm_exec_sessions s ON s.session_id = r.session_id WHERE s.program_name = @p'
      [void]$q.Parameters.AddWithValue('@p', $env:MD_BANCO)
      $v = $q.ExecuteScalar()
      if ($null -ne $v) { $vazias = 0; Dizer ('PCT|' + $v) }
    } catch { }
  }
  Start-Sleep -Seconds 2
}
`;

async function usarSqlServer(ctx, etapa, total, env) {
  const banco = `MigradorDebug_${randomUUID().replace(/-/g, '')}`;
  const [preparo] = SCRIPT.split('#--');
  let passo = 0;
  let texto = 'Preparando...';
  let pct = null;
  const mostrar = () => etapa(texto, pct);
  const andar = (linha) => {
    const e = linha.match(/^ETAPA\|(.+)/);
    if (e) { passo++; texto = `Etapa ${Math.min(passo, total)} de ${total} · ${e[1].trim()}`; pct = null; mostrar(); }
    const p = linha.match(/^PCT\|(\d+)/);
    // O SQL Server zera a conta a cada fase interna: não deixa a barra voltar para trás.
    if (p && passo && +p[1] > 0 && +p[1] <= 100 && +p[1] > (pct || 0)) { pct = +p[1]; mostrar(); }
  };
  mostrar();
  const comum = { MD_ARQUIVO: ctx.arquivo, MD_BANCO: banco };
  let vigia = null;
  powershell(preparo + VIGIA, comum, andar, (p) => { vigia = p; }).catch(() => {});
  try {
    const { saida } = await powershell(preparo + COMPLETA, { ...comum, MD_NIVEL: '', MD_OBJETOS: '', MD_SAIDA: '', ...env }, andar);
    return { saida, banco };
  } finally { if (vigia) vigia.kill(); }
}

async function analisarCompleta(ctx, etapa) {
  const { saida, banco } = await usarSqlServer(ctx, etapa, 3);
  const r = interpretarCompleta(saida, banco);
  // O DBCC só diz a página. As páginas vizinhas dizem que linhas da tabela estão nela.
  const semLinha = r.itens.filter(i => i.pagina && !i.linha);
  if (semLinha.length) {
    const daPagina = (i) => i.pagina.split(':').slice(0, 2).join(':');
    const { linhas } = await lerBackup(ctx.arquivo, etapa, [...new Set(semLinha.map(daPagina))]).catch(() => ({ linhas: {} }));
    for (const i of semLinha) { const l = linhas[daPagina(i)]; if (l) i.linha = faixa(l.coluna, l.de, l.ate); }
  }
  return r;
}

// Conserta uma cópia restaurada do backup e devolve um backup novo. O banco em uso não é tocado.
async function consertar(ctx, analise, { aceitaPerda }, etapa) {
  if (analise.nivel !== 'REPAIR_REBUILD' && !aceitaPerda) {
    return { precisaPerda: true, motivo: 'O SQL Server consegue consertar este banco, mas apaga o que não pode mais ser lido (REPAIR_ALLOW_DATA_LOSS). O app faz isso numa cópia, mostra as linhas que se perderam e entrega um backup novo. O seu arquivo e o banco em uso continuam como estão.' };
  }
  const pastaSaida = fs.mkdtempSync(path.join(ctx.pasta, 'saida-'));
  const arquivo = path.join(pastaSaida, 'consertado.bak');
  const { saida, banco } = await usarSqlServer(ctx, etapa, analise.nivel === 'REPAIR_REBUILD' ? 6 : 7, { MD_NIVEL: analise.nivel, MD_OBJETOS: (analise.objetos || []).join(','), MD_SAIDA: arquivo });
  return interpretarConserto(saida, banco, arquivo);
}

function interpretarConserto(saida, banco, arquivo) {
  const depois = interpretarCompleta(saida, banco);
  if (depois.situacao !== 'ok') throw new ErroUsuario('O conserto não resolveu: o banco ainda tem erros. Use um backup anterior ao erro.');
  if (!/^COPIA_OK\s*$/m.test(saida)) throw new ErroUsuario('O banco foi consertado, mas o SQL Server não conseguiu gravar o backup novo. Veja se há espaço no disco e tente de novo.');
  const contagem = (q) => new Map([...saida.matchAll(new RegExp(`^CONTA\\|${q}\\|(.+)\\|(\\d+)\\s*$`, 'gm'))].map(m => [m[1].replace(/^dbo\./, ''), Number(m[2])]));
  const itens = [
    ...[...saida.matchAll(/^PERDIDA\|(.+?)\|(.*)$/gm)].map(m => ({ objeto: m[1].replace(/^dbo\./, ''), linha: m[2].trim(), pagina: '', detalhe: 'linha perdida' })),
    ...[...saida.matchAll(/^ORFAO\|(.+?)\|(.*)$/gm)].map(m => ({ objeto: m[1].replace(/[[\]]/g, '').replace(/^dbo\./, ''), linha: m[2].trim().replace(/[[\]]/g, ''), pagina: '', detalhe: 'aponta para um cadastro que não existe' }))
  ];
  const r = comparar(contagem('A'), contagem('D'));
  if (r.situacao === 'ok' && itens.length) Object.assign(r, { situacao: 'avisos', resumo: 'O banco foi consertado, mas há linhas para conferir.' });
  return { ...r, itens: itens.slice(0, 700), mensagens: depois.mensagens, comando: '-- depois do conserto: DBCC CHECKDB sem erros. Linhas para conferir:', passou: true, arquivo };
}

module.exports = { nome: 'Backup do SQL Server', analisar, analisarCompleta, consertar, interpretarConserto, interpretar, interpretarLeitura, interpretarCompleta, scripts: { SCRIPT, COMPLETA, VIGIA } };
