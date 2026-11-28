import type { sidebar as En } from '../en/sidebar';

export const sidebar: typeof En = {
  title: 'Listas',
  addTitle: 'Nueva lista (Ctrl N) o lista inteligente',
  createMenu: 'Crear',
  newPlaylist: 'Lista',
  newSmart: 'Lista inteligente…',
  listAria: 'Listas',
  empty: 'Las listas aparecerán cuando la biblioteca tenga música.',
  stats: 'Estadísticas',
  statsTitle: 'Estadísticas de reproducción',
  metaSmart: '{tracks} · inteligente',
  cmd: {
    moveUp: 'Subir la lista en el panel',
    moveDown: 'Bajar la lista en el panel',
    rename: 'Cambiar nombre de la lista',
    delete: 'Eliminar lista',
    deleteKey: 'Eliminar lista (en el panel de listas)',
    next: 'Lista siguiente',
    prev: 'Lista anterior',
    toTable: 'Ir a la lista de pistas',
  },
};
