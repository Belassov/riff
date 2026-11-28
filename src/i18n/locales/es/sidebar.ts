import type { PartialMessages } from '../../types';
import type { sidebar as En } from '../en/sidebar';

export const sidebar: PartialMessages<typeof En> = {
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
  menu: { duplicate: 'Duplicar', freeze: 'Convertir en lista normal', snapshot: 'Guardar como lista normal' },
  copyName: '{name} (copia)',
  snapshotName: '{name} · {date}',
  dropNew: 'Nueva lista con {tracks}',
  toast: {
    duplicated: 'Copia creada: «{name}»',
    frozen: '«{name}» ahora es una lista normal · {tracks}',
    unfrozen: 'Las reglas de «{name}» han vuelto',
    snapshot: 'Guardada «{name}» · {tracks}',
    failed: 'No se pudo: {err}',
  },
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
