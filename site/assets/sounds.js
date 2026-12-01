// Alert sounds, made with Web Audio (no sound files). Browsers only allow
// audio after the person has interacted with the page, so unlock() is
// called on the first click or key press.

export const SOUNDS = {
  chime: { label: "Chime", notes: [[880, 0, 0.16], [1320, 0.11, 0.24]], wave: "sine" },
  ping: { label: "Ping", notes: [[1568, 0, 0.18]], wave: "triangle" },
  bell: { label: "Bell", notes: [[1047, 0, 0.3], [1319, 0.09, 0.3], [1568, 0.18, 0.4]], wave: "sine" },
  pop: { label: "Pop", notes: [[520, 0, 0.09, 260]], wave: "sine" },
  knock: { label: "Knock", notes: [[220, 0, 0.08], [196, 0.14, 0.08]], wave: "square", soft: 0.35 },
  blip: { label: "Blip", notes: [[1200, 0, 0.05], [1600, 0.07, 0.05]], wave: "square", soft: 0.3 },
};

let ctx = null;

export function unlock() {
  try {
    ctx ??= new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === "suspended") ctx.resume();
  } catch { ctx = null; }
}

// volume 0..1
export function play(name, volume = 0.6) {
  const s = SOUNDS[name];
  if (!s || volume <= 0) return;
  unlock();
  if (!ctx) return;
  const t0 = ctx.currentTime + 0.01;
  const peak = 0.35 * volume * (s.soft ?? 1);
  for (const [freq, at, dur, to] of s.notes) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = s.wave;
    o.frequency.setValueAtTime(freq, t0 + at);
    if (to) o.frequency.exponentialRampToValueAtTime(to, t0 + at + dur);
    g.gain.setValueAtTime(0.0001, t0 + at);
    g.gain.exponentialRampToValueAtTime(peak, t0 + at + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + dur);
    o.connect(g).connect(ctx.destination);
    o.start(t0 + at);
    o.stop(t0 + at + dur + 0.02);
  }
}
