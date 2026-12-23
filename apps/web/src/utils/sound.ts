// Pure Web Audio API subtle two-tone chimes (zero external audio files)

let audioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!audioCtx) {
    try {
      audioCtx = new Ctor();
    } catch {
      return null;
    }
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function playTone(
  ctx: AudioContext,
  freq: number,
  startOffset: number,
  duration: number,
  volume: number,
  type: OscillatorType = 'sine',
): void {
  const now = ctx.currentTime + startOffset;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();

  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(volume, now + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

  osc.connect(gain);
  gain.connect(ctx.destination);

  osc.start(now);
  osc.stop(now + duration + 0.02);
}

/** Gentle rising two-tone chime for completed AI replies */
export function playCompletedChime(): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  try {
    playTone(ctx, 587.33, 0, 0.16, 0.075, 'sine'); // D5
    playTone(ctx, 880.0, 0.11, 0.24, 0.075, 'sine'); // A5
  } catch {
    // Ignore autoplay restrictions
  }
}

/** Crisp double-chime for needs_attention approval prompts */
export function playAttentionChime(): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  try {
    playTone(ctx, 783.99, 0, 0.13, 0.09, 'triangle'); // G5
    playTone(ctx, 1046.5, 0.14, 0.2, 0.09, 'triangle'); // C6
  } catch {
    // Ignore autoplay restrictions
  }
}
