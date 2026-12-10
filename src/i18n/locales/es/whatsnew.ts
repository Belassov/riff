import type { PartialMessages } from '../../types';
import type { whatsnew as En } from '../en/whatsnew';

export const whatsnew: PartialMessages<typeof En> = {
  title: 'Novedades',
  hint: 'Esta lista siempre está disponible en Ajustes → Acerca de.',
  ok: 'Entendido',
  openItem: 'Abrir: {title}',
  cmd: {
    open: 'Novedades de Riff',
    openKw: 'actualización cambios registro de cambios noticias versión notas de la versión update changes changelog news version release notes',
  },
  v050: {
    date: "10 de diciembre de 2026",
    items: {
      browse: { title: "Géneros y carpetas en la biblioteca", text: "Explora por Álbumes, Géneros o Carpetas, invierte el orden, filtra artistas y reproduce lo encontrado." },
      tableTools: { title: "Tabla de pistas más potente", text: "Filtra con is:loved, is:hires, codec: o year:, muestra columnas de Formato/Reproducciones/Añadido y usa Shift+clic para orden secundario." },
      outputSwitch: { title: "Cambio de salida en vivo", text: "La lista de dispositivos se actualiza sola al conectar un DAC o auriculares; clic derecho en la insignia de formato cambia dispositivo o modo." },
      palettePickers: { title: "Selectores en dos pasos en Ctrl+K", text: "Temas, presets de EQ, salidas de audio, orden y temporizador ahora están organizados en selectores limpios." },
      customEq: { title: "EQ propio y temporizador por álbum", text: "Guarda tus propios presets de EQ y detén la reproducción al terminar el álbum actual o tras un tiempo personalizado." },
      queueMini: { title: "Cola, minireproductor e importación", text: "Selección múltiple y búsqueda en la cola, barra deslizable en el modo tira, salto desde controles de Windows e importación .m3u/.m3u8." },
    },
  },
  v042: {
    date: "29 de noviembre de 2026",
    items: {
      safeVolume: { title: "Sin subidas inesperadas al 100 %", text: "El botón «Corregir el volumen» de la salida bit-perfect ahora pide confirmación y te recuerda que bajes el volumen del amplificador." },
      queueSafe: { title: "La cola conserva tus cambios", text: "Al añadir o quitar pistas durante un cambio de canción, las que añades se quedan en la cola y las que ya han sonado no vuelven." },
      palette: { title: "Una búsqueda más clara", text: "La búsqueda con Ctrl+K resalta las letras que coinciden y distingue los álbumes del mismo nombre por edición y año." },
      honest: { title: "Riff te avisa si algo falla", text: "Si no se puede guardar un ajuste, Riff te avisa y te ofrece volver a intentarlo. Los resultados anteriores aparecen identificados como tales." },
    },
  },
  v041: {
    date: "29 de noviembre de 2026",
    items: {
      queueRoom: { title: "Más espacio para la cola", text: "Puedes mostrar la carátula del panel derecho en grande o en pequeño, u ocultarla. La cola muestra la duración total y se puede mezclar." },
      miniStrip: { title: "Minirreproductor en forma de barra", text: "Una barra compacta de 420×88 con carátula, controles y ♥. Elígela en «Apariencia → Avanzado»." },
      fsSpectrum: { title: "Espectro uniforme a pantalla completa", text: "En el modo F11, el espectro empieza debajo del título y muestra las mismas bandas que el panel derecho." },
      cueNames: { title: "Títulos de archivos CUE", text: "Los apóstrofos de los títulos ya no se convierten en caracteres japoneses. Actualiza la biblioteca una vez para corregir los títulos antiguos." },
    },
  },
  v040: {
    date: "29 de noviembre de 2026",
    items: {
      love: { title: "♥ con una tecla", text: "Pulsa L para añadir a Favoritas la pista que suena. El corazón también está en la barra del reproductor y en el minirreproductor." },
      queueKeys: { title: "Q para añadir a la cola", text: "Q añade las pistas seleccionadas a la cola, Shift+Q las reproduce a continuación y Ctrl+C copia «Artista — título»." },
      artist: { title: "Página del artista", text: "Escucha en orden o en aleatorio, añade a la cola o pon la radio del artista. Haz clic en el nombre del artista en el reproductor para abrirla." },
      albums: { title: "Cuadrícula de álbumes", text: "Elige portadas pequeñas, medianas o grandes y el orden de los álbumes en Apariencia." },
      recent: { title: "Escuchado hace poco", text: "Usa «+» en el panel de listas para crear una lista inteligente con lo escuchado en los últimos 30 días." },
      quiet: { title: "Menos uso de CPU en segundo plano", text: "Minimizado o en la bandeja, Riff apenas usa el procesador y el temporizador de apagado sigue funcionando." },
    },
  },
  v030: {
    date: "29 de noviembre de 2026",
    items: {
      languages: { title: "Nueve idiomas", text: "English, Русский, Українська, Deutsch, Español, Français, Português, 中文, 日本語. Riff usa el idioma del sistema; cámbialo en Ajustes → Sistema." },
      liveBg: { title: "Fondo vivo a pantalla completa", text: "En el modo F11 los colores de la portada fluyen con la música y responden al bajo y al ritmo." },
      fsControls: { title: "Más control a pantalla completa", text: "Volumen (también con la rueda y ↑ ↓), ♥ y «Añadir a una lista» sin salir de la pantalla completa." },
      upNext: { title: "A continuación en aleatorio", text: "Con el modo aleatorio, la cola muestra las cinco canciones siguientes, y suenan justo esas." },
      pulse: { title: "Pulso de la onda más nítido", text: "Las barras junto a la posición saltan con la música como el espectro, y el golpe llega a tiempo." },
    },
  },
  v020: {
    date: '28 de noviembre de 2026',
    items: {
      styles: { title: 'Cinco temas nuevos', text: 'Swiss, Phantom, Vinyl, Midnight y Mono, cada uno en variante oscura y clara.' },
      headphones: { title: 'Corrección de auriculares', text: 'Perfiles de AutoEQ para tu modelo, con el DT 770 PRO integrado. Comparación A/B con Ctrl B. También hay Crossfeed.' },
      autoEq: { title: 'Auto-EQ por álbum', text: 'Riff iguala el balance tonal de cada álbum; la intensidad y las excepciones se pueden ajustar.' },
      radio: { title: 'Radio de la pista', text: 'Menú de la pista → Radio de la pista: 50 pistas similares de tu biblioteca. También puede continuar una lista por sí sola cuando termina.' },
      smart: { title: 'Listas inteligentes', text: 'Se crean con reglas: formato, año, reproducciones, ♥, y se actualizan solas. Usa «+» en el panel de listas.' },
      stats: { title: 'Estadísticas de reproducción', text: 'Top de artistas, álbumes y pistas, tiempo escuchado y rachas. El enlace está al final del panel de listas.' },
      fullscreen: { title: 'Ahora suena a pantalla completa', text: 'Carátula grande, espectro y forma de onda. F11 o doble clic en la carátula.' },
      mini: { title: 'Nuevo minirreproductor', text: 'Carátula, espectro, forma de onda y «A continuación» en una ventana siempre visible.' },
      live: { title: 'Apariencia con vida', text: 'La forma de onda pulsa con el ritmo, el acento sale de la carátula y las animaciones son rápidas. Todo se puede cambiar en Apariencia.' },
      system: { title: 'Bandeja y atajos globales', text: 'Cerrar a la bandeja, atajos que funcionan en cualquier aplicación, botones y progreso en la barra de tareas, inicio con Windows: todo opcional.' },
      sleep: { title: 'Temporizador de apagado', text: 'Baja el volumen poco a poco y pausa: Ajustes → Sonido, o clic derecho en el tiempo.' },
      library: { title: 'Biblioteca', text: 'El volumen (ReplayGain) se mide en todas las pistas; hay buscadores de duplicados y de archivos perdidos.' },
    },
  },
};
