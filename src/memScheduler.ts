/**
 * memScheduler — single CodeQL resource scheduler for the sidecar.
 *
 * 根本性修复（实践论实测定参）：CodeQL 是重内存操作，必须由资源持有者（sidecar，
 * 而非 gateway）统一调度。此前的缺陷：
 *   - jobQueue 用硬编码 Semaphore(1) → 串行，慢
 *   - codeql-custom 的 dryRun 编译完全绕过任何信号量 → 10 条并行编译爆 16G 内存
 *
 * 这里用**加权信号量**按内存配额（而非操作数）调度：每个操作声明内存权重，
 * 调度器保证同时运行操作的 Σ权重 ≤ budget。这样：
 *   - 多个轻操作（compile ~1.6G）可高并发（16G 可跑 ~8 个）
 *   - 少数重操作（db create/analyze ~4G）受限并发，不爆内存
 *   - 时间上 navigate(create/analyze) 与 synthesize(compile) 几乎不重叠，互不饿死
 *
 * 实测依据（POC）：单 codeql query compile 峰值 ~1.6G；db create/analyze 估 ~4G。
 * budget 默认 = 内存上限的 85%（留 15% 给 Bun runtime + OS）。
 */

/** Per-operation memory weights (GB). Conservative, from POC measurement. */
export const MEM_WEIGHT = {
  /** codeql database create + analyze (full security suite). */
  dbCreate: Number(process.env.SIDECAR_MEM_DB_CREATE_GB) || 4,
  /** codeql database analyze (custom query execute). */
  analyze: Number(process.env.SIDECAR_MEM_ANALYZE_GB) || 2.5,
  /** codeql query compile (--check-only, dryRun). Measured ~1.6G. */
  compile: Number(process.env.SIDECAR_MEM_COMPILE_GB) || 1.8,
} as const

/** Total memory budget (GB) the scheduler may hand out concurrently. */
function defaultBudgetGb(): number {
  // SIDECAR_MEM_BUDGET_GB overrides; else derive from SIDECAR_MEM_LIMIT_GB * 0.85; else 14.
  const explicit = Number(process.env.SIDECAR_MEM_BUDGET_GB)
  if (Number.isFinite(explicit) && explicit > 0) return explicit
  const limit = Number(process.env.SIDECAR_MEM_LIMIT_GB)
  if (Number.isFinite(limit) && limit > 0) return Math.max(limit * 0.85, MEM_WEIGHT.dbCreate)
  return 14
}

export class WeightedSemaphore {
  private available: number
  private readonly waiters: Array<{ weight: number; grant: () => void }> = []

  constructor(private readonly capacity: number) {
    this.available = capacity
  }

  /** Acquire `weight` GB. Resolves with a release fn. Over-capacity weight is
   * clamped to capacity so a single huge op can still run (never deadlocks). */
  async acquire(weight: number): Promise<() => void> {
    const w = Math.min(weight, this.capacity)
    if (this.available >= w) {
      this.available -= w
      return this.makeRelease(w)
    }
    return new Promise<() => void>((resolve) => {
      this.waiters.push({
        weight: w,
        grant: () => { this.available -= w; resolve(this.makeRelease(w)) },
      })
    })
  }

  private makeRelease(w: number): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.available += w
      // Head-of-line: wake waiters that now fit (prevents starvation reordering).
      while (this.waiters.length > 0 && this.available >= this.waiters[0]!.weight) {
        this.waiters.shift()!.grant()
      }
    }
  }

  get free(): number { return this.available }
  get cap(): number { return this.capacity }
}

/** The single shared scheduler instance for all CodeQL operations. */
export const codeqlScheduler = new WeightedSemaphore(defaultBudgetGb())

/** Convenience: run a fn while holding `weight` GB, always releasing. */
export async function withMem<T>(weight: number, fn: () => Promise<T>): Promise<T> {
  const release = await codeqlScheduler.acquire(weight)
  try {
    return await fn()
  } finally {
    release()
  }
}
