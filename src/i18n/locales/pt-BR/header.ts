/** Namespace `header`. */
import { p } from '../../types';

export const header = {
  tabs: {
    label: 'Seções',
    playlists: 'Playlists',
    playlistsTip: 'Playlists (Ctrl 1)',
    library: 'Biblioteca',
    libraryTip: 'Biblioteca (Ctrl 2) · de novo — todos os álbuns',
  },
  search: {
    tip: 'Pesquisar faixas, álbuns e comandos (Ctrl K)',
    short: 'Pesquisar',
    full: 'Pesquisar faixas, álbuns e comandos',
  },
  btn: {
    eq: 'Equalizador (Ctrl E)',
    layout: 'Aparência: estilo, tema, painéis (Ctrl Shift L)',
    mini: 'Mini player (Ctrl M)',
    settings: 'Configurações (Ctrl ,)',
  },
  scan: {
    walking: 'Procurando arquivos',
    reading: 'Lendo tags',
    covers: 'Capas',
  },
  toast: {
    ready: p({ one: 'Biblioteca pronta: {n} faixa', many: 'Biblioteca pronta: {n} faixas', other: 'Biblioteca pronta: {n} faixas' }),
    grew: p({ one: 'Biblioteca atualizada: +{n} faixa · {total} no total', many: 'Biblioteca atualizada: +{n} faixas · {total} no total', other: 'Biblioteca atualizada: +{n} faixas · {total} no total' }),
    shrank: p({ one: 'Biblioteca atualizada: −{n} faixa · {total} no total', many: 'Biblioteca atualizada: −{n} faixas · {total} no total', other: 'Biblioteca atualizada: −{n} faixas · {total} no total' }),
    folderEmpty: 'Nenhuma música encontrada nesta pasta',
    unchanged: 'A biblioteca está em dia — nada mudou',
    headphones: 'Ouvindo com fones? O Riff pode equilibrar o som deles',
  },
};
