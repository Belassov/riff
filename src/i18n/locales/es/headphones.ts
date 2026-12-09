import type { PartialMessages } from '../../types';
import type { headphones as En } from '../en/headphones';
import { pl } from './pl';

export const headphones: PartialMessages<typeof En> = {
  failureTopics: { settings: 'ajustes de auriculares', bypass: 'comparación A/B', profile: 'perfil de auriculares' },
  ohm: 'Ohm',
  sec: { title: 'Corrección de auriculares', kw: 'auriculares respuesta en frecuencia eq autoeq headphones frequency response' },
  suggest: {
    text: 'Perfil preseleccionado. La corrección iguala tus auriculares a la curva objetivo Harman: suaviza la aspereza en los agudos y el retumbo en los graves.',
  },
  noProfile: 'No hay ningún perfil seleccionado: busca tus auriculares más abajo o importa un archivo.',
  enabled: { label: 'Corrección de auriculares', kw: 'activar desactivar perfil autoeq on off enable disable profile', hint: 'Iguala la respuesta en frecuencia de tus auriculares' },
  strength: { label: 'Intensidad de la corrección', kw: 'intensidad porcentaje cantidad strength percent amount' },
  bass: { label: 'Conservar graves', kw: 'graves bajas frecuencias bass low frequencies', hint: 'Al 100 % se deja el bajo de los auriculares tal cual' },
  crossfeed: {
    secKw: 'crossfeed bs2b estéreo escena sonora auriculares stereo soundstage headphones',
    rowKw: 'no ligero medio fuerte off light medium strong',
    hint: 'Como con altavoces: cada oído oye un poco del otro canal. El volumen y el centro de la escena no cambian.',
  },
  card: {
    meta: pl('{source} · {n} filtro · margen {head}', '{source} · {n} filtros · margen {head}'),
    hide: 'Ocultar',
    filters: 'Filtros',
  },
  ab: {
    unknown: 'No se pudo confirmar el estado de A/B',
    title: 'Comparar con y sin corrección (Ctrl B). Mantén pulsado para comparar mientras tanto',
    unavailable: 'A/B está disponible cuando la corrección está activada',
    b: 'B: sin corrección',
    a: 'A: con corrección',
    hint: 'Haz clic para cambiar, mantén pulsado para comparar mientras tanto · {key}',
  },
  graph: {
    aria: 'Respuesta en frecuencia: auriculares, objetivo y corrección',
    headphones: 'Auriculares',
    target: 'Objetivo',
    correction: 'Corrección',
    after: 'Con corrección',
    noMeasurement: 'No hay medición para este perfil: solo se muestra la curva de corrección',
  },
  search: {
    sec: 'Otros auriculares',
    secKw: 'perfil autoeq modelo profile model',
    rowLabel: 'Buscar o importar un perfil',
    rowKw: 'buscar importar archivo paramétrico eq apo oratory1990 search import file parametric',
    placeholder: 'Modelo de auriculares, p. ej. HD 600',
    aria: 'Buscar perfiles de AutoEQ',
    import: 'Importar archivo…',
    importTitle: 'ParametricEQ.txt de AutoEQ o una configuración de Equalizer APO',
    hint: 'La base de datos de AutoEQ: unos 8800 modelos; la lista se descarga de GitHub en la primera búsqueda.',
    results: 'Perfiles encontrados',
    none: 'No se encontró nada',
    loading: 'cargando…',
    cached: 'guardado',
  },
  toast: {
    profile: 'Perfil: {name} ({source})',
    imported: 'Perfil: {name} (importado)',
    off: 'La corrección de auriculares está desactivada',
    abOff: 'A/B: sin corrección',
    abOn: 'A/B: corrección {name}',
    on: 'Corrección de auriculares: {name}',
  },
  chip: { title: 'A/B: la corrección de auriculares está desactivada temporalmente. Haz clic o pulsa Ctrl B para volver a activarla' },
  cmd: {
    ab: 'Corrección de auriculares: comparar A/B',
    abKw: 'auriculares autoeq corrección comparar omitir headphones correction compare bypass dt 770',
    toggle: 'Corrección de auriculares: activar / desactivar',
    toggleKw: 'auriculares autoeq corrección perfil headphones correction profile dt 770',
    settings: 'Ajustes: auriculares (corrección, crossfeed)',
    settingsKw: 'auriculares autoeq perfil oratory1990 dt 770 paramétrico crossfeed headphones profile parametric',
  },
};
