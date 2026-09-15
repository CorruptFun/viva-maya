import { beforeEach, describe, expect, it } from 'vitest'
import { PACE_BASE_FPS, PACE_CALM_FPS, isPaced, pace, paceFor, resetFramePace, setCalm } from './framepace'

describe('framepace', () => {
  beforeEach(() => resetFramePace())

  it('only paces a board that is BOTH calm and idle', () => {
    expect(paceFor(false, false)).toBe(PACE_BASE_FPS)
    expect(paceFor(true, false)).toBe(PACE_BASE_FPS) // settled board, finger still on it
    expect(paceFor(false, true)).toBe(PACE_BASE_FPS) // idle hands, but a cascade / card / deal in flight
    expect(paceFor(true, true)).toBe(PACE_CALM_FPS)
  })

  it('the calm rate clears the two-frame boundary on 60, 90 and 120Hz displays', () => {
    // Phaser steps once the accumulated delta reaches 1000/fps; two 60Hz frames, three 90Hz frames
    // and four 120Hz frames must all clear it, and one fewer must not.
    const rate = 1000 / PACE_CALM_FPS
    for (const hz of [60, 90, 120]) {
      const frame = 1000 / hz
      const need = Math.ceil(rate / frame)
      expect(need * frame).toBeGreaterThanOrEqual(rate + 1) // ≥1ms of slack for smoothing jitter
      expect((need - 1) * frame).toBeLessThan(rate)
      expect(hz / need).toBe(30)
    }
  })

  it('writes the loop rate only when it changes, and leaves a loop without the field alone', () => {
    const loop = { hasFpsLimit: true, _limitRate: 1000 / PACE_BASE_FPS }
    expect(pace(loop, true)).toBe(PACE_BASE_FPS)
    expect(isPaced()).toBe(false)
    setCalm(true)
    expect(pace(loop, true)).toBe(PACE_CALM_FPS)
    expect(loop._limitRate).toBeCloseTo(1000 / PACE_CALM_FPS)
    expect(isPaced()).toBe(true)
    // A touch: idle drops, the very next evaluation restores the base rate.
    expect(pace(loop, false)).toBe(PACE_BASE_FPS)
    expect(loop._limitRate).toBeCloseTo(1000 / PACE_BASE_FPS)
    // A loop that is not in limited-step mode is never written.
    const plain: { hasFpsLimit: boolean; _limitRate?: number } = { hasFpsLimit: false }
    setCalm(true)
    pace(plain, true)
    expect(plain._limitRate).toBeUndefined()
    pace(undefined, true) // no loop at all — must not throw
  })

  it('a scene leaving the board un-calms it', () => {
    const loop = { hasFpsLimit: true, _limitRate: 1000 / PACE_BASE_FPS }
    setCalm(true)
    pace(loop, true)
    setCalm(false) // GameScene shutdown
    expect(pace(loop, true)).toBe(PACE_BASE_FPS)
  })
})
