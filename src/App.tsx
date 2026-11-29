/**
 * Window frame (DESIGN_BRIEF §2):
 *   HEADER 52 / [SIDEBAR | MAIN | RIGHT PANEL] / TRANSPORT 78  — or the 400px mini player.
 * Each region is a feature folder in src/features/. Keep this file a thin layout.
 * Regions are memo'd: App re-renders on window resize / splitter drags / mini toggle, which must not
 * re-render the header, sidebar, transport or right panel. The view switch lives in <MainView>.
 */
import { lazy, memo, Suspense, useCallback, useEffect, useRef } from 'react';
import { Header } from '@/features/header/Header';
import { Sidebar } from '@/features/sidebar/Sidebar';
import { PlaylistView } from '@/features/playlist/PlaylistView';
import { observeColumnFit } from '@/features/playlist/columnFit';
import { LibraryView } from '@/features/library/LibraryView';
import { RightPanel } from '@/features/nowplaying/RightPanel';
import { Transport } from '@/features/transport/Transport';
import { Overlays } from '@/features/overlays/Overlays';
import { MiniPlayer } from '@/features/mini/MiniPlayer';
import { useNpFull } from '@/features/nowplaying-full/store';
import { WhatsNew } from '@/features/whatsnew/WhatsNew';
import { startCoverAccent } from '@/lib/coverAccent';
import { loadSpotifyPalette } from '@/features/spotify/activation';
import { useLayout } from '@/hooks/useLayout';
import { useT } from '@/i18n';
import { useLibrary } from '@/store/library';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';
import './app.css';

// Rarely used / optional views are separate chunks (first paint ships less). Statistics and the fullscreen view are
// fetched in the background after boot so that opening them is instant; Spotify loads only when it is enabled.
const loadStats = () => import('@/features/stats/StatsView').then((m) => ({ default: m.StatsView }));
const loadNpFull = () => import('@/features/nowplaying-full/NowPlayingFull').then((m) => ({ default: m.NowPlayingFull }));
const StatsView = lazy(loadStats), NowPlayingFull = lazy(loadNpFull);
const loadSpotifyView = () => import('@/features/spotify/SpotifyView').then((m) => ({ default: m.SpotifyView }));
const loadSpotifySidebar = () => import('@/features/spotify/SpotifySidebar').then((m) => ({ default: m.SpotifySidebar }));
const SpotifyView = lazy(loadSpotifyView), SpotifySidebar = lazy(loadSpotifySidebar);

const HeaderM = memo(Header), SidebarM = memo(Sidebar), RightPanelM = memo(RightPanel), TransportM = memo(Transport), OverlaysM = memo(Overlays);

/** Main area: the current top-level view (settings.view). Keyed wrapper → the new view slides in (motion.css). */
const MainView = memo(function MainView() {
  const view = useSettings((s) => s.view);
  const spotifyOn = useSettings((s) => s.spotifyEnabled);
  return (
    <div className="main-view view-enter" key={view}>
      <Suspense fallback={null}>{view === 'library' ? <LibraryView /> : view === 'stats' ? <StatsView /> : view === 'spotify' && spotifyOn ? <SpotifyView /> : <PlaylistView />}</Suspense>
    </div>
  );
});

/** Left panel: local playlists, or Spotify's lists while the Spotify view is open. */
const SideView = memo(function SideView() {
  const spotify = useSettings((s) => s.view === 'spotify' && s.spotifyEnabled);
  return spotify ? <Suspense fallback={null}><SpotifySidebar /></Suspense> : <SidebarM />;
});

export function App() {
  const mini = useUi((s) => s.mini);
  const sidebarWidth = useSettings((s) => s.sidebarWidth);
  const rightWidth = useSettings((s) => s.rightWidth);
  const L = useLayout();
  const spotifyEnabled = useSettings((s) => s.spotifyEnabled);
  // First run: nothing for the now-playing panel to show → the main area gets the room (no setting is touched).
  const noTracks = useLibrary((s) => s.loaded && s.tracks.size === 0) && !spotifyEnabled;
  useEffect(() => {
    if (spotifyEnabled) void Promise.all([loadSpotifyView(), loadSpotifySidebar(), loadSpotifyPalette()]).catch(() => {});
  }, [spotifyEnabled]);

  const npFull = useNpFull((s) => s.open);
  useEffect(() => startCoverAccent(), []);
  useEffect(() => { const id = setTimeout(() => { void loadNpFull().catch(() => {}); void loadStats().catch(() => {}); }, 2500); return () => clearTimeout(id); }, []);

  if (mini) return <div className="app"><MiniPlayer /><OverlaysM /></div>;
  // Fullscreen «Сейчас играет» (F11) replaces the frame the same way: nothing else stays mounted behind it.
  if (npFull) return <div className="app"><Suspense fallback={null}><NowPlayingFull /></Suspense><OverlaysM /></div>;
  return (
    <div className="app">
      <HeaderM />
      <div className="app-body">
        {L.showSidebar && (
          <>
            <aside className="app-sidebar" style={{ width: sidebarWidth }}><SideView /></aside>
            <Splitter side="left" />
          </>
        )}
        <main className="app-main" ref={observeColumnFit}><MainView /></main>
        {L.showRight && !noTracks && (
          <>
            <Splitter side="right" />
            <aside className="app-right" style={{ width: rightWidth }}><RightPanelM /></aside>
          </>
        )}
      </div>
      <TransportM />
      <OverlaysM />
      <WhatsNew />
    </div>
  );
}

/** Narrowest main area the side panels leave (keep in sync with `.app-main` min-width in app.css). */
const MAIN_MIN = 460;

/** 1px panel border that doubles as a drag handle to resize the side panels. Double-click resets. */
const Splitter = memo(function Splitter({ side }: { side: 'left' | 'right' }) {
  const t = useT();
  const drag = useRef<{ x: number; w: number; cap: number } | null>(null);
  const key = side === 'left' ? 'sidebarWidth' : 'rightWidth';
  const [min, max, def] = side === 'left' ? [190, 400, 236] : [280, 460, 320];
  const onMove = useCallback((e: PointerEvent) => {
    const d = drag.current; if (!d) return;
    const w = Math.round(Math.max(min, Math.min(d.cap, d.w + (side === 'left' ? 1 : -1) * (e.clientX - d.x))));
    useSettings.getState().set({ [key]: w });
  }, [key, min, side]);
  useEffect(() => () => window.removeEventListener('pointermove', onMove), [onMove]);
  return (
    <div
      className="splitter" role="separator" aria-orientation="vertical" aria-label={side === 'left' ? t('app.splitter.left') : t('app.splitter.right')}
      onLostPointerCapture={() => { drag.current = null; window.removeEventListener('pointermove', onMove); }}
      onDoubleClick={() => useSettings.getState().set({ [key]: def })}
      onPointerDown={(e) => {
        // In a narrow window the panels are narrower than their saved widths (app.css shrinks them to keep the main
        // area usable). Start from what is on screen: store the visible widths of both panels first, then drag this
        // one within the room that is left — so the panel follows the pointer 1:1 and the other one does not move.
        const body = e.currentTarget.parentElement;
        const left = body?.querySelector<HTMLElement>(':scope > .app-sidebar'), right = body?.querySelector<HTMLElement>(':scope > .app-right');
        const mine = side === 'left' ? left : right, other = side === 'left' ? right : left;
        const st = useSettings.getState();
        const seen = { ...(left ? { sidebarWidth: left.offsetWidth } : {}), ...(right ? { rightWidth: right.offsetWidth } : {}) };
        if ((left && st.sidebarWidth !== seen.sidebarWidth) || (right && st.rightWidth !== seen.rightWidth)) st.set(seen);
        const room = (body?.clientWidth ?? 1e4) - (other?.offsetWidth ?? 0) - MAIN_MIN - 2;
        drag.current = { x: e.clientX, w: mine?.offsetWidth ?? st[key], cap: Math.max(min, Math.min(max, room)) };
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        window.addEventListener('pointermove', onMove);
        // End on pointerup AND pointercancel (a cancelled drag used to leave `pointermove` attached until the next click).
        const end = () => { drag.current = null; window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', end); window.removeEventListener('pointercancel', end); };
        window.addEventListener('pointerup', end); window.addEventListener('pointercancel', end);
      }}
    />
  );
});
