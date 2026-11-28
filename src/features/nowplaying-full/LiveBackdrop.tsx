/**
 * Live background of the fullscreen «Сейчас играет» (settings: npCoverBg + npBgLive, reaction npBgReact).
 * User request: an animated gradient in the cover's colours that reacts to the music and is very beautiful.
 *
 *   cover 32×32 → livePalette.ts (5 colours, shaped for dark / light) → linear RGB uniforms, tweened ≈1.2 s
 *   shared beat state (features/transport/beat.ts: the waveform pulse's beats) → bass / mid / high / level followers
 *   → one WebGL fragment shader: 4 soft colour fields drifting on slow Lissajous paths over a base colour,
 *     domain-warped by gradient noise. Bass widens field 1 and deepens the warp, mids widen field 2 and stir
 *     the fine warp, highs widen field 3, beats swell field 4, zoom the whole picture in a touch, brighten it
 *     and make the glow behind the cover bloom. Loudness speeds up the flow (phase is integrated, so a speed
 *     change never jumps). A vignette + a wash towards --bg keep the text readable; dithering kills banding.
 *
 * Perf: the canvas renders at half the CSS size (≤ 1280 px wide) and is stretched — the picture is smooth by
 * nature, so the upscale is invisible; one full-screen triangle, ≈0.3 ms GPU at 1080p. The loop (shared ticker)
 * runs while playing and while things settle after a pause; paused + settled → no frames at all. «Анимации» off
 * or OS reduced motion → a still frame redrawn only on changes. No WebGL / context failure → `onFail()` and the
 * parent shows the old blurred-cover backdrop.
 */
import { memo, useEffect, useRef } from 'react';
import { api } from '@/api';
import { addTick, onThemeChange } from '@/lib/canvas';
import { rgb, type Rgb } from '@/lib/contrast';
import { motionOn } from '@/lib/motion';
import { usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { useVizStream } from '@/features/nowplaying/vizStream';
import { beatState } from '@/features/transport/beat';
import { coverPalette, fallbackPalette, PALETTE_SIZE } from './livePalette';

// ------------------------------------------------------------------ tuning (all the knobs in one place)
const LIVE = {
  /** Backing-store scale vs CSS px, and its width cap. */
  scale: 0.5,
  maxW: 1280,
  /** Palette tween time constant (s). */
  colorTau: 0.45,
  /** Flow speed (phase units / s): idle-playing base + extra at full loudness; settle time constant (s). */
  speed: 0.9,
  speedLoud: 1.4,
  speedTau: 0.9,
  /** Band followers: attack / release (s). Bands: bass 0–7 (≈31–110 Hz), mid 8–21, high 22–35. */
  attack: 0.035,
  release: 0.28,
  /** Wash towards --bg (text contrast) per mode. */
  washDark: 0.3,
  washLight: 0.34,
  /** Reaction presets multiply every music-driven amplitude. */
  react: { off: 0, soft: 0.55, strong: 1 } as Record<'off' | 'soft' | 'strong', number>,
};

const VERT = `attribute vec2 aPos;varying vec2 vUv;void main(){vUv=aPos*0.5+0.5;gl_Position=vec4(aPos,0.0,1.0);}`;

const FRAG = `
precision highp float;
varying vec2 vUv;
uniform vec2 uRes;
uniform float uT;
uniform vec3 uC[5];
uniform vec4 uE;      // bass, mid, high, level (0..1, already scaled by the reaction preset)
uniform float uBeat;  // 0..1 beat envelope (scaled)
uniform vec3 uBg;
uniform float uWash;
uniform float uDark;
uniform vec2 uFocus;  // cover centre in p-space

vec2 hash(vec2 p){p=vec2(dot(p,vec2(127.1,311.7)),dot(p,vec2(269.5,183.3)));return -1.0+2.0*fract(sin(p)*43758.5453123);}
float noise(vec2 p){
  vec2 i=floor(p),f=fract(p),u=f*f*(3.0-2.0*f);
  return mix(mix(dot(hash(i),f),dot(hash(i+vec2(1.0,0.0)),f-vec2(1.0,0.0)),u.x),
             mix(dot(hash(i+vec2(0.0,1.0)),f-vec2(0.0,1.0)),dot(hash(i+vec2(1.0,1.0)),f-vec2(1.0,1.0)),u.x),u.y);
}
float field(vec2 p,vec2 c,float r){vec2 d=p-c;return exp(-dot(d,d)/(r*r));}

void main(){
  float asp=uRes.x/uRes.y;
  vec2 p=vUv-0.5;p.x*=asp;
  // beats and bass pull the picture towards the viewer a touch
  p*=1.0-0.055*uBeat-0.025*uE.x;
  float t=uT;
  // domain warp: a slow large swirl (bass deepens it) + a finer stir (mids)
  vec2 q=vec2(noise(p*1.25+vec2(0.0,t*0.11)),noise(p*1.25+vec2(5.2,-t*0.09)));
  vec2 w=p+(0.24+0.30*uE.x)*q;
  w+=(0.07+0.10*uE.y)*vec2(noise(w*2.7-t*0.17),noise(w*2.7+vec2(3.7,0.0)+t*0.15));
  float span=max(asp,1.0);
  vec2 c1=vec2(0.40*span*sin(t*0.13),0.30*cos(t*0.11+1.3));
  vec2 c2=vec2(0.42*span*sin(t*0.09+2.1),0.32*sin(t*0.12+4.0));
  vec2 c3=vec2(0.36*span*cos(t*0.07+3.3),0.28*sin(t*0.15+0.7));
  vec2 c4=vec2(0.30*span*sin(t*0.16+5.1),0.34*cos(t*0.08+2.4));
  float r=0.27*span;
  float w1=field(w,c1,r*(0.95+0.55*uE.x));
  float w2=field(w,c2,r*(0.85+0.50*uE.y));
  float w3=field(w,c3,r*(0.75+0.50*uE.z));
  float w4=field(w,c4,r*(0.70+0.65*uBeat));
  // sharper pools: squared weights keep each colour itself instead of averaging into one tone
  w1*=w1;w2*=w2;w3*=w3;w4*=w4;
  float w0=0.05;
  // the base field is the cover's main colour, deepened on dark themes / softened on light ones → depth
  vec3 base=mix(uC[0]*0.55,mix(uC[0],uBg,0.35),1.0-uDark);
  vec3 col=(base*w0+uC[1]*w1+uC[2]*w2+uC[3]*w3+uC[4]*w4)/(w0+w1+w2+w3+w4);
  // the main colour also flows through as a fifth, slower pool
  vec2 c0=vec2(0.34*span*cos(t*0.05+1.0),0.26*sin(t*0.06+2.0));
  col=mix(col,uC[0],0.55*field(w,c0,r*1.1));
  // glow behind the cover, blooming with the beat
  vec2 fd=p-uFocus;
  float g=exp(-dot(fd,fd)/(0.16+0.10*uBeat))*(0.10+0.10*uE.w+0.38*uBeat);
  col+=mix(uC[1],uC[2],0.5)*g*mix(0.55,1.0,uDark);
  // loudness + beat: brighter on dark themes, deeper colour on light ones
  float lift=0.10*uE.w+0.24*uBeat;
  col*=1.0+lift*mix(-0.30,1.35,uDark);
  // vignette + wash towards the theme background keep the text readable
  float v=smoothstep(0.30,1.05,length((vUv-0.5)*vec2(1.0,1.15))*1.35);
  col=mix(col,uBg,clamp(uWash+v*mix(0.22,0.55,uDark),0.0,1.0));
  col=pow(max(col,vec3(0.0)),vec3(1.0/2.2));
  // dither (kills 8-bit banding in the slow gradients)
  col+=(fract(sin(dot(gl_FragCoord.xy+fract(t*7.0)*91.0,vec2(12.9898,78.233)))*43758.5453)-0.5)/255.0;
  gl_FragColor=vec4(col,1.0);
}`;

const toLin = (c: Rgb): [number, number, number] => [(c[0] / 255) ** 2.2, (c[1] / 255) ** 2.2, (c[2] / 255) ** 2.2];

// ------------------------------------------------------------------ palette loading (cached per cover + mode)
const palettes = new Map<string, Rgb[] | null>();

function loadCoverPalette(key: string, mode: 'dark' | 'light'): Promise<Rgb[] | null> {
  const id = `${key}|${mode}`;
  if (palettes.has(id)) return Promise.resolve(palettes.get(id)!);
  const url = api.coverUrl(key, 64);
  if (!url) return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous'; // covers are served with Access-Control-Allow-Origin: *
    img.decoding = 'async';
    const done = (p: Rgb[] | null) => { if (palettes.size > 200) palettes.clear(); palettes.set(id, p); resolve(p); };
    img.onload = () => {
      try {
        const c = document.createElement('canvas'); c.width = 32; c.height = 32;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        if (!ctx) { done(null); return; }
        ctx.drawImage(img, 0, 0, 32, 32);
        done(coverPalette(ctx.getImageData(0, 0, 32, 32).data, mode));
      } catch { done(null); }
    };
    img.onerror = () => done(null);
    img.src = url;
  });
}

function themePalette(mode: 'dark' | 'light'): Rgb[] {
  const cs = getComputedStyle(document.documentElement);
  return fallbackPalette(['--acc', '--acc2', '--s3', '--vu2', '--s2'].map((k) => cs.getPropertyValue(k)), mode);
}
function themeBg(): Rgb {
  const v = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  try { return /^#[0-9a-f]{3,6}$/i.test(v) ? rgb(v) : [0, 0, 0]; } catch { return [0, 0, 0]; }
}

// ------------------------------------------------------------------ GL plumbing
interface Gl {
  gl: WebGLRenderingContext;
  u: Record<'res' | 't' | 'c' | 'e' | 'beat' | 'bg' | 'wash' | 'dark' | 'focus', WebGLUniformLocation | null>;
}

function initGl(canvas: HTMLCanvasElement): Gl | null {
  const gl = canvas.getContext('webgl', { alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: false, powerPreference: 'low-power', preserveDrawingBuffer: false });
  if (!gl || gl.isContextLost()) return null;
  try { return setupGl(gl); } catch (e) {
    // a broken shader path must not keep the context alive until GC (the browser caps live contexts at ≈16)
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    throw e;
  }
}

function setupGl(gl: WebGLRenderingContext): Gl {
  const sh = (type: number, src: string) => {
    const s = gl.createShader(type)!; gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(`live backdrop shader: ${gl.getShaderInfoLog(s)}`);
    return s;
  };
  const prog = gl.createProgram()!;
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(`live backdrop link: ${gl.getProgramInfoLog(prog)}`);
  gl.useProgram(prog);
  const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW); // one big triangle
  const loc = gl.getAttribLocation(prog, 'aPos'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const U = (n: string) => gl.getUniformLocation(prog, n);
  return { gl, u: { res: U('uRes'), t: U('uT'), c: U('uC'), e: U('uE'), beat: U('uBeat'), bg: U('uBg'), wash: U('uWash'), dark: U('uDark'), focus: U('uFocus') } };
}

// ------------------------------------------------------------------ component
export const LiveBackdrop = memo(function LiveBackdrop({ coverKey, onFail }: { coverKey: string | null; onFail: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const react = useSettings((s) => s.npBgReact);
  const mode = useSettings((s) => s.mode);
  const style = useSettings((s) => s.style);
  useVizStream(react !== 'off');
  // The render loop lives in one effect; the props below reach it through refs.
  const api$ = useRef<{ setPalette: (p: Rgb[], instant: boolean) => void; refreshTheme: () => void } | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current!;
    let g: Gl | null = null;
    try { g = initGl(canvas); } catch (e) { console.warn(String(e)); g = null; }
    if (!g) { onFail(); return; }

    const cur = new Float32Array(PALETTE_SIZE * 3), tgt = new Float32Array(PALETTE_SIZE * 3);
    let bg = toLin(themeBg()), dark = useSettings.getState().mode === 'dark' ? 1 : 0;
    let havePalette = false;
    const st = { t: 20 + Math.random() * 60, speed: 0, bass: 0, mid: 0, high: 0, level: 0, beat: 0, focus: [-0.3, 0] as [number, number] };
    let lastNow = 0, lost = false, stop: (() => void) | null = null;

    const draw = () => {
      if (!g || lost) return;
      const { gl, u } = g;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(u.res, canvas.width, canvas.height);
      gl.uniform1f(u.t, st.t);
      gl.uniform3fv(u.c, cur);
      gl.uniform4f(u.e, st.bass, st.mid, st.high, st.level);
      gl.uniform1f(u.beat, st.beat);
      gl.uniform3f(u.bg, bg[0], bg[1], bg[2]);
      gl.uniform1f(u.wash, dark ? LIVE.washDark : LIVE.washLight);
      gl.uniform1f(u.dark, dark);
      gl.uniform2f(u.focus, st.focus[0], st.focus[1]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };

    const follow = (cur0: number, target: number, dt: number) => cur0 + (target - cur0) * (1 - Math.exp(-dt / (target > cur0 ? LIVE.attack : LIVE.release)));

    const tick = (now: number) => {
      const dt = lastNow ? Math.min(0.1, (now - lastNow) / 1000) : 1 / 60;
      lastNow = now;
      const moving = motionOn();
      const playing = usePlayer.getState().status === 'playing';
      const k = LIVE.react[useSettings.getState().npBgReact] ?? 0;
      // music: the shared beat / band state (features/transport/beat.ts) — the same beats as the waveform pulse
      const m = beatState(now);
      const live = k > 0 && playing && m.live;
      st.bass = follow(st.bass, live ? Math.min(1, m.bass * 1.25) * k : 0, dt);
      st.mid = follow(st.mid, live ? Math.min(1, m.mid * 1.35) * k : 0, dt);
      st.high = follow(st.high, live ? Math.min(1, m.high * 1.6) * k : 0, dt);
      st.level = follow(st.level, live ? Math.min(1, m.breathe * 2.8) * k : 0, dt);
      st.beat = live ? m.env * k : follow(st.beat, 0, dt);
      // flow
      const target = playing ? LIVE.speed + LIVE.speedLoud * st.level : 0;
      st.speed += (target - st.speed) * (1 - Math.exp(-dt / LIVE.speedTau));
      if (moving) st.t += st.speed * dt;
      // colours
      let settling = false;
      const a = moving ? 1 - Math.exp(-dt / LIVE.colorTau) : 1;
      for (let i = 0; i < cur.length; i++) { const d = tgt[i] - cur[i]; if (Math.abs(d) > 0.0005) { cur[i] += d * a; settling = true; } else cur[i] = tgt[i]; }
      draw();
      const busy = moving && (playing || st.speed > 0.003 || st.beat > 0.003 || st.bass + st.mid + st.high + st.level > 0.004);
      if (!busy && !settling) { stop?.(); stop = null; lastNow = 0; }
    };
    const wake = () => { if (!stop && !lost) stop = addTick(tick); };

    const setPalette = (p: Rgb[], instant: boolean) => {
      p.slice(0, PALETTE_SIZE).forEach((c, i) => { const l = toLin(c); tgt.set(l, i * 3); });
      if (instant || !havePalette || !motionOn()) cur.set(tgt);
      havePalette = true;
      wake();
    };
    const refreshTheme = () => { bg = toLin(themeBg()); dark = useSettings.getState().mode === 'dark' ? 1 : 0; wake(); };
    api$.current = { setPalette, refreshTheme };

    // size + where the cover is (glow centre); layout is read only on resize
    const measure = () => {
      const r = canvas.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const w = Math.min(LIVE.maxW, Math.max(2, Math.round(r.width * LIVE.scale)));
      const h = Math.max(2, Math.round((w * r.height) / r.width));
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      const cov = canvas.closest('.npf')?.querySelector('.npf-cover')?.getBoundingClientRect();
      if (cov && cov.width) {
        const cx = (cov.left + cov.width / 2 - r.left) / r.width - 0.5, cy = 0.5 - (cov.top + cov.height / 2 - r.top) / r.height;
        st.focus = [cx * (r.width / r.height), cy];
      }
      draw(); wake();
    };
    const ro = new ResizeObserver(measure); ro.observe(canvas);
    measure();

    const unPlayer = usePlayer.subscribe((n, p) => { if (n.status !== p.status) wake(); });
    const unSettings = useSettings.subscribe((n, p) => { if (n.npBgReact !== p.npBgReact || n.animations !== p.animations) wake(); });
    const unTheme = onThemeChange(refreshTheme);
    const onLost = (e: Event) => { e.preventDefault(); lost = true; stop?.(); stop = null; };
    const onRestored = () => { try { g = initGl(canvas); } catch { g = null; } if (!g) { onFail(); return; } lost = false; measure(); };
    canvas.addEventListener('webglcontextlost', onLost);
    canvas.addEventListener('webglcontextrestored', onRestored);
    return () => {
      stop?.(); ro.disconnect(); unPlayer(); unSettings(); unTheme(); api$.current = null;
      canvas.removeEventListener('webglcontextlost', onLost);
      canvas.removeEventListener('webglcontextrestored', onRestored);
      // Free the GPU context right away when the canvas is really gone (the view toggles often; contexts are a
      // limited resource). A re-run of this effect on the SAME canvas (StrictMode, hot reload) must keep it —
      // getContext() would hand back the lost context.
      const gl = g?.gl;
      queueMicrotask(() => { if (!canvas.isConnected) gl?.getExtension('WEBGL_lose_context')?.loseContext(); });
    };
    // onFail is stable (useCallback in the parent); everything else flows through refs / stores.
  }, [onFail]);

  // Palette: the cover's colours (or the theme's when there is no cover / the image fails), per mode.
  useEffect(() => {
    let alive = true;
    const m = mode === 'light' ? 'light' : 'dark';
    // theme change: re-read surfaces after applyTheme has updated <html> (next microtask)
    queueMicrotask(() => {
      if (!alive) return;
      api$.current?.refreshTheme();
      if (!coverKey) { api$.current?.setPalette(themePalette(m), false); return; }
      void loadCoverPalette(coverKey, m).then((p) => { if (alive) api$.current?.setPalette(p ?? themePalette(m), false); });
    });
    return () => { alive = false; };
  }, [coverKey, mode, style]);

  return <canvas ref={canvasRef} className="npf-live" aria-hidden />;
});
