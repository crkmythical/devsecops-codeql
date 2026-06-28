import { describe, test, expect } from 'bun:test'
import { WeightedSemaphore } from './memScheduler'

describe('WeightedSemaphore', () => {
  test('Σ并发权重不超过 capacity', async () => {
    const sem = new WeightedSemaphore(14)
    let current = 0, peak = 0
    const op = async (w: number, ms: number) => {
      const rel = await sem.acquire(w)
      current += w; peak = Math.max(peak, current)
      await new Promise(r => setTimeout(r, ms))
      current -= w; rel()
    }
    await Promise.all([
      ...Array.from({ length: 10 }, () => op(1.8, 30)),  // compiles
      ...Array.from({ length: 2 }, () => op(4, 50)),      // analyzes
    ])
    expect(peak).toBeLessThanOrEqual(14)
  })

  test('超 capacity 的单操作被钳制，不死锁', async () => {
    const sem = new WeightedSemaphore(4)
    const rel = await sem.acquire(10) // clamped to 4
    expect(sem.free).toBe(0)
    rel()
    expect(sem.free).toBe(4)
  })

  test('release 唤醒等待者（FIFO head-of-line）', async () => {
    const sem = new WeightedSemaphore(2)
    const order: number[] = []
    const r1 = await sem.acquire(2) // takes all
    const p2 = sem.acquire(2).then(rel => { order.push(2); return rel })
    const p3 = sem.acquire(2).then(rel => { order.push(3); return rel })
    await new Promise(r => setTimeout(r, 10))
    r1() // wake head (2)
    const rel2 = await p2
    rel2() // wake 3
    await p3
    expect(order).toEqual([2, 3])
  })

  test('free 反映可用容量', async () => {
    const sem = new WeightedSemaphore(10)
    const r = await sem.acquire(3)
    expect(sem.free).toBe(7)
    r()
    expect(sem.free).toBe(10)
  })
})
