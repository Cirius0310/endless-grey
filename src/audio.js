/**
 * Procedural footstep audio — no asset files.
 * Each step is a low-passed white-noise burst (the scuff) plus a short sine
 * thud (the body), with per-step randomisation so repeats don't sound robotic.
 * The AudioContext is created lazily on the first user gesture (autoplay
 * policy); steps before that are silently skipped.
 */
let ctx = null;
let master = null;
let noiseBuf = null;
let muted = false;

export function ensureAudio() {
  if (ctx) {
    if (ctx.state === 'suspended') ctx.resume();
    return;
  }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  ctx = new AC();
  master = ctx.createGain();
  master.gain.value = muted ? 0 : 0.6;
  master.connect(ctx.destination);

  noiseBuf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.25), ctx.sampleRate);
  const data = noiseBuf.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
}

/** One footstep. `running` shifts tempo-independent character, not volume. */
export function footstep(running) {
  if (!ctx || muted || ctx.state !== 'running') return;
  const t = ctx.currentTime;
  const peak = (running ? 0.5 : 0.34) * (0.85 + Math.random() * 0.3);

  const src = ctx.createBufferSource();
  src.buffer = noiseBuf;
  src.playbackRate.value = 0.9 + Math.random() * 0.25;
  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = (running ? 750 : 520) * (0.9 + Math.random() * 0.25);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(peak, t + 0.005);
  g.gain.exponentialRampToValueAtTime(0.0001, t + (running ? 0.09 : 0.13));
  src.connect(filter).connect(g).connect(master);
  src.start(t);
  src.stop(t + 0.25);

  const osc = ctx.createOscillator();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(running ? 92 : 72, t);
  osc.frequency.exponentialRampToValueAtTime(45, t + 0.08);
  const og = ctx.createGain();
  og.gain.setValueAtTime(peak * 0.6, t);
  og.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
  osc.connect(og).connect(master);
  osc.start(t);
  osc.stop(t + 0.1);
}

export function setMuted(m) {
  muted = !!m;
  if (master) master.gain.value = muted ? 0 : 0.6;
}

export function isMuted() {
  return muted;
}