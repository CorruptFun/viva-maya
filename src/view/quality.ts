/**
 * Adaptive quality governor for Viva Maya (E2) — the perf keystone that turns
 * §5's fixed fill-rate budgets into adaptive ones, so full juice can ship on the
 * owner's iPhone 16 Pro Max AND stay 60fps on old hardware from one build.
 *
 * It is a single read-only source of truth that effect code (later phases) will
 * consult to right-size itself:
 *   - `tier()`   → 'high' | 'med' | 'low' coarse quality bucket
 *   - `scale()`  → 0..1 multiplier for particle counts / optional-layer alpha
 *   - `count(n)` → convenience: `n` scaled + rounded for spawn loops
 *   - `idle()`   → true after IDLE_MS of no pointer input (ambient can throttle)
 *   - `fps()`    → smoothed frames-per-second (for a future dev HUD)
 *
 * How it adapts: it samples the per-frame delta into an exponential moving average
 * and steps the tier DOWN when frame time is sustainedly bad and back UP when there
 * is sustained headroom. Hysteresis (asymmetric sustain windows + a cooldown +
 * a neutral dead-band) keeps it from oscillating on the boundary.
 *
 * It ticks off the Phaser game loop (`POST_STEP`), so it naturally stops sampling
 * while the loop is asleep (backgrounded) — no resume spike counts against quality.
 * This phase only WIRES and TICKS the governor; consumption lands in later phases.
 */
import type Phaser from 'phaser'

export type QualityTier = 'high' | 'med' | 'low'

// Phaser is a TYPE-only import here so the governor (and its tests) load Phaser-free, like
// core/apploop: these two are `Phaser.Core.Events.POST_STEP` and `Phaser.CANVAS`.
const POST_STEP = 'poststep'
const CANVAS_RENDERER = 1

/** Immutable read-out of the governor's current state. */
export interface QualitySnapshot {
  readonly tier: QualityTier
  readonly scale: number
  readonly fps: number
  readonly idle: boolean
}

/** Effect-count / alpha multiplier per tier. `high` is a no-op (full richness). */
const TIER_SCALE: Record<QualityTier, number> = {
  high: 1,
  med: 0.66,
  low: 0.4,
}

/** Low → high; index arithmetic drives one-step demotion / promotion. */
const TIER_ORDER: readonly QualityTier[] = ['low', 'med', 'high']

// --- Tuning constants (ms) ---------------------------------------------------
/** EMA smoothing factor for frame delta (higher = more reactive). */
const EMA_ALPHA = 0.1
/** Frames slower than this (≈ < 50fps) count toward a demotion. */
const DEMOTE_MS = 20
/** Frames faster than this (≈ > 58fps) count toward a promotion; the gap to
 *  DEMOTE_MS is a neutral dead-band where neither counter advances. */
const PROMOTE_MS = 17.2
/** Sustained bad time before stepping down — quick to protect the framerate. */
const DEMOTE_SUSTAIN = 1200
/**
 * Sustained good time before stepping up — slow, so we don't ping-pong. 8s, not the original 4:
 * effects read the tier when they are SPAWNED, and a cascade is over in ~4s, so a demotion that
 * promoted itself away after 4 quiet seconds never reached the next blast — the device that just
 * dropped frames met the following cascade back on HIGH, every time.
 */
const PROMOTE_SUSTAIN = 8000
/** Quiet window after any tier change before the next is allowed. */
const COOLDOWN = 1500
/** No-input time before `idle()` flips true. */
const IDLE_MS = 6000
/**
 * Frames longer than this are clamped to it for the average (one frame must never move the EMA by
 * itself), and frames longer than HITCH_MAX_DELTA are ignored entirely as resumes / tab switches.
 * The band between the two is where a big cascade actually lives (100–250ms frames on a struggling
 * phone), and until 2026-09-15 it was thrown away too — the governor discarded exactly the frames
 * that hurt and could only ever see a mild slowdown.
 */
const MAX_SANE_DELTA = 100
const HITCH_MAX_DELTA = 250

/** Device hints `seed()` reads; each is read from the browser when not supplied (tests supply them). */
export interface QualityHints {
  saveData?: boolean
  reducedTransparency?: boolean
  /** `navigator.deviceMemory` in GB (Chromium only; undefined elsewhere). */
  deviceMemory?: number
  /** The game fell back to the Canvas renderer. */
  canvas?: boolean
}

/** Seeds at or below this much RAM start on MED — the low-end Android band. */
const LOW_MEMORY_GB = 2

export class QualityGovernor {
  private _tier: QualityTier = 'high'
  private ema = 1000 / 60 // seed at a healthy 60fps
  private badMs = 0
  private goodMs = 0
  private cooldownMs = 0
  private idleMs = 0
  private _idle = false
  private seeded = false

  // --- Read-only API (safe for any consumer, any phase) ---

  /** Current coarse quality bucket. */
  tier(): QualityTier {
    return this._tier
  }

  /** 0..1 multiplier for particle counts / optional-layer alpha. */
  scale(): number {
    return TIER_SCALE[this._tier]
  }

  /** Scale a base count by the current tier and round — for spawn loops. */
  count(base: number): number {
    return Math.max(0, Math.round(base * this.scale()))
  }

  /**
   * May a DRESSING layer spawn — the optional per-cell / per-wave fill-rate extras (gloss pops,
   * floor dust, the secondary motion, the fly-collect tails, the reel head)? HIGH only. These used
   * to gate on `count(1) > 0`, which is 1 on MED too (round(0.66)), so the MED tier shed none of the
   * things that cost the most and was a ~34% trim of particle counts — LOW was the only real step
   * down, and it sat four seconds of sustained trouble away. Numeric budgets still use `count()`.
   */
  dress(): boolean {
    return this._tier === 'high'
  }

  /** Smoothed frames-per-second (for a dev HUD / diagnostics). */
  fps(): number {
    return this.ema > 0 ? Math.round(1000 / this.ema) : 0
  }

  /** True after IDLE_MS of no pointer input; resets on the next input. */
  idle(): boolean {
    return this._idle
  }

  /** Immutable snapshot of the whole state. */
  snapshot(): QualitySnapshot {
    return { tier: this._tier, scale: this.scale(), fps: this.fps(), idle: this._idle }
  }

  // --- Drive points (called by the installer / tests) ---

  /**
   * Seed the starting tier from cheap device hints. Defaults to HIGH (start rich);
   * only Save-Data or a reduced-transparency preference pull the initial tier down.
   * Idempotent — only the first call takes effect.
   */
  seed(hints: QualityHints = {}): void {
    if (this.seeded) return
    this.seeded = true
    const h = { ...readDeviceHints(), ...hints }
    if (h.saveData) {
      this._tier = 'low'
      return
    }
    // MED is the honest start for hardware that has already told us it is small (≤2GB of RAM is the
    // low-end Android band) or for a device that could not give us WebGL at all — on the Canvas
    // renderer every additive layer is a full compositing pass. The governor still promotes it back
    // to HIGH if the frames say so.
    if (h.reducedTransparency || h.canvas || (h.deviceMemory !== undefined && h.deviceMemory <= LOW_MEMORY_GB)) {
      this._tier = 'med'
    }
  }

  /** Advance the governor by one frame. `deltaMs` is the frame time in ms. */
  tick(rawDeltaMs: number): void {
    // Ignore non-positive deltas and background-resume spikes; clamp the rest so a single long
    // frame never demotes quality on its own, but a RUN of them (a cascade the device cannot keep
    // up with) still counts for what it is.
    if (!(rawDeltaMs > 0) || rawDeltaMs > HITCH_MAX_DELTA) return
    const deltaMs = Math.min(rawDeltaMs, MAX_SANE_DELTA)

    this.ema += (deltaMs - this.ema) * EMA_ALPHA

    // Idle accounting (input resets via noteActivity()).
    this.idleMs += deltaMs
    if (!this._idle && this.idleMs >= IDLE_MS) this._idle = true

    if (this.cooldownMs > 0) this.cooldownMs -= deltaMs

    // Accumulate sustained pressure in one direction; the dead-band resets both.
    if (this.ema > DEMOTE_MS) {
      this.badMs += deltaMs
      this.goodMs = 0
    } else if (this.ema < PROMOTE_MS) {
      this.goodMs += deltaMs
      this.badMs = 0
    } else {
      this.badMs = 0
      this.goodMs = 0
    }

    if (this.cooldownMs > 0) return

    if (this.badMs >= DEMOTE_SUSTAIN) {
      this.step(-1)
    } else if (this.goodMs >= PROMOTE_SUSTAIN) {
      this.step(1)
    }
  }

  /** Register pointer/keyboard activity — clears the idle state. */
  noteActivity(): void {
    this.idleMs = 0
    this._idle = false
  }

  private step(dir: 1 | -1): void {
    const i = TIER_ORDER.indexOf(this._tier)
    const next = TIER_ORDER[i + dir]
    if (!next) return // already at the ceiling / floor
    this._tier = next
    this.badMs = 0
    this.goodMs = 0
    this.cooldownMs = COOLDOWN
  }
}

/** What the browser volunteers about the device; every read is guarded, absent means unknown. */
function readDeviceHints(): QualityHints {
  const out: QualityHints = {}
  try {
    const nav = navigator as unknown as { connection?: { saveData?: boolean }; deviceMemory?: number }
    if (nav.connection?.saveData) out.saveData = true
    if (typeof nav.deviceMemory === 'number') out.deviceMemory = nav.deviceMemory
    if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-transparency: reduce)').matches) {
      out.reducedTransparency = true
    }
  } catch {
    // no navigator / matchMedia — nothing known
  }
  return out
}

/** The process-wide governor singleton. Read from anywhere; ticked from `main.ts`. */
export const quality = new QualityGovernor()

/**
 * Wire the governor to the running game: tick it every frame off `POST_STEP`, and
 * reset the idle timer on any pointer/keyboard/wheel/touch input. Seeds the initial
 * tier from device hints. Returns a disposer that unhooks everything.
 */
export function installQualityGovernor(game: Phaser.Game, opts: { paused?: () => boolean } = {}): () => void {
  quality.seed({ canvas: game.renderer?.type === CANVAS_RENDERER })

  // `paused` — true while core/framepace holds the loop at its calm rate. A paced step is ~33ms by
  // design, not because the device is slow; sampling it would demote the tier on every quiet board.
  const onStep = (_time: number, delta: number): void => {
    if (opts.paused?.()) return
    quality.tick(delta)
  }
  game.events.on(POST_STEP, onStep)

  const onActivity = (): void => quality.noteActivity()
  const activityEvents = ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'keydown', 'touchstart']
  const listenerOpts: AddEventListenerOptions = { passive: true, capture: true }
  if (typeof window !== 'undefined') {
    for (const name of activityEvents) window.addEventListener(name, onActivity, listenerOpts)
  }

  return (): void => {
    game.events.off(POST_STEP, onStep)
    if (typeof window !== 'undefined') {
      for (const name of activityEvents) window.removeEventListener(name, onActivity, listenerOpts)
    }
  }
}
