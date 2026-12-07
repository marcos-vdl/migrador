// Erro causado pelo que o usuário enviou (planilha, nome de tabela, opções).
// O servidor mostra a mensagem dele na tela; qualquer outro erro vira uma mensagem genérica.
class ErroUsuario extends Error {
  constructor(mensagem) {
    super(mensagem);
    this.name = 'ErroUsuario';
    this.status = 400;
  }
}

module.exports = { ErroUsuario };
