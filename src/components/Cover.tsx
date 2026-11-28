/**
 * Album cover: real image when available (served by backend, lazy + async decode; the thumbnail bucket comes from
 * lib/thumb.ts and loaded files are kept "the same image" across re-mounts by lib/coverKeep.ts — both are about memory),
 * otherwise the procedural poster placeholder from the design (palette slot --cvN, halftone, text).
 * Poster text shows only when size ≥ 100px; tiny covers show initials.
 */
import { memo, useState } from 'react';
import { api } from '@/api';
import { coverSlot, initials } from '@/lib/format';
import { keepCover } from '@/lib/coverKeep';
import { thumbSize } from '@/lib/thumb';
import './cover.css';

export interface CoverProps {
  coverKey: string | null;
  /** Rendered size in CSS px (used to pick thumbnail size). For fluid covers pass the max expected size. */
  size: number;
  artist?: string;
  album?: string;
  year?: number | null;
  /** Fill parent (aspect-ratio 1) instead of fixed size. */
  fluid?: boolean;
  className?: string;
}

export const Cover = memo(function Cover({ coverKey, size, artist = '', album = '', year, fluid, className }: CoverProps) {
  const [failed, setFailed] = useState<string | null>(null);
  const slot = coverSlot(album || artist || '?');
  // Fixed covers get px padding from their own size (a % padding would resolve against the PARENT width).
  const style = fluid ? undefined : { width: size, height: size, padding: Math.round(size * 0.08) };
  const src = coverKey && failed !== coverKey ? api.coverUrl(coverKey, thumbSize(size)) : '';
  if (src) {
    return <img className={`cover ${className ?? ''}`} style={style} src={src} loading="lazy" decoding="async" alt="" onLoad={(e) => keepCover(e.currentTarget)} onError={() => setFailed(coverKey)} draggable={false} />;
  }
  const big = size >= 100;
  const dot = size >= 240 ? 7 : size >= 100 ? 6 : 5;
  return (
    <div className={`cover cover-ph ${className ?? ''}`} style={{ ...style, background: `var(--cv${slot})`, color: `var(--cv${slot}i)` }}>
      <div className="cover-dots" style={{ backgroundSize: `${dot}px ${dot}px` }} />
      {big ? (
        <>
          <div className="cover-top mono"><span className="ellipsis">{artist}</span><span>{year ?? ''}</span></div>
          <div className="cover-title display" style={{ fontSize: Math.round(Math.max(14, Math.min(38, size / 7.5))) }}>{album}</div>
        </>
      ) : (
        <div className="cover-initials display" style={{ fontSize: Math.max(9, Math.round(size / 3)) }}>{initials(album || artist)}</div>
      )}
    </div>
  );
});
