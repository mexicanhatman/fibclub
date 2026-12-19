// Alarm = vibration + beeps + (in app.js) a full-screen flash. Audio is unlocked by any tap.
let ctx = null;
let muted = false;
try { muted = localStorage.getItem('fc_muted') === '1'; } catch { /* storage blocked */ }

export const isMuted = () => muted;
export function setMuted(m) {
  muted = m;
  try { localStorage.setItem('fc_muted', m ? '1' : '0'); } catch { /* ignore */ }
}

export function unlockAudio() {
  try {
    ctx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
  } catch { /* no audio */ }
}
for (const ev of ['pointerdown', 'keydown', 'touchstart']) window.addEventListener(ev, unlockAudio, { passive: true });

function beep(freq, start, dur, type = 'square', gain = 0.25) {
  if (!ctx) return;
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.type = type;
  o.frequency.value = freq;
  const t0 = ctx.currentTime + start;
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(gain, t0 + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  o.connect(g).connect(ctx.destination);
  o.start(t0);
  o.stop(t0 + dur + 0.05);
}

export function alarm() {
  try { navigator.vibrate?.([400, 120, 400, 120, 400, 120, 900]); } catch { /* unsupported (iOS) */ }
  if (muted) return;
  for (let i = 0; i < 4; i++) {
    beep(880, i * 0.32, 0.18);
    beep(660, i * 0.32 + 0.16, 0.14);
  }
}

export function chime() {
  try { navigator.vibrate?.(80); } catch { /* ignore */ }
  if (muted) return;
  beep(523, 0, 0.12, 'triangle');
  beep(659, 0.12, 0.12, 'triangle');
  beep(784, 0.24, 0.25, 'triangle');
}

export function blip() {
  if (muted) return;
  beep(440, 0, 0.1, 'triangle', 0.18);
}
