/** «Аудиодвижок остановился — Перезапустить»: shown only while the engine is down (see ./engine.ts). Browser mock: `?enginedown=1`. */
import { useT } from '@/i18n';
import { restartEngine, useEngine } from './engine';
import './startup.css';

export function EngineBar() {
  const t = useT();
  const alive = useEngine((s) => s.alive);
  const restarting = useEngine((s) => s.restarting);
  if (alive) return null;
  return (
    <div className="engine-bar" role="alert" data-engine-down>
      <span className="engine-bar-text">{t('startup.engine.down')}</span>
      <button className="engine-bar-btn" disabled={restarting} onClick={() => void restartEngine()}>{restarting ? t('startup.engine.restarting') : t('startup.engine.restart')}</button>
    </div>
  );
}
