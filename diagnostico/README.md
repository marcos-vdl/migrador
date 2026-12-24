# Debug (diagnóstico de banco)

Aba do Migrador que diz se um backup ou banco está corrompido. A pessoa envia o arquivo e vê o resultado. Tudo fica nesta pasta.

O app trabalha numa cópia temporária, que é apagada no fim. O arquivo original não é alterado, e o app não conecta no banco de ninguém.

| Arquivo | Como verifica | Precisa ter instalado | Conserta |
|---|---|---|---|
| SQLite (`.db`) | `integrity_check` | nada | sim |
| Firebird (`.fdb`) | `gfix` | Firebird | sim |
| Backup Firebird (`.fbk`) | restaura num banco temporário | Firebird | não |
| Backup MySQL/PostgreSQL (`.sql`, `.sql.gz`) | chegou até o fim? tem pedaço apagado? | nada | não |
| Backup PostgreSQL (`.dump`, `.backup`) | `pg_restore` lê o arquivo inteiro | PostgreSQL | não |
| Backup SQL Server (`.bak` ou outra extensão) | lê o arquivo e recalcula o código de cada página | nada | sim, com o SQL Server local |

## SQL Server

O app lê backups comuns e compactados, sem precisar do SQL Server. Confere em cada página:

- o código de conferência (`CHECKSUM` ou `TORN_PAGE_DETECTION`), quando o banco guarda;
- a estrutura de cada registro, a ordem dos índices, as ligações entre páginas e a quantidade de registros de cada índice, comparada com a da tabela.

Mostra a tabela, o código do registro (ou o dos vizinhos) e a página. Sem código de conferência, um valor trocado dentro de um campo não aparece.

**Análise completa** (opcional): restaura num banco temporário `MigradorDebug_...` do SQL Server local, roda o `DBCC CHECKDB` e apaga só esse banco.

**Consertar** (depois da análise completa): faz o conserto indicado pelo SQL Server (`REPAIR_REBUILD` ou `REPAIR_ALLOW_DATA_LOSS`) numa cópia temporária, confere de novo, lista as linhas perdidas e entrega um backup novo. O banco em uso não é tocado.

O arquivo consertado vai para a pasta Downloads, com o nome provisório `.gravando` até terminar.

O conserto gera um arquivo novo. Se for preciso perder registros, o app avisa e pede confirmação antes.

## Arquivos

- `index.js`: rotas em `/diagnostico`, reconhecimento do tipo e cópia temporária
- `bancos/`: um arquivo por tipo
- `comparar.js`: contagem de registros antes e depois do conserto
- `tela/`: a aba
- `test/`: testes (`npm test`, precisa do Node 22.13 ou mais novo)

## Onde se liga ao Migrador

Uma linha no `server.js`, uma no `public/index.html` e, no `package.json`, a pasta no instalador e nos testes.
