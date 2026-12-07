// Atualização automática pelas releases do GitHub (electron-updater).
//
// Como funciona:
//  - Ao abrir o app (e depois a cada 24h com ele aberto), consulta a última release
//    de github.com/marcos-vdl/migrador.
//  - Se houver versão nova, a tela mostra uma janela perguntando se quer atualizar.
//  - "Sim" baixa o instalador (o electron-updater confere o hash SHA-512 publicado na release),
//    e ao terminar o app pergunta se pode reiniciar para instalar.
//  - "Depois" no fim do download: instala sozinho quando o app for fechado.
//
// Em desenvolvimento (npm run dev) não verifica nada. Para testar a janela sem publicar
// uma release, rode com MIGRADOR_SIMULAR_ATUALIZACAO=1.
const { app, ipcMain } = require('electron');
const { EventEmitter } = require('events');
const { notasEmTexto } = require('./src/notas');

const UM_DIA_MS = 24 * 60 * 60 * 1000;
const ESPERA_INICIAL_MS = 8000;

// Imitação do electron-updater, só para ver as janelas funcionando em desenvolvimento.
function criarSimulador() {
  const sim = new EventEmitter();
  sim.checkForUpdates = async () => {
    setTimeout(() => sim.emit('update-available', { version: '9.9.9', releaseNotes: '<ul><li>Simulação de atualização</li><li>Nada será instalado</li></ul>' }), 800);
  };
  sim.downloadUpdate = async () => {
    let p = 0;
    const t = setInterval(() => {
      p += 20;
      sim.emit('download-progress', { percent: p });
      if (p >= 100) { clearInterval(t); sim.emit('update-downloaded', { version: '9.9.9' }); }
    }, 400);
  };
  sim.quitAndInstall = () => console.log('[simulação] aqui o app fecharia e instalaria a versão nova');
  return sim;
}

function configurarAtualizacoes(obterJanela) {
  const simular = !app.isPackaged && process.env.MIGRADOR_SIMULAR_ATUALIZACAO === '1';
  if (!app.isPackaged && !simular) {
    ipcMain.on('atualizacao-verificar', (e) => e.sender.send('atualizacao', {
      estado: 'erro', mensagem: 'A verificação de atualizações só funciona no app instalado.'
    }));
    return;
  }

  let atualizador;
  if (simular) {
    atualizador = criarSimulador();
  } else {
    atualizador = require('electron-updater').autoUpdater;
    atualizador.autoDownload = false; // só baixa se a pessoa disser "Sim"
    atualizador.autoInstallOnAppQuit = true;
  }

  let manual = false;
  let baixando = false;
  let pronto = false;

  const enviar = (dados) => {
    const janela = obterJanela();
    if (janela && !janela.isDestroyed()) janela.webContents.send('atualizacao', dados);
  };
  const daJanela = (e) => {
    const janela = obterJanela();
    return janela && e.sender === janela.webContents;
  };

  atualizador.on('update-available', (info) => {
    enviar({ estado: 'disponivel', versao: info.version, notas: notasEmTexto(info.releaseNotes) });
  });
  atualizador.on('update-not-available', () => {
    if (manual) enviar({ estado: 'atualizado', versao: app.getVersion() });
    manual = false;
  });
  atualizador.on('download-progress', (p) => {
    enviar({ estado: 'baixando', porcentagem: Math.min(100, Math.round(p.percent || 0)) });
  });
  atualizador.on('update-downloaded', (info) => {
    baixando = false;
    pronto = true;
    enviar({ estado: 'pronto', versao: info.version });
  });
  atualizador.on('error', (err) => {
    // Verificação automática sem internet: fica quieto. Só incomoda se a pessoa pediu ou estava baixando.
    if (manual || baixando) {
      enviar({ estado: 'erro', mensagem: 'Não foi possível atualizar agora. Confira a internet e tente de novo mais tarde.' });
    }
    console.error('[atualização]', err && err.message);
    manual = false;
    baixando = false;
  });

  const verificar = () => {
    if (baixando || pronto) return;
    atualizador.checkForUpdates().catch(() => { /* tratado no evento "error" */ });
  };

  ipcMain.on('atualizacao-verificar', (e) => {
    if (!daJanela(e)) return;
    if (pronto) { enviar({ estado: 'pronto' }); return; }
    manual = true;
    verificar();
  });
  ipcMain.on('atualizacao-baixar', (e) => {
    if (!daJanela(e) || baixando || pronto) return;
    baixando = true;
    enviar({ estado: 'baixando', porcentagem: 0 });
    atualizador.downloadUpdate().catch(() => { /* tratado no evento "error" */ });
  });
  ipcMain.on('atualizacao-instalar', (e) => {
    if (!daJanela(e) || !pronto) return;
    // true, true: instala sem abrir o assistente e abre o app de novo na versão nova.
    setImmediate(() => atualizador.quitAndInstall(true, true));
  });

  setTimeout(verificar, ESPERA_INICIAL_MS);
  setInterval(verificar, UM_DIA_MS);
}

module.exports = { configurarAtualizacoes };
