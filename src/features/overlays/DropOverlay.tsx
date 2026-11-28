/**
 * Explorer drop overlay (DESIGN_BRIEF §«Нарисовать недостающие состояния»): while files are dragged over the
 * window the backend emits `files:drag` (src-tauri/src/system.rs) and the whole window says where they will go:
 * «Отпустите, чтобы добавить в «<open normal playlist>»» — or «…в библиотеку» when no editable playlist is open
 * (mirrors what main.tsx does with `files:dropped`). Purely informational: pointer-events none, no layout cost
 * when idle (renders nothing).
 */
import { useEffect, useState } from 'react';
import { api } from '@/api';
import { Icon } from '@/components/Icon';
import { plural } from '@/lib/format';
import { usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';
import './dropOverlay.css';

export function DropOverlay() {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => api.on('files:drag', (d) => setCount(d.active ? d.count : null)), []);
  // Safety net: a drag cancelled outside the window may never report «leave».
  useEffect(() => {
    if (count === null) return;
    const off = () => setCount(null);
    window.addEventListener('blur', off);
    const t = setTimeout(off, 60_000);
    return () => { window.removeEventListener('blur', off); clearTimeout(t); };
  }, [count]);
  const activeId = useUi((s) => s.activePlaylistId);
  const view = useSettings((s) => s.view);
  const target = usePlaylists((s) => { const p = s.byId(activeId); return p?.kind === 'normal' && view === 'playlist' ? p.name : null; });
  if (count === null) return null;
  return (
    <div className="drop-ov" role="status" aria-live="polite">
      <div className="drop-ov-card">
        <Icon name="plus" size={28} />
        <div className="drop-ov-title display">{target ? <>Отпустите, чтобы добавить в «{target}»</> : 'Отпустите, чтобы добавить в библиотеку'}</div>
        <div className="drop-ov-sub mono">
          {count > 0 ? `${count} ${plural(count, ['объект', 'объекта', 'объектов'])} · ` : ''}
          {target ? 'файлы и папки попадут в библиотеку и в этот плейлист' : 'файлы и папки с музыкой, плейлисты .m3u'}
        </div>
      </div>
    </div>
  );
}
