// Processo principal do Electron: cria as janelas e sobe o backend local.
const { app, BrowserWindow, shell, ipcMain, dialog, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const { iniciarServidor, HOST } = require('./server.js');
const { configurarAtualizacoes } = require('./atualizacao.js');

const PORTA_DESEJADA = Number(process.env.PORT) || 3000;
// Tempo mínimo da tela de abertura (em milissegundos). A barra de progresso enche nesse tempo.
const TEMPO_MINIMO_SPLASH_MS = 3000;

let janelaPrincipal = null;
let janelaSplash = null;
let enderecoApp = null;

// Só uma instância do app: abrir de novo traz a janela que já está aberta para a frente,
// em vez de subir um segundo servidor e uma segunda janela.
if (!app.requestSingleInstanceLock()) {
  console.log('O Migrador já está aberto. Feche-o antes, senão continua rodando o código antigo (taskkill /F /IM electron.exe).');
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!janelaPrincipal) return;
    if (janelaPrincipal.isMinimized()) janelaPrincipal.restore();
    janelaPrincipal.show();
    janelaPrincipal.focus();
  });
  app.whenReady().then(iniciar);
}

const opcoesSeguras = {
  nodeIntegration: false,
  contextIsolation: true,
  sandbox: true,
  webSecurity: true
};

// Links externos (ex: o do portfólio) abrem no navegador, e só se forem https.
// Qualquer outro protocolo (file://, ms-*, etc.) é ignorado.
function abrirExterno(url) {
  try {
    if (new URL(url).protocol === 'https:') shell.openExternal(url);
  } catch { /* URL inválida: ignora */ }
}

function protegerJanela(janela) {
  janela.webContents.setWindowOpenHandler(({ url }) => {
    abrirExterno(url);
    return { action: 'deny' };
  });
  // A janela nunca navega para fora do próprio app.
  janela.webContents.on('will-navigate', (evento, url) => {
    if (!enderecoApp || !url.startsWith(enderecoApp)) {
      evento.preventDefault();
      abrirExterno(url);
    }
  });
  // O app não pede câmera, microfone, localização, notificações...
  // Só a escrita na área de transferência é liberada (botões "Copiar").
  janela.webContents.session.setPermissionRequestHandler((wc, permissao, callback) => callback(permissao === 'clipboard-sanitized-write'));
  janela.webContents.session.setPermissionCheckHandler((wc, permissao) => permissao === 'clipboard-sanitized-write');
}

function criarSplash() {
  janelaSplash = new BrowserWindow({
    width: 380,
    height: 280,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    backgroundColor: '#008080',
    icon: path.join(__dirname, 'public', 'icon.ico'),
    webPreferences: opcoesSeguras
  });
  protegerJanela(janelaSplash);
  janelaSplash.loadFile(path.join(__dirname, 'public', 'splash.html'), {
    query: { versao: app.getVersion(), tempo: String(TEMPO_MINIMO_SPLASH_MS) }
  });
  janelaSplash.center();
  janelaSplash.setMenuBarVisibility(false);
}

// Os botões da barra estilo Windows 98 pedem minimizar/maximizar/fechar por IPC.
// Só aceitamos o pedido se ele vier da janela principal.
function registrarControlesDeJanela() {
  const daJanelaPrincipal = (evento) => janelaPrincipal && evento.sender === janelaPrincipal.webContents;
  ipcMain.on('janela-minimizar', (e) => { if (daJanelaPrincipal(e)) janelaPrincipal.minimize(); });
  ipcMain.on('janela-maximizar', (e) => {
    if (!daJanelaPrincipal(e)) return;
    if (janelaPrincipal.isMaximized()) janelaPrincipal.unmaximize();
    else janelaPrincipal.maximize();
  });
  ipcMain.on('janela-fechar', (e) => { if (daJanelaPrincipal(e)) janelaPrincipal.close(); });

  // Copiar pelo processo principal: funciona sempre, sem depender da permissão do navegador.
  ipcMain.handle('copiar-texto', (e, texto) => {
    if (!daJanelaPrincipal(e) || typeof texto !== 'string' || texto.length > 50 * 1024 * 1024) return false;
    clipboard.writeText(texto);
    return true;
  });

  // Configuração de cada aba (Clientes, Produtos...): fica num arquivo na pasta de dados do app,
  // então não se perde ao atualizar o Migrador nem se a porta do servidor mudar.
  const arquivoConfig = () => path.join(app.getPath('userData'), 'abas.json');
  ipcMain.handle('config-ler', (e) => {
    if (!daJanelaPrincipal(e)) return null;
    try { return JSON.parse(fs.readFileSync(arquivoConfig(), 'utf8')); } catch { return null; }
  });
  ipcMain.handle('config-salvar', (e, dados) => {
    if (!daJanelaPrincipal(e) || !dados || typeof dados !== 'object') return false;
    const texto = JSON.stringify(dados);
    if (texto.length > 5 * 1024 * 1024) return false;
    try {
      const temp = arquivoConfig() + '.tmp';
      fs.writeFileSync(temp, texto, 'utf8');
      fs.renameSync(temp, arquivoConfig()); // troca de uma vez: não deixa o arquivo pela metade
      return true;
    } catch { return false; }
  });
}

async function criarJanelaPrincipal(porta, inicioSplash) {
  enderecoApp = `http://${HOST}:${porta}/`;

  janelaPrincipal = new BrowserWindow({
    width: 900,
    height: 820,
    minWidth: 700,
    minHeight: 600,
    title: 'Migrador de Planilhas para SQL',
    backgroundColor: '#c0c0c0',
    icon: path.join(__dirname, 'public', 'icon.ico'),
    frame: false,
    show: false,
    webPreferences: { ...opcoesSeguras, preload: path.join(__dirname, 'preload.js') }
  });
  protegerJanela(janelaPrincipal);
  janelaPrincipal.setMenuBarVisibility(false);

  janelaPrincipal.once('ready-to-show', () => {
    const espera = Math.max(0, TEMPO_MINIMO_SPLASH_MS - (Date.now() - inicioSplash));
    setTimeout(() => {
      if (janelaSplash) { janelaSplash.close(); janelaSplash = null; }
      janelaPrincipal.show();
    }, espera);
  });
  janelaPrincipal.on('closed', () => { janelaPrincipal = null; });

  await janelaPrincipal.loadURL(enderecoApp);
}

let porta = null;

async function iniciar() {
  registrarControlesDeJanela();
  configurarAtualizacoes(() => janelaPrincipal);
  criarSplash();
  const inicioSplash = Date.now();

  try {
    ({ porta } = await iniciarServidor(PORTA_DESEJADA));
  } catch (err) {
    if (janelaSplash) janelaSplash.close();
    dialog.showErrorBox('Erro ao iniciar', `Não foi possível iniciar o servidor interno do app.\n\n${err.message}`);
    app.quit();
    return;
  }

  await criarJanelaPrincipal(porta, inicioSplash);
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// macOS: clicar no ícone do dock reabre a janela, reaproveitando o servidor que já está no ar.
app.on('activate', () => {
  if (!janelaPrincipal && porta) criarJanelaPrincipal(porta, Date.now() - TEMPO_MINIMO_SPLASH_MS);
});
