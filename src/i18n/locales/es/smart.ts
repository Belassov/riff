import type { PartialMessages } from '../../types';
import type { smart as En } from '../en/smart';
import { pl } from './pl';

export const smart: PartialMessages<typeof En> = {
  title: { new: 'Lista inteligente', rules: 'Reglas de la lista' },
  name: 'Nombre',
  namePlaceholder: 'Por ejemplo: Sin escuchar',
  templates: 'Plantillas',
  tpl: { unheard: 'Sin escuchar: 0 reproducciones', unheardName: 'Sin escuchar', hires: 'Hi-Res', lovedYear: 'Favoritas de este año', recent: 'Escuchado hace poco: 30 días', recentName: 'Escuchado hace poco' },
  conditions: 'Condiciones',
  matchLabel: 'Cómo combinar las condiciones',
  matchAll: 'Todas las condiciones',
  matchAny: 'Cualquier condición',
  noConditionsHint: 'Sin condiciones, la lista contiene toda la biblioteca; útil para «50 pistas al azar».',
  addCondition: 'Condición',
  removeCondition: 'Quitar condición',
  fieldLabel: 'Campo',
  opLabel: 'Operador',
  valueLabel: 'Valor',
  order: 'Orden',
  sortLabel: 'Ordenar por',
  dirLabel: 'Dirección',
  dir: { asc: '↑ ascendente', desc: '↓ descendente' },
  reshuffle: 'Mezclar',
  reshuffleTitle: 'Nuevo orden aleatorio',
  limit: 'Límite',
  limitNone: 'sin límite',
  limitUnit: 'Unidad del límite',
  unit: { tracks: 'pistas', minutes: 'minutos' },
  value: {
    text: 'texto', number: 'número', from: 'desde', to: 'hasta', and: 'y',
    upper: 'Límite superior', daysLabel: 'Días', days: 'días',
  },
  preview: {
    matches: pl('pista coincide', 'pistas coinciden'),
    none: 'pistas: no coincide ninguna',
    incomplete: 'las condiciones incompletas se ignoran',
    more: '… y {n} más',
  },
  create: 'Crear',
  toast: {
    updated: 'Reglas de «{name}» actualizadas · {count}',
    created: 'Lista inteligente «{name}» creada · {count}',
    saveFailed: 'No se pudo guardar: {error}',
  },
  field: {
    title: 'Título', artist: 'Artista', albumArtist: 'Artista del álbum', album: 'Álbum', genre: 'Género', codec: 'Formato', path: 'Ruta del archivo',
    year: 'Año', duration: 'Duración, min', playCount: 'Reproducciones', bitDepth: 'Profundidad de bits, bits', sampleRate: 'Frecuencia de muestreo, kHz',
    lastPlayed: 'Última reproducción', added: 'Añadida', loved: 'Favorita', lossless: 'Sin pérdida', hires: 'Hi-Res',
  },
  op: {
    contains: 'contiene', notContains: 'no contiene', is: 'es', isNot: 'no es', startsWith: 'empieza por',
    gt: 'mayor que', lt: 'menor que', between: 'entre', inLast: 'en los últimos', notInLast: 'no en los últimos', true: 'sí', false: 'no',
  },
  sort: {
    library: 'Como en la biblioteca',
    artist: 'Artista', album: 'Álbum', title: 'Título', year: 'Año', duration: 'Duración',
    playCount: 'Reproducciones', lastPlayed: 'Última reproducción', added: 'Fecha de adición', random: 'Aleatorio',
  },
  cmd: {
    new: 'Nueva lista inteligente…',
    newKw: 'inteligente reglas condiciones auto filtro creador smart rules conditions filter builder',
    editRules: 'Editar reglas de la lista inteligente…',
    editRulesKw: 'inteligente condiciones creador smart conditions builder',
    recent: 'Escuchado hace poco (lista inteligente)',
    recentKw: 'historial últimas escuchadas ayer recently played history',
  },
};
