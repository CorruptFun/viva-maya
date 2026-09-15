import { describe, expect, it } from 'vitest'
import { QualityGovernor } from './quality'

/** Feed `n` frames of `ms` each. */
function frames(q: QualityGovernor, ms: number, n: number): void {
  for (let i = 0; i < n; i++) q.tick(ms)
}

describe('quality governor', () => {
  it('starts HIGH and only HIGH may dress', () => {
    const q = new QualityGovernor()
    expect(q.tier()).toBe('high')
    expect(q.dress()).toBe(true)
    expect(q.count(1)).toBe(1)
  })

  it('a sustained run of slow frames demotes; MED then sheds the dressing layers but keeps counts', () => {
    const q = new QualityGovernor()
    frames(q, 25, 60) // 1.5s at 40fps
    expect(q.tier()).toBe('med')
    expect(q.dress()).toBe(false)
    expect(q.count(1)).toBe(1) // the numeric budgets still exist on MED — dress() is the gate, not count()
    expect(q.count(10)).toBe(7)
  })

  it('one huge frame is ignored, but a run of cascade-sized frames (100–250ms) counts', () => {
    const q = new QualityGovernor()
    q.tick(3000) // a resume / tab switch
    expect(q.tier()).toBe('high')
    q.tick(180) // one hitch on its own
    expect(q.tier()).toBe('high')
    // A struggling phone in a big cascade: 150ms frames. Clamped to 100 each, so 13 of them are the
    // 1.2s of sustained trouble a demotion needs — before 2026-09-15 every one was discarded.
    frames(q, 150, 13)
    expect(q.tier()).toBe('med')
  })

  it('promotion is slow and waits out the cooldown, so a demotion outlives the next cascade', () => {
    const q = new QualityGovernor()
    frames(q, 25, 60)
    expect(q.tier()).toBe('med')
    frames(q, 16, 250) // 4s of clean frames — the old promote window
    expect(q.tier()).toBe('med')
    frames(q, 16, 400) // ~6.4s more (the 1.5s cooldown + 8s of good time from the demotion)
    expect(q.tier()).toBe('high')
  })

  it('seeds MED for small memory or a Canvas renderer, LOW for Save-Data, and only seeds once', () => {
    const mem = new QualityGovernor()
    mem.seed({ deviceMemory: 2 })
    expect(mem.tier()).toBe('med')
    const canvas = new QualityGovernor()
    canvas.seed({ canvas: true })
    expect(canvas.tier()).toBe('med')
    const rich = new QualityGovernor()
    rich.seed({ deviceMemory: 8, canvas: false })
    expect(rich.tier()).toBe('high')
    const saver = new QualityGovernor()
    saver.seed({ saveData: true, deviceMemory: 8 })
    expect(saver.tier()).toBe('low')
    saver.seed({ deviceMemory: 8 }) // second seed is a no-op
    expect(saver.tier()).toBe('low')
  })

  it('idle flips after the quiet window and clears on activity', () => {
    const q = new QualityGovernor()
    frames(q, 16, 300) // 4.8s
    expect(q.idle()).toBe(false)
    frames(q, 16, 100) // 6.4s
    expect(q.idle()).toBe(true)
    q.noteActivity()
    expect(q.idle()).toBe(false)
  })
})
