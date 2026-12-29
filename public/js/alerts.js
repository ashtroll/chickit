// Sound and vibration alerts for staff screens (butcher board, rider panel).
// Browsers only allow audio after a user gesture, so the audio context is
// created on a click and the sound button doubles as the "unlock" control.
import { el } from './lib.js';

export function createAlerts(storageKey) {
  let audioCtx = null;
  const enabled = () => localStorage.getItem(storageKey) !== 'off';

  function unlock() {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      audioCtx = new Ctx();
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();
  }

  function beep() {
    if (!enabled() || !audioCtx || audioCtx.state !== 'running') return;
    const now = audioCtx.currentTime;
    [0, 0.22].forEach((offset) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'square';
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.0001, now + offset);
      gain.gain.exponentialRampToValueAtTime(0.25, now + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.16);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + 0.18);
    });
  }

  /** Beep plus a vibration pattern on phones that support it. */
  function alert() {
    beep();
    if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  }

  /**
   * New-order ring, made for a noisy counter and unlike any phone tone: a
   * rooster's crow (Chickit's own mark) followed by two strikes of a shop
   * counter bell. About 3 seconds, with a long vibration. Drawn live with Web
   * Audio, so there is no sound file to load.
   */
  function ring() {
    if (navigator.vibrate) navigator.vibrate([500, 120, 500, 120, 900]);
    if (!enabled() || !audioCtx || audioCtx.state !== 'running') return;
    const t = audioCtx.currentTime + 0.02;
    // A compressor keeps it loud without crackling on small phone speakers.
    const master = audioCtx.createDynamicsCompressor();
    master.threshold.value = -18;
    master.ratio.value = 6;
    master.attack.value = 0.003;
    master.release.value = 0.2;
    const volume = audioCtx.createGain();
    volume.gain.value = 0.95;
    master.connect(volume).connect(audioCtx.destination);
    crow(t, master);
    bell(t + 1.5, master);
    bell(t + 1.82, master);
  }

  /** "Cock-a-doodle-doooo": five syllables, the last one long and wavering. */
  function crow(t0, out) {
    const voice = audioCtx.createOscillator();
    voice.type = 'sawtooth';
    // Two resonances shape the buzz into a throaty, bird-like call.
    const low = audioCtx.createBiquadFilter();
    low.type = 'bandpass';
    low.frequency.value = 1150;
    low.Q.value = 2.5;
    const high = audioCtx.createBiquadFilter();
    high.type = 'bandpass';
    high.frequency.value = 2500;
    high.Q.value = 4;
    const highLevel = audioCtx.createGain();
    highLevel.gain.value = 0.6;
    const env = audioCtx.createGain();
    env.gain.value = 0;
    voice.connect(low).connect(env);
    voice.connect(high).connect(highLevel).connect(env);
    env.connect(out);

    // Vibrato, only on the long last note.
    const lfo = audioCtx.createOscillator();
    lfo.frequency.value = 7;
    const depth = audioCtx.createGain();
    depth.gain.value = 0;
    lfo.connect(depth).connect(voice.frequency);

    const f = voice.frequency;
    const g = env.gain;
    const syllables = [
      // start, length, pitch from, pitch to
      [0.0, 0.11, 560, 660],
      [0.14, 0.09, 640, 560],
      [0.26, 0.12, 720, 860],
      [0.41, 0.1, 820, 720],
    ];
    f.setValueAtTime(560, t0);
    g.setValueAtTime(0.0001, t0);
    for (const [at, len, from, to] of syllables) {
      const s0 = t0 + at;
      f.setValueAtTime(from, s0);
      f.linearRampToValueAtTime(to, s0 + len);
      g.setValueAtTime(0.0001, s0);
      g.exponentialRampToValueAtTime(1, s0 + 0.018);
      g.setValueAtTime(1, s0 + len - 0.02);
      g.exponentialRampToValueAtTime(0.0001, s0 + len);
    }
    const last = t0 + 0.55;
    f.setValueAtTime(860, last);
    f.linearRampToValueAtTime(1010, last + 0.14); // the rise into "doooo"
    f.setValueAtTime(1010, last + 0.5);
    f.exponentialRampToValueAtTime(640, last + 0.82); // and the falling tail
    g.setValueAtTime(0.0001, last);
    g.exponentialRampToValueAtTime(1, last + 0.03);
    g.setValueAtTime(1, last + 0.6);
    g.exponentialRampToValueAtTime(0.0001, last + 0.85);
    depth.gain.setValueAtTime(0, last + 0.12);
    depth.gain.linearRampToValueAtTime(28, last + 0.3);

    voice.start(t0);
    lfo.start(t0);
    voice.stop(last + 0.9);
    lfo.stop(last + 0.9);
  }

  /** One strike of a counter bell: bright, metallic overtones that ring out. */
  function bell(t0, out) {
    const base = 1320;
    [
      [1, 0.55, 1.4],
      [2.76, 0.3, 0.8],
      [5.4, 0.16, 0.45],
      [8.93, 0.08, 0.25],
    ].forEach(([ratio, level, decay]) => {
      const osc = audioCtx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = base * ratio;
      const env = audioCtx.createGain();
      env.gain.setValueAtTime(0.0001, t0);
      env.gain.exponentialRampToValueAtTime(level, t0 + 0.004);
      env.gain.exponentialRampToValueAtTime(0.0001, t0 + decay);
      osc.connect(env).connect(out);
      osc.start(t0);
      osc.stop(t0 + decay + 0.05);
    });
  }

  function button() {
    const btn = el('button', { type: 'button', class: 'btn btn--outline btn--sm', 'aria-pressed': 'false' });
    const sync = () => {
      const on = enabled() && audioCtx?.state === 'running';
      btn.textContent = on ? 'Sound on' : 'Turn sound on';
      btn.setAttribute('aria-pressed', String(on));
      btn.classList.toggle('btn--dark', !on);
    };
    btn.addEventListener('click', () => {
      if (enabled() && audioCtx?.state === 'running') {
        localStorage.setItem(storageKey, 'off');
      } else {
        localStorage.setItem(storageKey, 'on');
        unlock();
        setTimeout(() => {
          ring(); // the butcher hears exactly what a new order sounds like
          sync();
        }, 50);
      }
      sync();
    });
    sync();
    return btn;
  }

  return { unlock, beep, alert, ring, button };
}
