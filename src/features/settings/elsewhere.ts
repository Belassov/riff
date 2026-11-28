/**
 * Settings that live outside the settings modal (the «Оформление» drawer, the EQ modal, small menus) — listed so
 * the settings search still finds them: a result row says where the setting is and opens that place.
 * Keep in step with LayoutDrawer.tsx / EqModal.tsx when a control is added there (AGENTS.md «Where settings live»).
 */
import { runCommand } from '@/commands/registry';
import { openOverlay } from '@/store/ui';

export interface ElsewhereSetting { id: string; label: string; kw: string; where: string; open: () => void }

const drawer = () => openOverlay('layout');
const eq = () => openOverlay('eq');

export const ELSEWHERE: ElsewhereSetting[] = [
  { id: 'ui.style', label: 'Стиль и тема', kw: 'оформление цвет тёмная светлая dark light kinetic riso acid swiss phantom vinyl midnight mono шрифт', where: 'Оформление', open: drawer },
  { id: 'ui.density', label: 'Плотность списка', kw: 'компактно средне высота строк', where: 'Оформление', open: drawer },
  { id: 'ui.columns', label: 'Колонки плейлиста', kw: 'номер № альбом год ширина столбцы', where: 'Оформление', open: drawer },
  { id: 'ui.panels', label: 'Панели', kw: 'список плейлистов сейчас играет обложка спектр vu боковая правая скрыть', where: 'Оформление', open: drawer },
  { id: 'ui.zoom', label: 'Масштаб интерфейса', kw: 'zoom размер крупнее мельче шрифт', where: 'Оформление', open: drawer },
  { id: 'ui.animations', label: 'Анимации', kw: 'motion движение переходы плавные', where: 'Оформление → Дополнительно', open: drawer },
  { id: 'ui.wavePulse', label: 'Пульсация дорожки', kw: 'свечение такт бит волна сикбар waveform', where: 'Оформление → Дополнительно', open: drawer },
  { id: 'ui.accentFromCover', label: 'Акцент из обложки', kw: 'цвет акцента обложка динамический', where: 'Оформление → Дополнительно', open: drawer },
  { id: 'ui.customCovers', label: 'Стилизованные обложки', kw: 'custom covers свои обложки f2k', where: 'Оформление → Дополнительно', open: drawer },
  { id: 'ui.npFull', label: 'Сейчас играет на весь экран: фон и часы', kw: 'fullscreen полный экран размытая обложка clock f11', where: 'Оформление → Дополнительно', open: drawer },
  { id: 'ui.timeRemaining', label: 'Оставшееся время вместо длительности', kw: 'remaining время трека минус', where: 'Оформление → Дополнительно', open: drawer },
  { id: 'eq.autoEq', label: 'Авто-EQ: режим и сила', kw: 'auto eq авто эквалайзер по альбомам по плейлистам тональный баланс коррекция', where: 'Эквалайзер', open: eq },
  { id: 'eq.presets', label: 'Пресеты и полосы эквалайзера', kw: 'eq equalizer preamp flat rock пресет кривая', where: 'Эквалайзер', open: eq },
  { id: 'app.whatsNew', label: 'Что нового', kw: 'версия обновление изменения changelog', where: 'О программе', open: () => runCommand('app.whatsNew') },
];
