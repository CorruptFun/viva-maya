/**
 * FRAME PACING — the board renders at half rate while it is settled and untouched.
 *
 * Phaser has no render-on-demand: every requestAnimationFrame steps every tween, walks the whole
 * display list and issues every draw call, whether or not a pixel changed. On the board that is the
 * single largest fixed cost in the game (measured 2026-09-15: ~660 game objects and 157 draw calls a
 * frame at rest on a desktop WebGL context, more on the mobile single-texture pipeline), and the
 * board is where a match-3 player spends most of their time NOT touching the screen — reading the
 * grid, planning the next swap. Those seconds are pure battery.
 *
 * So while the board is CALM (GameScene's state machine says `idle`: no cascade, no deal, no card in
 * flight) AND the player has not touched the screen for `quality`'s idle window, the game loop steps
 * at `PACE_CALM_FPS` instead of the display's refresh rate. Everything that moves at rest — the
 * marquee chase, the ambient breathers, the hint pulse, the idle twinkle — is slow, soft motion that
 * reads identically at 30Hz, and the very first pointer-down puts the rate straight back (the pace is
 * re-evaluated every step, and `quality.noteActivity` fires on a capture-phase window listener before
 * any scene sees the event).
 *
 * ⚠️ TWO THINGS ARE DELIBERATE HERE.
 *  1. It is NOT a global cap. `fps: { limit: 60 }` looked like the obvious battery win for 120Hz
 *     phones, but Phaser's limiter is a plain accumulator: on a 90Hz display it steps every second
 *     frame at 45fps, and on a 60Hz display it is one jittery timestamp away from dropping to 30.
 *     The limit in the config is therefore set ABOVE any display the game runs on, purely to put the
 *     loop into its limited-step mode — the only mode whose rate can be changed at runtime — and the
 *     rate is what this module moves.
 *  2. `calm` is a SCENE fact, not an idle timer. Cascades, the deal-in, Plinko, a slot spin, the win
 *     card and the trophy ceremony all run for longer than the idle window without input, and every
 *     one of them would look worse at 30fps. Only GameScene's `idle` state says "nothing is
 *     happening", so only GameScene reports it, and any other scene leaves the loop alone.
 *
 * The rate is Phaser's `TimeStep#_limitRate` — private, but stable from 3.60 through 3.90, and the
 * public `fpsLimit` is only read in the constructor. `pace()` is written so a loop without the field
 * is left untouched. While paced, the quality governor pauses its sampling (`main.ts`): a 33ms step is
 * the pace, not a slow device, and letting it count would demote the tier on every quiet board.
 */

/** The slice of `Phaser.Core.TimeStep` this needs. */
export interface PaceLoopLike {
  /** Present when the loop runs in limited-step mode; ms between steps. */
  _limitRate?: number
  hasFpsLimit?: boolean
}

/**
 * The config `fps.limit`. Far above any display so the loop steps on every frame until paced; it
 * exists only to select Phaser's limited-step mode (see the header).
 */
export const PACE_BASE_FPS = 240
/**
 * The calm rate. 32, not 30: the limiter compares an accumulated delta against `1000 / fps`, and at
 * exactly 30 two 60Hz frames (33.33ms) sit on the boundary — smoothing jitter tips them under and the
 * loop skips a third frame. 31.25ms clears the boundary on 60, 90 and 120Hz displays alike, and each
 * of them lands on 30 steps a second.
 */
export const PACE_CALM_FPS = 32

/** Pure decision: the step rate for a given moment. */
export function paceFor(calm: boolean, idle: boolean): number {
  return calm && idle ? PACE_CALM_FPS : PACE_BASE_FPS
}

let calmFlag = false
let currentFps = PACE_BASE_FPS

/** GameScene reports its state machine here: true only while the board is settled and playable. */
export function setCalm(calm: boolean): void {
  calmFlag = calm
}

/** True while the loop is stepping at the calm rate — the governor pauses on this. */
export function isPaced(): boolean {
  return currentFps === PACE_CALM_FPS
}

/** Re-evaluate and, if it changed, write the rate. Returns the fps in force. Cheap: called per step. */
export function pace(loop: PaceLoopLike | undefined, idle: boolean): number {
  const fps = paceFor(calmFlag, idle)
  if (fps !== currentFps) {
    currentFps = fps
    if (loop && loop.hasFpsLimit && typeof loop._limitRate === 'number') loop._limitRate = 1000 / fps
  }
  return fps
}

/** Test seam: forget the calm flag and the rate in force. */
export function resetFramePace(): void {
  calmFlag = false
  currentFps = PACE_BASE_FPS
}

/** The slice of `Phaser.Game` the installer needs (kept Phaser-free, like core/apploop). */
export interface PaceGameLike {
  loop?: PaceLoopLike
  events: { on(event: string, fn: (time: number, delta: number) => void): unknown }
}

/**
 * Wire pacing to the game loop: re-evaluate on every `poststep` against the caller's idle signal
 * (`quality.idle()` in main.ts). Nothing to tear down — the loop lives as long as the page.
 */
export function installFramePace(game: PaceGameLike, idle: () => boolean): void {
  game.events.on('poststep', () => {
    pace(game.loop, idle())
  })
}
