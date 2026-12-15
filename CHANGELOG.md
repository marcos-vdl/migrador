# Histórico de versões

A partir da 1.2.0, cada commit no `main` que começa com "Atualização" gera uma versão automaticamente (1.2.1, 1.2.2, … 1.2.9, 1.3.0). As mudanças de cada uma ficam nas [releases do GitHub](https://github.com/marcos-vdl/migrador/releases).

## 1.3.4

- A coluna chave pode estar numa tabela de vínculo (ex: CODIGO → `produto_empresa.proCodigo`). O produto é achado pelo código lá; um novo recebe o próximo ID e a linha no vínculo.
- Coluna chave que se repete muito na planilha (ex: UN) para com uma mensagem clara, em vez de gerar um script que atualizaria os mesmos registros em toda linha.
- Script mais leve no SQL Server: os códigos não encontrados (fabricante, NCM...) são conferidos numa consulta só por bloco, que sai como resultado (grade), e cada linha ocupa menos linhas. Os blocos também fecham por tamanho (até ~300 mil caracteres), para o editor do banco não travar.
- "00 - Mercadoria para Revenda" numa coluna pequena: fica só o código ("00"), com um aviso por coluna em vez de um por linha.
- Script de consulta: entre duas colunas de código da outra tabela, fica a com mais códigos diferentes (NCM por `ncmCodigoNCM`, e não `ncmCodNaturezaReceita`). Também diz qual coluna é IDENTITY.
- Sugestão do mapeamento prefere a coluna da tabela principal (DESCRIÇÃO → `proDescricao`, e não a de uma tabela filha).

## 1.3.3

- Abas por tipo de cadastro: 👥 Clientes, 📦 Produtos, 💰 Contas e ⚙️ Outros. Cada aba lembra a última configuração (tabela, banco, modo, estrutura colada, outras tabelas, mapeamento escolhido, colunas desmarcadas e regras), mesmo depois de fechar o app. "Outros" funciona igual à tela de antes.
- Regras (tags) de cada aba, para ligar ou desligar:
  - Clientes: CPF/CNPJ só números (repõe o zero que o Excel tira), CEP só números, telefone só números, nome em maiúsculas.
  - Produtos: código de barras da planilha substitui o que o produto já tem, NCM e CEST completam zeros à esquerda, unidade em maiúsculas, descrição em maiúsculas.
  - Contas: CPF/CNPJ só números, valores sempre positivos.
- Nova transformação "absoluto" (tira o sinal de menos).
- Na busca do mapeamento, colunas desativadas (`zzz_...`) aparecem no fim da lista.
- "Apenas Inserir" passa a ser o modo padrão.
- "Criar do zero" com a estrutura colada (a tabela já existe no banco) pede confirmação antes de gerar o script, avisando que ele apaga a tabela e os dados.
- O script de "Criar do zero" avisa no cabeçalho que apaga a tabela.

## 1.3.2

- Coluna de código da outra tabela: basta a grande maioria dos valores ser número (amostra de 1.000 linhas), e colunas com "cript", "hash" ou "senha" no nome nunca entram. O NCM passa a ser buscado por `ncmCodigoNCM` mesmo com alguns códigos diferentes na tabela.
- Substituir no SQL Server: antes de apagar, confere se outras tabelas (ex: vendas) apontam para os registros. Se apontarem, para sem apagar nada e indica usar "Apenas inserir".
- Quando várias colunas começam igual (ex: Estoque → `proEstoqueAtual` e `proEstoqueMin`), o Migrador não escolhe sozinho e pede para escolher.

## 1.3.1

- Busca de ID que não acha o código (ou célula vazia) não apaga mais o valor que o cadastro já tem; em cadastro novo, fica vazio.
- Escolha da coluna de código na outra tabela: a com "cod" e só números (ex: `ncmCodigoNCM`, e não `ncmCodigoCript`); senão a de nome (ex: `fabNome`). Fabricante → `proFab` passa a funcionar.
- A sugestão reconhece a chave estrangeira também pelo nome da tabela (Fabricante → `fabricante`).
- Tabela filha (ex: `codBarras`): nova caixa "a planilha substitui os que o registro já tem", marcada por padrão. Troca o código antigo pelo da planilha, só quando a célula tem valor.

## 1.3.0

- O script de consulta (SQL Server e PostgreSQL) também traz as chaves estrangeiras da tabela. Ligar uma coluna a uma delas (ex: CEST → `proCestId`) já busca o ID pelo código na outra tabela (`proCEST.cesCodigo`, completando os zeros), sem configurar nada. Antes, o código ia direto e dava erro de chave estrangeira.
- O mapeamento oferece as colunas das tabelas de vínculo (ex: `produto_empresa → proVenda`) e das tabelas filhas pequenas (ex: `codBarras → cdbCodigo`). A sugestão automática prefere essas às colunas desativadas (`zzz_...`).
- Os valores gravados nessas tabelas usam o tipo real da coluna (ex: código "0" vai como texto).

## 1.2.9

- Texto maior que a coluna (ex: `varchar(1)`) é cortado com aviso, em vez de o banco recusar o script inteiro ("dados seriam truncados"). O script de consulta agora traz o tamanho das colunas.
- Mapeamento com busca: clique e veja todas as colunas, ou digite parte do nome para filtrar (ex: "ven" → `proVenda`).
- Tabelas de vínculo encontradas para uma tabela saem da lista ao colar o resultado de outra ou trocar o nome da tabela (antes, o `cliente_empresa` ficava ao migrar produtos).
- Tabela de vínculo precisa de outra coluna obrigatória além da chave (ex: `empId`): `codBarras` não entra mais sozinha.

## 1.2.8

- Script de consulta bem mais rápido: a busca das tabelas de vínculo para no primeiro registro sem vínculo e pula, pela contagem de linhas do banco, as tabelas menores.
- "Gravar também em outras tabelas" fica logo abaixo do resultado colado do script de consulta.

## 1.2.7

- O script de consulta (SQL Server e PostgreSQL) também encontra as tabelas de vínculo: as que apontam para a tabela de destino e em que todo registro tem uma linha (ex: `cliente_empresa`). Ao colar o resultado, elas entram sozinhas em "Gravar também em outras tabelas", com o valor fixo mais usado (ex: `empId=1`).

## 1.2.6

- Nova área "Gravar também em outras tabelas (para cada linha)": tabela, coluna de vínculo e valores fixos. Ex: `cliente_empresa`, `cliId`, `empId=1` cria o vínculo de cada cliente com a empresa, sem duplicar.
- Com valor fixo, colunas mapeadas para a mesma tabela entram no mesmo registro e são atualizadas em vez de duplicar (ex: preço em `produto_empresa` com `empId=1`).

## 1.2.5

- Formato dos números em tags e "desfazer tudo se uma linha der erro" numa caixa de marcar.
- Corrigido: o botão "Copiar" falhava no app instalado.
- Coluna que não existe na tabela de destino (pela estrutura colada) fica fora do script, com aviso. Antes, derrubava o script inteiro no SQL Server.
- Mapeamento pré-seleciona também nomes parecidos (`Fone` → `cliFone`) e permite "não levar esta coluna".
- Nova opção no mapeamento: buscar o ID em outra tabela pelo código (ex: CEST → `proCestId`), com aviso no banco quando não acha.
- Nova opção no mapeamento: gravar a coluna em outra tabela ligada pela chave (ex: código de barras em `codBarras`), sem duplicar. Com tabela extra, cada linha entra inteira ou não entra.

## 1.2.0

### Atualização automática
- O app verifica a última release no GitHub ao abrir e a cada 24h, e pergunta se quer atualizar.
- Download com barra de progresso, conferência do hash SHA-512 e reinício já na versão nova.
- Link "Verificar atualizações" no rodapé.

### Segurança
- Nomes de colunas vindos da planilha não entram mais na tela como HTML. Um cabeçalho malicioso não executa código.
- Links externos só abrem se forem `https://`. A janela não navega para fora do app.
- O servidor interno escuta só em `127.0.0.1`: ninguém na rede acessa, e o Firewall do Windows não pede permissão.
- Nomes de tabelas e colunas são escapados no SQL (`]` → `]]`, `"` → `""`, crase → crase dupla).
- Content-Security-Policy na página, sandbox no Electron, uma instância só do app.
- Dependências atualizadas: SheetJS 0.20.3, Electron 45, Express 5, Multer 2.
- Limite de 50 MB por arquivo e só `.xlsx`, `.xls` e `.csv`.

### Dados
- Números em texto são lidos de forma estrita: `0x1A` e `12E4` continuam texto, e `1.234,56` vira `1234.56`.
- Opção de formato dos números: brasileiro (1.234,56) ou americano (1,234.56).
- Datas em texto (`25/12/2024`) viram data quando a coluna é de data, sem ambiguidade de idioma no SQL Server.
- Verdadeiro/falso (`sim`, `não`, `true`, `1`) em colunas `bit`/`boolean`.
- Valor que não pode ser convertido vira `NULL` **com aviso** na tela, mostrando linha, coluna e motivo.
- Zeros à esquerda formatados no Excel (ex: NCM `00000000`) são preservados.
- CSV em ANSI (padrão do Excel no Brasil) com os acentos corretos; datas do CSV não são mais lidas no formato americano.
- Escolha da aba da planilha.
- Cabeçalhos vazios ou repetidos viram nomes válidos.

### Script SQL
- `schema.tabela` funciona (`dbo.produto` → `[dbo].[produto]`).
- "Criar do zero": cria chave primária na coluna chave, `DECIMAL` com as casas decimais reais, `BIGINT` quando precisa e `NVARCHAR` no SQL Server.
- "Substituir": usa `DELETE` só na tabela escolhida (antes desligava as chaves estrangeiras do banco inteiro) e é sempre tudo ou nada.
- Nova opção "Se uma linha der erro": pular a linha (TRY/CATCH no SQL Server, bloco `DO` no PostgreSQL) ou desfazer tudo (transação).
- `IDENTITY_INSERT` só é ligado quando a coluna IDENTITY está entre as inseridas.
- Script de consulta do SQL Server compatível com versões anteriores ao 2017.

### Projeto
- Testes automatizados (unitários, servidor e integração com PostgreSQL) e GitHub Actions.
- Release automática com o instalador do Windows ao criar uma tag.
- Licença MIT.

## 1.0.0
- Primeira versão.
