/**
 * Spotify connect screen (logged out) and account page: user, streaming status, stream quality,
 * optional own Client ID (Web API only) with the setup instruction, logout.
 */
import { useState } from 'react';
import { SPOTIFY_CUSTOM_REDIRECT, spotify } from '@/api/spotify';
import { Icon } from '@/components/Icon';
import { login, logout, refreshStatus, useSpotify } from '@/store/spotify';
import { toast } from '@/store/ui';
import { useT, type Key } from '@/i18n';
import { tn } from '@/i18n/nodes';
import './spotify.css';

const STREAM = { idle: 'spotify.account.streamIdle', connecting: 'spotify.account.streamConnecting', ready: 'spotify.account.streamReady', error: 'spotify.account.streamError' } satisfies Record<string, Key>;

export function SpotifyConnect() {
  const t = useT();
  const st = useSpotify((s) => s.status);
  const busy = !!st?.loggingIn;
  return (
    <div className="pl-view sp-view">
      <div className="sp-page">
        <div className="label">Spotify</div>
        <h1 className="h1 sp-title">{t('spotify.connect.title')}</h1>
        <p className="sp-text">
          {t('spotify.connect.text')}
        </p>
        <div className="sp-row">
          {busy ? (
            <>
              <button className="btn btn-primary" disabled>{t('spotify.connect.waiting')}</button>
              <button className="btn" onClick={() => void spotify.cancelLogin()}>{t('common.action.cancel')}</button>
            </>
          ) : (
            <button className="btn btn-primary" onClick={() => void login(false)}><Icon name="target" size={14} />{t('spotify.connect.login')}</button>
          )}
        </div>
        {st?.error && <div className="sp-error"><Icon name="warning" size={14} />{st.error}</div>}
        <p className="sp-note">
          {t('spotify.connect.note')}
        </p>
      </div>
    </div>
  );
}

export function SpotifyAccount() {
  const t = useT();
  const st = useSpotify((s) => s.status);
  if (!st) return null;
  const u = st.user;
  return (
    <div className="pl-view sp-view">
      <div className="sp-page">
        <div className="label">{t('spotify.account.label')}</div>
        <h1 className="h1 sp-title">{u?.name ?? 'Spotify'}</h1>
        <div className="sp-kv mono">
          <span>{t('spotify.account.plan')}</span><b>{u?.product ? (u.product === 'premium' ? 'Premium' : u.product) : '—'}</b>
          <span>{t('spotify.account.country')}</span><b>{u?.country ?? '—'}</b>
          <span>{t('spotify.account.stream')}</span><b className={st.streaming === 'error' ? 'sp-bad' : ''}>{st.streaming in STREAM ? t(STREAM[st.streaming as keyof typeof STREAM]) : st.streaming}</b>
        </div>
        {u?.product && u.product !== 'premium' && (
          <div className="sp-error"><Icon name="warning" size={14} />{t('spotify.account.premiumOnly')}</div>
        )}
        {st.error && <div className="sp-error"><Icon name="warning" size={14} />{st.error}</div>}

        <div className="label sp-sec">{t('spotify.account.quality')}</div>
        <div className="sp-row">
          {[320, 160, 96].map((k) => (
            <button key={k} className={`btn btn-sm ${st.bitrate === k ? 'btn-primary' : ''}`}
              onClick={() => void spotify.setBitrate(k).then(refreshStatus)}>{k === 320 ? t('spotify.account.qHigh') : k === 160 ? t('spotify.account.qNormal') : t('spotify.account.qLow')}</button>
          ))}
        </div>
        <p className="sp-note">{t('spotify.account.qualityNote')}</p>

        <ClientIdSection />

        <div className="sp-row sp-sec">
          <button className="btn" onClick={() => void logout()}>{t('spotify.account.logout')}</button>
        </div>
      </div>
    </div>
  );
}

function ClientIdSection() {
  const t = useT();
  const st = useSpotify((s) => s.status);
  const [v, setV] = useState(st?.clientId ?? '');
  if (!st) return null;
  const save = async () => {
    try { await spotify.setClientId(v.trim() || null); await refreshStatus(); toast(v.trim() ? t('spotify.cid.saved') : t('spotify.cid.removed')); }
    catch (e) { toast(e instanceof Error ? e.message : String(e)); }
  };
  return (
    <>
      <div className="label sp-sec">{t('spotify.cid.title')}</div>
      <p className="sp-note">
        {t('spotify.cid.intro')}
      </p>
      <ol className="sp-steps">
        <li>{t('spotify.cid.step1')}</li>
        <li>{tn(t('spotify.cid.step2'), { uri: <code className="mono">{SPOTIFY_CUSTOM_REDIRECT}</code> })}</li>
        <li>{t('spotify.cid.step3')}</li>
      </ol>
      <div className="sp-row">
        <label className="field sp-cid"><input value={v} onChange={(e) => setV(e.target.value)} placeholder={t('spotify.cid.placeholder')} spellCheck={false} className="mono" /></label>
        <button className="btn btn-sm" onClick={() => void save()}>{t('common.action.save')}</button>
        {st.clientId && (st.loggingIn
          ? <button className="btn btn-sm" onClick={() => void spotify.cancelLogin()}>{t('common.action.cancel')}</button>
          : <button className="btn btn-sm btn-primary" onClick={() => void login(true)}>{st.clientIdConnected ? t('spotify.cid.reconnect') : t('spotify.cid.connect')}</button>)}
      </div>
      {st.clientId && <p className="sp-note">{st.clientIdConnected ? t('spotify.cid.connected') : t('spotify.cid.savedNotConnected')}</p>}
    </>
  );
}
