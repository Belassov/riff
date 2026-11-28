import type { PartialMessages } from '../../types';
import type { header as En } from '../en/header';
import { pl } from './pl';

export const header: PartialMessages<typeof En> = {
  tabs: {
    label: 'Secciones',
    playlists: 'Listas',
    playlistsTip: 'Listas (Ctrl 1)',
    library: 'Biblioteca',
    libraryTip: 'Biblioteca (Ctrl 2) · otra vez: todos los álbumes',
  },
  search: {
    tip: 'Buscar pistas, álbumes, comandos (Ctrl K)',
    short: 'Buscar',
    full: 'Buscar pistas, álbumes, comandos',
  },
  btn: {
    eq: 'Ecualizador (Ctrl E)',
    layout: 'Apariencia: estilo, tema, paneles (Ctrl Shift L)',
    mini: 'Minirreproductor (Ctrl M)',
    settings: 'Ajustes (Ctrl ,)',
  },
  scan: {
    walking: 'Buscando archivos',
    reading: 'Leyendo etiquetas',
    covers: 'Carátulas',
  },
  toast: {
    ready: pl('Biblioteca lista: {n} pista', 'Biblioteca lista: {n} pistas'),
    grew: pl('Biblioteca actualizada: +{n} pista · {total} en total', 'Biblioteca actualizada: +{n} pistas · {total} en total'),
    shrank: pl('Biblioteca actualizada: −{n} pista · {total} en total', 'Biblioteca actualizada: −{n} pistas · {total} en total'),
    folderEmpty: 'No se encontró música en esta carpeta',
    unchanged: 'La biblioteca está al día: sin cambios',
    headphones: '¿Escuchas con auriculares? Riff puede igualar su sonido',
  },
};
