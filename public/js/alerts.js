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
          beep();
          sync();
        }, 50);
      }
      sync();
    });
    sync();
    return btn;
  }

  return { unlock, beep, alert, button };
}
