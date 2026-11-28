/** Namespace `startup` — the blocking startup error screen and the audio-engine bar. */
export const startup = {
  kicker: 'O Riff não iniciou',
  title: {
    database: 'Não foi possível abrir a biblioteca',
    dataDir: 'A pasta de dados não está disponível',
  },
  msg: {
    corrupt: 'O arquivo da biblioteca está danificado.',
    newerSchema: 'A biblioteca foi criada por uma versão mais recente do Riff — esta versão não consegue abri-la. Atualize o Riff.',
    locked: 'O arquivo da biblioteca está em uso por outro programa — talvez outro Riff já esteja aberto.',
    io: 'Sem acesso ao arquivo da biblioteca.',
    failed: 'Não foi possível abrir a biblioteca.',
    dataDir: 'Não é possível gravar na pasta de dados do Riff.',
  },
  hint: {
    database: 'Este arquivo guarda suas playlists, contagens de reprodução e ♥. Seus arquivos de música estão bem — o Riff nunca os altera.',
    dataDir: 'O Riff guarda suas configurações e a biblioteca nesta pasta, ao lado do programa. Verifique se ela não é somente leitura e se o disco está conectado.',
  },
  fact: {
    file: 'Arquivo',
    folder: 'Pasta',
    backup: 'Backup',
  },
  note: {
    retry: 'Ainda falha: o mesmo erro.',
    reset: 'Não foi possível iniciar com uma biblioteca nova.',
    restore: 'O backup também não pôde ser aberto.',
  },
  busy: {
    retry: 'Tentando…',
    reset: 'Criando…',
    restore: 'Restaurando…',
  },
  act: {
    openData: 'Abrir pasta de dados',
    restore: 'Restaurar do backup…',
    restoreShort: 'Restaurar do backup',
    reset: 'Começar com uma biblioteca nova…',
    resetShort: 'Começar com uma biblioteca nova',
  },
  confirm: {
    reset: 'O arquivo atual fica ao lado, com o nome {name} — você pode trazê-lo de volta. O Riff vai iniciar com uma biblioteca vazia: você precisará escolher suas pastas de músicas de novo, e as playlists e estatísticas recomeçam do zero.',
    restore: 'A biblioteca voltará ao estado do backup — o Riff o fez antes da última atualização do banco de dados. As playlists e estatísticas alteradas desde então não estão nele. O arquivo atual fica ao lado, com o nome {name}, e o backup também é mantido.',
    restoreDated: 'A biblioteca voltará ao estado do backup de {when} — o Riff o fez antes da última atualização do banco de dados. As playlists e estatísticas alteradas desde então não estão nele. O arquivo atual fica ao lado, com o nome {name}, e o backup também é mantido.',
  },
  os: {
    noAccess: 'O Windows não permite que o Riff grave aqui. Isso acontece quando o programa está em «Arquivos de Programas» ou em uma pasta somente leitura — mova o Riff para uma pasta sua ou conceda permissão de gravação.',
    notFound: 'A pasta não foi encontrada — o disco pode estar desconectado ou a pasta foi renomeada.',
    writeProtected: 'O disco está protegido contra gravação.',
    notReady: 'O disco não está pronto — o dispositivo parece estar desconectado.',
    inUse: 'O arquivo está em uso por outro programa. Feche-o (ou o segundo Riff) e tente de novo.',
    diskFull: 'Não há espaço livre no disco.',
    network: 'A pasta de rede não está disponível no momento.',
    badPath: 'O caminho da pasta é inválido ou longo demais.',
    fileInPlace: 'Há um arquivo com o mesmo nome onde a pasta deveria estar — renomeie ou remova-o.',
    diskErrors: 'O disco informa erros de leitura — ele pode estar danificado.',
    antivirus: 'Um antivírus ou a proteção do Windows está bloqueando o acesso.',
    locked: 'O arquivo não está disponível: está aberto ou bloqueado pelo sistema.',
  },
  engine: {
    down: 'O mecanismo de áudio parou',
    restart: 'Reiniciar',
    restarting: 'Reiniciando…',
    restarted: 'Mecanismo de áudio reiniciado',
    restartFailed: 'Não foi possível reiniciar o mecanismo de áudio',
    restartFailedWith: 'Não foi possível reiniciar o mecanismo de áudio: {error}',
  },
  cmd: {
    restartEngine: 'Reiniciar o mecanismo de áudio',
    restartEngineKw: 'som sem som não toca mecanismo reiniciar engine restart',
  },
};
