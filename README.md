# 💾 Migrador de Planilhas para SQL

[![Testes](https://github.com/marcos-vdl/migrador/actions/workflows/testes.yml/badge.svg)](https://github.com/marcos-vdl/migrador/actions/workflows/testes.yml)
[![Release](https://img.shields.io/github/v/release/marcos-vdl/migrador)](https://github.com/marcos-vdl/migrador/releases/latest)
[![Licença MIT](https://img.shields.io/badge/licen%C3%A7a-MIT-green)](LICENSE)

Aplicativo desktop que transforma planilhas Excel/CSV em scripts SQL prontos para migrar dados para **SQL Server**, **MySQL/MariaDB** ou **PostgreSQL**, sem escrever um `INSERT` na mão.

> Nasceu de um problema real: o migrador que eu usava no trabalho falhou e a migração inteira teve que ser feita à mão, com scripts. Em vez de repetir isso, automatizei.

| Planilha e colunas | Mapeamento | Resultado com avisos |
|---|---|---|
| ![Planilha e colunas](image.png) | ![Mapeamento de colunas](image-1.png) | ![Resultado com avisos](image-2.png) |

## ⬇️ Baixar

**[Baixar o instalador para Windows](https://github.com/marcos-vdl/migrador/releases/latest/download/Migrador-de-Planilhas-SQL-Setup.exe)**: o link sempre baixa a versão mais nova. Quem instala não precisa de Node.js. As notas de cada versão ficam nas [releases](https://github.com/marcos-vdl/migrador/releases).

> **"O Windows protegeu o computador"?** O instalador ainda não tem assinatura digital paga, então o SmartScreen avisa na primeira vez. Clique em **Mais informações → Executar assim mesmo**. O código é aberto e o instalador é gerado pelo GitHub Actions a partir deste repositório.
>
> **Tinha a versão 1.0?** Desinstale-a antes. A 1.2 tem um identificador novo e seria instalada ao lado da antiga.

## ✨ O que ele faz

- 📤 Lê `.xlsx`, `.xls` e `.csv` (inclusive CSV em ANSI do Excel brasileiro), com **escolha da aba**
- 🗂️ **Abas por tipo de cadastro** (Clientes, Produtos, Contas, Outros): cada uma lembra a última configuração e tem regras para ligar ou desligar (ex: CPF/CNPJ e CEP só números, código de barras substitui o antigo, NCM/CEST com zeros à esquerda)
- 🎯 Você escolhe as colunas e a **coluna chave**
- 🔗 **Mapeia colunas** com nomes diferentes no banco (ex: `Id` → `cliId`), já sugerindo nomes parecidos (`Fone` → `cliFone`)
- 🔎 Gera um **script de consulta** para descobrir os tipos reais da tabela de destino, sem precisar conectar no banco. Com a estrutura colada, **coluna que não existe no banco fica fora do script**, com aviso (no SQL Server ela derrubaria o script inteiro)
- 🧷 No mapeamento, uma coluna também pode:
  - **buscar o ID em outra tabela** pelo código (ex: CEST `0100100` → `proCestId`); se não achar, grava vazio e o banco avisa a linha. Com o script de consulta, ligar a coluna a uma chave estrangeira já faz essa busca sozinho
  - **ser gravada em outra tabela**, ligada pela chave (ex: código de barras em `codBarras`); vários valores na célula separados por `;` viram vários registros, e rodar de novo não duplica
- 🔑 A **coluna chave** pode estar numa tabela de vínculo (ex: código do produto em `produto_empresa`): o registro é achado por ela, e um novo ganha o próximo ID
- 🔗 **Gravar também em outras tabelas para cada linha**, com valores fixos (ex: `cliente_empresa` com `cliId` e `empId=1`), sem duplicar. No SQL Server e no PostgreSQL o script de consulta já encontra essas tabelas sozinho
- ⚙️ Três modos:
  - **Criar do zero**: cria a tabela (com chave primária e os tipos certos) e insere tudo
  - **Apenas inserir**: UPSERT, atualiza o que existe e insere o que é novo
  - **Substituir dados**: apaga os dados atuais e insere os da planilha, tudo ou nada
- 🧯 **Se uma linha der erro**, você escolhe:
  - **Pular a linha e continuar**: no SQL Server cada linha fica num `TRY/CATCH`, e no PostgreSQL num bloco `DO`. O motivo do erro aparece nas mensagens do banco, com o número da linha da planilha.
  - **Desfazer tudo**: o script roda numa transação, e se algo falhar nada é gravado.
- 🧠 **Converte os dados sem estragar:**
  - códigos com zero à esquerda (NCM, CEST, código de barras) continuam texto, inclusive quando o zero vem do formato da célula no Excel
  - números no formato brasileiro (`1.234,56`) ou americano (`1,234.56`)
  - `0x1A` e `12E4` não viram número por engano
  - datas `25/12/2024` viram data sem ambiguidade de idioma
  - `sim/não`, `true/false` e `1/0` em colunas `bit`/`boolean`
- ⚠️ **Nada some em silêncio:** valor que não dá para converter vai como `NULL` e aparece numa lista com linha, coluna e motivo
- 📦 Scripts grandes divididos em blocos de 500 linhas para copiar, ou o script completo em `.sql`
- 🔄 **Atualização automática:** ao abrir (e a cada 24h aberto), o app consulta a última release no GitHub. Se houver versão nova, pergunta se quer atualizar, baixa, confere o hash do instalador e reinicia já atualizado. Também tem o link "Verificar atualizações" no rodapé.
- 🎨 Interface retrô inspirada no **Windows 98**

## 🛡️ Segurança

- O servidor interno escuta só em `127.0.0.1`: nada fica exposto na rede.
- Nomes de tabelas e colunas são escapados no SQL; um cabeçalho como `id]; DROP TABLE x;--` vira só um nome de coluna.
- Conteúdo da planilha nunca entra na tela como HTML, e a página tem Content-Security-Policy.
- Electron com `contextIsolation`, `sandbox`, sem `nodeIntegration`, links externos só em `https://` e uma instância só do app.

## 🛠️ Tecnologias

Node.js, Express, [SheetJS](https://sheetjs.com/), Multer, Electron e electron-builder. A tela é HTML, CSS e JavaScript puro.

## 🚀 Rodando a partir do código

```bash
npm install
npm start      # versão web em http://127.0.0.1:3000
npm run dev    # app desktop (Electron)
npm test       # testes automatizados
```

Para ver a janela de atualização sem publicar nada (simulação):

```bash
MIGRADOR_SIMULAR_ATUALIZACAO=1 npm run dev          # Linux/macOS
$env:MIGRADOR_SIMULAR_ATUALIZACAO=1; npm run dev    # PowerShell no Windows
```

Para rodar também os testes de integração num PostgreSQL de verdade:

```bash
MIGRADOR_PG_URL=postgres://usuario:senha@localhost:5432/banco_de_teste npm test
```

## 📦 Gerando o instalador

```bash
npm run build   # gera o instalador em dist/
```

### Versões automáticas

**Só vira versão o commit cuja mensagem começa com `Atualização`.** O número sobe sozinho:

```bash
git commit -m "Atualização: corrige leitura de datas no CSV"   # vira versão (ex: 1.2.1)
git commit -m "ajusta README"                                  # não vira versão
```

```
1.2.0 → 1.2.1 → ... → 1.2.9 → 1.3.0 → 1.3.1 → ...
```

- No push, o GitHub Actions calcula o número (`scripts/versao.js`), roda os testes, gera o instalador e publica a release.
- As **mensagens dos commits** desde a última versão (sem o "Atualização:") viram as notas que aparecem na janela de atualização do app.
- Commits sem o prefixo entram na próxima versão, mas sozinhos não geram release.
- Também vale `atualização` minúsculo e `Atualizacao` sem acento.
- Para dar um salto grande (ex: `2.0.0`), mude `"version"` no `package.json` para `2.0.0` e faça um commit de atualização.

Para ver qual seria a próxima versão e as notas:

```bash
node scripts/versao.js
node scripts/versao.js --notas
```

## 📁 Estrutura

```
migrador/
├── main.js              # Electron: janelas, splash, segurança
├── preload.js           # ponte mínima entre a tela e o Electron (janela e atualização)
├── atualizacao.js       # atualização automática pelas releases do GitHub
├── server.js            # API local (Express): leitura da planilha e geração do SQL
├── src/
│   ├── gerador.js       # regras de conversão e montagem do script (sem dependências)
│   ├── planilha.js      # leitura de .xlsx, .xls e .csv
│   ├── notas.js         # notas da release em texto simples
│   └── erros.js
├── public/
│   ├── index.html       # tela
│   ├── app.js           # lógica da tela
│   └── splash.html
├── scripts/versao.js    # cálculo automático da versão pelos commits
├── test/                # testes (node:test)
└── .github/workflows/   # testes e release automáticos
```

## 👤 Autor

**Marcos Dutra**, desenvolvedor full stack (C# .NET, PostgreSQL, Flutter), com vivência em ERP e módulos fiscais (NF-e, NFC-e, NFS-e, CT-e).

🔗 [devmarcosdutra.netlify.app](https://devmarcosdutra.netlify.app) · [LinkedIn](https://www.linkedin.com/in/marcosvdlima)

## 📄 Licença

[MIT](LICENSE): pode usar, estudar e adaptar.
