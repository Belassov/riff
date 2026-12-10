/** Namespace `whatsnew`. */
export const whatsnew = {
  title: 'Novidades',
  hint: 'Esta lista fica sempre disponível em Configurações → Sobre.',
  ok: 'Entendi',
  openItem: 'Abrir: {title}',
  cmd: {
    open: 'Novidades do Riff',
    openKw: 'atualização mudanças changelog notícias versão notas da versão update news release notes',
  },
  v050: {
    date: "10 de dezembro de 2026",
    items: {
      browse: { title: "Gêneros e pastas na biblioteca", text: "Navegue por Álbuns, Gêneros ou Pastas, inverta a ordenação, filtre artistas e toque os resultados filtrados." },
      tableTools: { title: "Tabela de faixas mais completa", text: "Filtre com is:loved, is:hires, codec: ou year:, ative colunas de Formato/Reproduções/Adicionado e use Shift+clique para ordenação secundária." },
      outputSwitch: { title: "Troca de saída em tempo real", text: "A lista de dispositivos atualiza sozinha ao conectar um DAC ou fone; clique direito no selo de formato troca o dispositivo ou modo." },
      palettePickers: { title: "Seletores em dois passos no Ctrl+K", text: "Temas, presets de EQ, saídas de áudio, ordenação e temporizador agora ficam em seletores limpos no Ctrl+K." },
      customEq: { title: "EQ personalizado e fim do álbum", text: "Salve seus próprios presets de EQ e pare a reprodução ao final do álbum atual ou após um tempo personalizado." },
      queueMini: { title: "Fila, mini player e importação", text: "Seleção múltipla e busca na fila, barra clicável no modo faixa, busca nos controles do Windows e importação de .m3u/.m3u8." },
    },
  },
  v042: {
    date: "29 de novembro de 2026",
    items: {
      safeVolume: { title: "Sem sustos com o volume a 100 %", text: "O botão «Corrigir o volume» da saída bit-perfect agora pede confirmação e lembra você de abaixar o volume do amplificador." },
      queueSafe: { title: "A fila mantém suas alterações", text: "Ao adicionar ou remover faixas durante a troca de música, as faixas adicionadas ficam na fila e as que já tocaram não voltam." },
      palette: { title: "Busca mais clara", text: "A busca com Ctrl+K destaca as letras correspondentes e distingue álbuns com o mesmo nome pela edição e pelo ano." },
      honest: { title: "O Riff avisa quando algo falha", text: "Se não der para salvar uma configuração, o Riff avisa e oferece a opção de tentar de novo. Os resultados anteriores aparecem identificados." },
    },
  },
  v041: {
    date: "29 de novembro de 2026",
    items: {
      queueRoom: { title: "Mais espaço para a fila", text: "A capa no painel direito pode ser grande, pequena ou ficar oculta. A fila mostra a duração total e pode ser embaralhada." },
      miniStrip: { title: "Mini player em barra", text: "Uma barra compacta de 420×88 com capa, controles e ♥. Selecione-a em Aparência → Avançado." },
      fsSpectrum: { title: "Espectro uniforme em tela cheia", text: "Em tela cheia (F11), o espectro começa abaixo do título e mostra as mesmas bandas do painel direito." },
      cueNames: { title: "Títulos de arquivos CUE", text: "Os apóstrofos nos títulos não viram mais caracteres japoneses. Atualize a biblioteca uma vez para corrigir os títulos antigos." },
    },
  },
  v040: {
    date: "29 de novembro de 2026",
    items: {
      love: { title: "♥ com uma tecla", text: "Pressione L para adicionar a faixa atual às Favoritas. O coração agora também aparece na barra do player e no mini player." },
      queueKeys: { title: "Q para a fila", text: "Q adiciona as faixas selecionadas à fila, Shift+Q toca essas faixas em seguida e Ctrl+C copia “Artista — Título”." },
      artist: { title: "Página do artista", text: "Toque as faixas em ordem normal ou aleatória, adicione-as à fila ou ouça a rádio do artista. Para abrir a página, clique no nome do artista no player." },
      albums: { title: "Grade de álbuns", text: "Em Aparência, escolha capas pequenas, médias ou grandes e a ordem dos álbuns." },
      recent: { title: "Tocadas recentemente", text: "Uma playlist inteligente pronta com o que tocou nos últimos 30 dias. Use o «+» na lista de playlists." },
      quiet: { title: "Menos uso de CPU em segundo plano", text: "Minimizado ou na bandeja, o Riff quase não usa o processador. O timer de sono continua funcionando." },
    },
  },
  v030: {
    date: "29 de novembro de 2026",
    items: {
      languages: { title: "Nove idiomas", text: "English, Русский, Українська, Deutsch, Español, Français, Português, 中文, 日本語. O Riff segue o idioma do sistema; mude em Configurações → Sistema." },
      liveBg: { title: "Fundo vivo em tela cheia", text: "No modo F11, as cores da capa se movem com a música e reagem ao grave e à batida." },
      fsControls: { title: "Mais controle em tela cheia", text: "Volume (também pela roda do mouse e ↑ ↓), ♥ e «Adicionar à playlist» sem sair da tela cheia." },
      upNext: { title: "A seguir no aleatório", text: "Com o aleatório ligado, a fila mostra as próximas cinco faixas, e são exatamente elas que tocam." },
      pulse: { title: "Pulso da onda mais nítido", text: "As barras perto da posição pulam com a música como o espectro, e a batida chega na hora." },
    },
  },
  v020: {
    date: '28 de novembro de 2026',
    items: {
      styles: { title: 'Cinco novos temas', text: 'Swiss, Phantom, Vinyl, Midnight e Mono — cada um nas versões escura e clara.' },
      headphones: { title: 'Correção dos fones', text: 'Perfis do AutoEQ para o seu modelo, com o DT 770 PRO integrado. Comparação A/B — Ctrl B. O crossfeed também está lá.' },
      autoEq: { title: 'Auto-EQ por álbum', text: 'O Riff equilibra o balanço tonal de cada álbum; a intensidade e as exceções são ajustáveis.' },
      radio: { title: 'Rádio da faixa', text: 'Menu da faixa → Rádio da faixa: 50 faixas parecidas da sua biblioteca. Ele também pode continuar uma playlist sozinho quando ela termina.' },
      smart: { title: 'Playlists inteligentes', text: 'Criadas a partir de regras: formato, ano, reproduções, ♥ — e se atualizam sozinhas. Use o «+» na lista de playlists.' },
      stats: { title: 'Estatísticas de audição', text: 'Top de artistas, álbuns e faixas, tempo ouvido e sequências. O link fica no fim da lista de playlists.' },
      fullscreen: { title: 'Tocando agora — tela cheia', text: 'Capa grande, espectro e forma de onda. F11 ou clique duplo na capa.' },
      mini: { title: 'Novo mini player', text: 'Capa, espectro, forma de onda e A seguir em uma janela sempre visível.' },
      live: { title: 'Aparência viva', text: 'A forma de onda pulsa no ritmo, o destaque vem da capa e as animações são rápidas. Tudo pode ser ajustado em Aparência.' },
      system: { title: 'Bandeja e atalhos globais', text: 'Fechar para a bandeja, atalhos que funcionam em qualquer aplicativo, botões e progresso na barra de tarefas, início com o Windows — tudo opcional.' },
      sleep: { title: 'Timer de sono', text: 'Faz um fade-out suave e pausa: Configurações → Som, ou botão direito no tempo.' },
      library: { title: 'Biblioteca', text: 'O volume (ReplayGain) é medido para todas as faixas; há um localizador de duplicatas e de arquivos ausentes.' },
    },
  },
};
