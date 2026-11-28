/**
 * Spotify connect screen (logged out) and account page: user, streaming status, stream quality,
 * optional own Client ID (Web API only) with the setup instruction, logout.
 */
import { useState } from 'react';
import { SPOTIFY_CUSTOM_REDIRECT, spotify } from '@/api/spotify';
import { Icon } from '@/components/Icon';
import { login, logout, refreshStatus, useSpotify } from '@/store/spotify';
import { toast } from '@/store/ui';
import './spotify.css';

const STREAM: Record<string, string> = { idle: 'не подключено', connecting: 'подключение…', ready: 'готово', error: 'ошибка' };

export function SpotifyConnect() {
  const st = useSpotify((s) => s.status);
  const busy = !!st?.loggingIn;
  return (
    <div className="pl-view sp-view">
      <div className="sp-page">
        <div className="label">Spotify</div>
        <h1 className="h1 sp-title">Подключите Spotify</h1>
        <p className="sp-text">
          Ваши плейлисты, «Любимые треки» и альбомы появятся здесь — в той же таблице, с очередью, эквалайзером,
          спектром и выводом на ваш ЦАП (WASAPI, в том числе эксклюзивный режим). Приложение Spotify при этом
          не нужно. Для воспроизведения нужен Spotify Premium.
        </p>
        <div className="sp-row">
          {busy ? (
            <>
              <button className="btn btn-primary" disabled>Ожидаем вход в браузере…</button>
              <button className="btn" onClick={() => void spotify.cancelLogin()}>Отмена</button>
            </>
          ) : (
            <button className="btn btn-primary" onClick={() => void login(false)}><Icon name="target" size={14} />Войти через браузер</button>
          )}
        </div>
        {st?.error && <div className="sp-error"><Icon name="warning" size={14} />{st.error}</div>}
        <p className="sp-note">
          Откроется страница входа Spotify в браузере. Пароль вводится только на сайте Spotify — Riff его не видит.
          Ключи доступа хранятся в папке data/spotify рядом с программой.
        </p>
      </div>
    </div>
  );
}

export function SpotifyAccount() {
  const st = useSpotify((s) => s.status);
  if (!st) return null;
  const u = st.user;
  return (
    <div className="pl-view sp-view">
      <div className="sp-page">
        <div className="label">Spotify · аккаунт</div>
        <h1 className="h1 sp-title">{u?.name ?? 'Spotify'}</h1>
        <div className="sp-kv mono">
          <span>Подписка</span><b>{u?.product ? (u.product === 'premium' ? 'Premium' : u.product) : '—'}</b>
          <span>Страна</span><b>{u?.country ?? '—'}</b>
          <span>Поток</span><b className={st.streaming === 'error' ? 'sp-bad' : ''}>{STREAM[st.streaming] ?? st.streaming}</b>
        </div>
        {u?.product && u.product !== 'premium' && (
          <div className="sp-error"><Icon name="warning" size={14} />Воспроизведение через Riff доступно только с Spotify Premium.</div>
        )}
        {st.error && <div className="sp-error"><Icon name="warning" size={14} />{st.error}</div>}

        <div className="label sp-sec">Качество потока</div>
        <div className="sp-row">
          {[320, 160, 96].map((k) => (
            <button key={k} className={`btn btn-sm ${st.bitrate === k ? 'btn-primary' : ''}`}
              onClick={() => void spotify.setBitrate(k).then(refreshStatus)}>{k === 320 ? 'Высокое · 320' : k === 160 ? 'Обычное · 160' : 'Экономия · 96'}</button>
          ))}
        </div>
        <p className="sp-note">OGG Vorbis, 44,1 кГц. Lossless (FLAC) сторонним плеерам Spotify пока не отдаёт.</p>

        <ClientIdSection />

        <div className="sp-row sp-sec">
          <button className="btn" onClick={() => void logout()}>Выйти из Spotify</button>
        </div>
      </div>
    </div>
  );
}

function ClientIdSection() {
  const st = useSpotify((s) => s.status);
  const [v, setV] = useState(st?.clientId ?? '');
  if (!st) return null;
  const save = async () => {
    try { await spotify.setClientId(v.trim() || null); await refreshStatus(); toast(v.trim() ? 'Client ID сохранён' : 'Client ID удалён'); }
    catch (e) { toast(e instanceof Error ? e.message : String(e)); }
  };
  return (
    <>
      <div className="label sp-sec">Свой Client ID (необязательно)</div>
      <p className="sp-note">
        Нужен, только если Spotify часто отвечает «слишком много запросов». Тогда плейлисты и поиск пойдут через
        ваше собственное приложение Spotify:
      </p>
      <ol className="sp-steps">
        <li>Откройте developer.spotify.com/dashboard и войдите тем же аккаунтом.</li>
        <li>Create app → любое имя; Redirect URI ровно <code className="mono">{SPOTIFY_CUSTOM_REDIRECT}</code>; API: Web API.</li>
        <li>Скопируйте Client ID сюда, сохраните и нажмите «Подключить».</li>
      </ol>
      <div className="sp-row">
        <label className="field sp-cid"><input value={v} onChange={(e) => setV(e.target.value)} placeholder="32 символа" spellCheck={false} className="mono" /></label>
        <button className="btn btn-sm" onClick={() => void save()}>Сохранить</button>
        {st.clientId && (st.loggingIn
          ? <button className="btn btn-sm" onClick={() => void spotify.cancelLogin()}>Отмена</button>
          : <button className="btn btn-sm btn-primary" onClick={() => void login(true)}>{st.clientIdConnected ? 'Переподключить' : 'Подключить'}</button>)}
      </div>
      {st.clientId && <p className="sp-note">{st.clientIdConnected ? 'Подключён: Web API идёт через ваш Client ID.' : 'Сохранён, но не подключён.'}</p>}
    </>
  );
}
