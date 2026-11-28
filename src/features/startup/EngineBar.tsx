/** «Аудиодвижок остановился — Перезапустить»: shown only while the engine is down (see ./engine.ts). Browser mock: `?enginedown=1`. */
import { restartEngine, useEngine } from './engine';
import './startup.css';

export function EngineBar() {
  const alive = useEngine((s) => s.alive);
  const restarting = useEngine((s) => s.restarting);
  if (alive) return null;
  return (
    <div className="engine-bar" role="alert" data-engine-down>
      <span className="engine-bar-text">Аудиодвижок остановился</span>
      <button className="engine-bar-btn" disabled={restarting} onClick={() => void restartEngine()}>{restarting ? 'Перезапускаю…' : 'Перезапустить'}</button>
    </div>
  );
}
