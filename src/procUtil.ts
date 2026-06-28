/**
 * Process + file utilities hardened against the two event-loop-freeze root causes:
 *
 *   1. Slot leak: a timed-out CodeQL process that ignores SIGTERM leaves
 *      `await proc.exited` pending forever → the finally{} that releases the
 *      global execution slot never runs → ALL subsequent CodeQL ops block on
 *      acquireGlobalSlot. `awaitExitBounded` guarantees a bounded wait + SIGKILL
 *      escalation so exited always resolves.
 *
 *   2. Event-loop freeze: JSON.parse on a multi-MB SARIF blocks the single-thread
 *      event loop (health probe times out → container marked unhealthy).
 *      `readSarifSafe` caps the size before parsing.
 */

import { existsSync, statSync } from 'node:fs'

export interface BoundedExitResult {
  /** exit code, or null if the process was force-killed / never exited cleanly. */
  exitCode: number | null
  /** true if we had to escalate to SIGKILL (process ignored the timeout kill). */
  forceKilled: boolean
  /** true if even SIGKILL didn't yield an exit within the grace window. */
  abandoned: boolean
}

/**
 * Await a spawned process with a hard timeout. On timeout: SIGTERM → wait grace
 * → SIGKILL → wait grace. ALWAYS resolves within timeoutMs + 2*graceMs, even if
 * the child is unkillable (returns abandoned=true) — so callers' finally{} runs
 * and slots are released.
 */
export async function awaitExitBounded(
  proc: { exited: Promise<number>; kill: (sig?: number) => void },
  timeoutMs: number,
  graceMs = 5000,
): Promise<BoundedExitResult> {
  const TIMED_OUT = Symbol('timeout')
  const race = (ms: number) =>
    Promise.race([
      proc.exited.then((code) => ({ code }) as const),
      new Promise<typeof TIMED_OUT>((r) => setTimeout(() => r(TIMED_OUT), ms)),
    ])

  const first = await race(timeoutMs)
  if (first !== TIMED_OUT) return { exitCode: first.code, forceKilled: false, abandoned: false }

  // Timed out → SIGTERM
  try { proc.kill(15) } catch { /* already gone */ }
  const afterTerm = await race(graceMs)
  if (afterTerm !== TIMED_OUT) return { exitCode: afterTerm.code, forceKilled: false, abandoned: false }

  // Still alive → SIGKILL
  try { proc.kill(9) } catch { /* already gone */ }
  const afterKill = await race(graceMs)
  if (afterKill !== TIMED_OUT) return { exitCode: afterKill.code, forceKilled: true, abandoned: false }

  // Unkillable within grace — abandon (caller must still release resources).
  return { exitCode: null, forceKilled: true, abandoned: true }
}

/** Max SARIF bytes we will JSON.parse inline (parsing larger blocks the event loop). */
export const MAX_SARIF_BYTES = Number(process.env.SIDECAR_MAX_SARIF_BYTES) || 50 * 1024 * 1024

/**
 * Read + parse a SARIF file, refusing to parse oversized files (which would
 * freeze the event loop and make /health time out). Returns null on miss/oversize/parse-fail.
 */
export async function readSarifSafe(sarifPath: string): Promise<unknown> {
  if (!existsSync(sarifPath)) return null
  try {
    const size = statSync(sarifPath).size
    if (size > MAX_SARIF_BYTES) {
      console.warn(`devsecops-codeql: SARIF too large (${size} bytes > ${MAX_SARIF_BYTES}), skipping parse to avoid event-loop freeze`)
      return null
    }
    return JSON.parse(await Bun.file(sarifPath).text())
  } catch {
    return null
  }
}
