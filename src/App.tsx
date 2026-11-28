/**
 * Window frame (DESIGN_BRIEF §2):
 *   HEADER 52 / [SIDEBAR | MAIN | RIGHT PANEL] / TRANSPORT 78  — or the 400px mini player.
 * Each region is a feature folder in src/features/. Keep this file a thin layout.
 * Regions are memo'd: App re-renders on window resize / splitter drags / mini toggle, which must not
 * re-render the header, sidebar, transport or right panel. The view switch lives in <MainView>.
 */
import { memo, useCallback, useEffect, useRef } from 'react';
import { Header } from '@/features/header/Header';
import { Sidebar } from '@/features/sidebar/Sidebar';
import { PlaylistView } from '@/features/playlist/PlaylistView';
import { LibraryView } from '@/features/library/LibraryView';
import { RightPanel } from '@/features/nowplaying/RightPanel';
import { Transport } from '@/features/transport/Transport';
import { Overlays } from '@/features/overlays/Overlays';
import { MiniPlayer } from '@/features/mini/MiniPlayer';
import { SpotifySidebar } from '@/features/spotify/SpotifySidebar';
import { SpotifyView } from '@/features/spotify/SpotifyView';
import { initSpotify } from '@/store/spotify';
import { useLayout } from '@/hooks/useLayout';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';
import './app.css';

const HeaderM = memo(Header), SidebarM = memo(Sidebar), RightPanelM = memo(RightPanel), TransportM = memo(Transport), OverlaysM = memo(Overlays);

/** Main area: the current top-level view (settings.view). Keyed wrapper → the new view slides in (motion.css). */
const MainView = memo(function MainView() {
  const view = useSettings((s) => s.view);
  const spotifyOn = useSettings((s) => s.spotifyEnabled);
  return <div className="main-view view-enter" key={view}>{view === 'library' ? <LibraryView /> : view === 'spotify' && spotifyOn ? <SpotifyView /> : <PlaylistView />}</div>;
});

/** Left panel: local playlists, or Spotify's lists while the Spotify view is open. */
const SideView = memo(function SideView() {
  const spotify = useSettings((s) => s.view === 'spotify' && s.spotifyEnabled);
  return spotify ? <SpotifySidebar /> : <SidebarM />;
});

export function App() {
  const mini = useUi((s) => s.mini);
  const sidebarWidth = useSettings((s) => s.sidebarWidth);
  const rightWidth = useSettings((s) => s.rightWidth);
  const L = useLayout();
  const spotifyEnabled = useSettings((s) => s.spotifyEnabled);
  useEffect(() => { if (spotifyEnabled) void initSpotify(); }, [spotifyEnabled]);

  if (mini) return <div className="app"><MiniPlayer /><OverlaysM /></div>;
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
        <main className="app-main"><MainView /></main>
        {L.showRight && (
          <>
            <Splitter side="right" />
            <aside className="app-right" style={{ width: rightWidth }}><RightPanelM /></aside>
          </>
        )}
      </div>
      <TransportM />
      <OverlaysM />
    </div>
  );
}

/** 1px panel border that doubles as a drag handle to resize the side panels. Double-click resets. */
const Splitter = memo(function Splitter({ side }: { side: 'left' | 'right' }) {
  const drag = useRef<{ x: number; w: number } | null>(null);
  const key = side === 'left' ? 'sidebarWidth' : 'rightWidth';
  const [min, max, def] = side === 'left' ? [190, 400, 236] : [280, 460, 320];
  const onMove = useCallback((e: PointerEvent) => {
    const d = drag.current; if (!d) return;
    const w = Math.round(Math.max(min, Math.min(max, d.w + (side === 'left' ? 1 : -1) * (e.clientX - d.x))));
    useSettings.getState().set({ [key]: w });
  }, [key, max, min, side]);
  useEffect(() => () => window.removeEventListener('pointermove', onMove), [onMove]);
  return (
    <div
      className="splitter"
      onDoubleClick={() => useSettings.getState().set({ [key]: def })}
      onPointerDown={(e) => {
        drag.current = { x: e.clientX, w: useSettings.getState()[key] };
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', () => { drag.current = null; window.removeEventListener('pointermove', onMove); }, { once: true });
      }}
    />
  );
});
