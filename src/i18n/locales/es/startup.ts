import type { PartialMessages } from '../../types';
import type { startup as En } from '../en/startup';

export const startup: PartialMessages<typeof En> = {
  kicker: 'Riff no se ha iniciado',
  title: {
    database: 'No se puede abrir la biblioteca',
    dataDir: 'La carpeta de datos no está disponible',
  },
  msg: {
    corrupt: 'El archivo de la biblioteca está dañado.',
    newerSchema: 'La biblioteca fue creada por una versión más reciente de Riff y esta versión no puede abrirla. Actualiza Riff.',
    locked: 'Otro programa está usando el archivo de la biblioteca; quizá ya haya otro Riff en ejecución.',
    io: 'No hay acceso al archivo de la biblioteca.',
    failed: 'No se pudo abrir la biblioteca.',
    dataDir: 'No se puede escribir en la carpeta de datos de Riff.',
  },
  hint: {
    database: 'Este archivo guarda tus listas, contadores de reproducciones y ♥. Tus archivos de música están bien: Riff nunca los modifica.',
    dataDir: 'Riff guarda sus ajustes y su biblioteca en esta carpeta, junto al programa. Comprueba que no sea de solo lectura y que la unidad esté conectada.',
  },
  fact: {
    file: 'Archivo',
    folder: 'Carpeta',
    backup: 'Copia de seguridad',
  },
  note: {
    retry: 'Sigue fallando: el mismo error.',
    reset: 'No se pudo iniciar con una biblioteca nueva.',
    restore: 'Tampoco se pudo abrir la copia de seguridad.',
  },
  busy: {
    retry: 'Intentando…',
    reset: 'Creando…',
    restore: 'Restaurando…',
  },
  act: {
    openData: 'Abrir carpeta de datos',
    restore: 'Restaurar desde la copia de seguridad…',
    restoreShort: 'Restaurar desde la copia de seguridad',
    reset: 'Empezar con una biblioteca nueva…',
    resetShort: 'Empezar con una biblioteca nueva',
  },
  confirm: {
    reset: 'El archivo actual se queda a su lado como {name} y podrás recuperarlo. Riff empezará con una biblioteca vacía: tendrás que elegir de nuevo tus carpetas de música, y las listas y las estadísticas empezarán de cero.',
    restore: 'La biblioteca volverá al estado de la copia de seguridad, que Riff hizo antes de la última actualización de la base de datos. Las listas y estadísticas que hayan cambiado desde entonces no estarán en ella. El archivo actual se queda a su lado como {name} y la copia de seguridad también se conserva.',
    restoreDated: 'La biblioteca volverá al estado de la copia de seguridad del {when}, que Riff hizo antes de la última actualización de la base de datos. Las listas y estadísticas que hayan cambiado desde entonces no estarán en ella. El archivo actual se queda a su lado como {name} y la copia de seguridad también se conserva.',
  },
  os: {
    noAccess: 'Windows no deja que Riff escriba aquí. Pasa cuando el programa está en «Archivos de programa» o en una carpeta de solo lectura: mueve Riff a una carpeta tuya o concede permiso de escritura.',
    notFound: 'No se encontró la carpeta: puede que la unidad esté desconectada o que la carpeta haya cambiado de nombre.',
    writeProtected: 'La unidad está protegida contra escritura.',
    notReady: 'La unidad no está lista: parece que el dispositivo está desconectado.',
    inUse: 'Otro programa está usando el archivo. Ciérralo (o el segundo Riff) e inténtalo de nuevo.',
    diskFull: 'No queda espacio en la unidad.',
    network: 'La carpeta de red no está disponible ahora.',
    badPath: 'La ruta de la carpeta no es válida o es demasiado larga.',
    fileInPlace: 'Hay un archivo con el mismo nombre donde debería estar la carpeta: cámbiale el nombre o elimínalo.',
    diskErrors: 'La unidad informa de errores de lectura: puede estar dañada.',
    antivirus: 'Un antivirus o la protección de Windows está bloqueando el acceso.',
    locked: 'El archivo no está disponible: está abierto o bloqueado por el sistema.',
  },
  engine: {
    down: 'El motor de audio se ha detenido',
    restart: 'Reiniciar',
    restarting: 'Reiniciando…',
    restarted: 'Motor de audio reiniciado',
    restartFailed: 'No se pudo reiniciar el motor de audio',
    restartFailedWith: 'No se pudo reiniciar el motor de audio: {error}',
  },
  cmd: {
    restartEngine: 'Reiniciar el motor de audio',
    restartEngineKw: 'sonido no suena motor reiniciar sound gone not playing engine restart',
  },
};
