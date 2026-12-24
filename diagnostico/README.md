# Diagnóstico

Aba do Migrador que diz se um backup ou banco está corrompido. A pessoa envia o arquivo e vê o resultado. Tudo fica nesta pasta.

O app trabalha numa cópia temporária, que é apagada no fim. O arquivo original não é alterado, e o app não conecta no banco de ninguém.

| Arquivo | Como verifica | Precisa ter instalado | Conserta |
|---|---|---|---|
| SQLite (`.db`) | `integrity_check` | nada | sim |
| Firebird (`.fdb`) | `gfix` | Firebird | sim |
| Backup Firebird (`.fbk`) | restaura num banco temporário | Firebird | não |
| Backup MySQL/PostgreSQL (`.sql`, `.sql.gz`) | chegou até o fim? tem pedaço apagado? | nada | não |
| Backup PostgreSQL (`.dump`, `.backup`) | `pg_restore` lê o arquivo inteiro | PostgreSQL | não |
| Backup SQL Server (`.bak`) | `RESTORE VERIFYONLY` | SQL Server (o Express serve) | não |

O conserto gera um arquivo novo. Se for preciso perder registros, o app avisa e pede confirmação antes.

## Arquivos

- `index.js`: rotas em `/diagnostico`, reconhecimento do tipo e cópia temporária
- `bancos/`: um arquivo por tipo
- `comparar.js`: contagem de registros antes e depois do conserto
- `tela/`: a aba
- `test/`: testes (`npm test`, precisa do Node 22.13 ou mais novo)

## Onde se liga ao Migrador

Uma linha no `server.js`, uma no `public/index.html` e, no `package.json`, a pasta no instalador e nos testes.
