/**
 * codeql-custom — run AI-generated custom queries on an existing CodeQL DB.
 *
 * Two modes:
 *   dryRun=true  → `codeql query compile` only (validate syntax/semantics)
 *   dryRun=false → `codeql database analyze` (compile + execute → SARIF)
 *
 * Architecture (spec §2): uses `database analyze` for execution so the output
 * is standard SARIF compatible with existing parseSarif(). For compile-only,
 * uses `codeql query compile` (separate command, no execution overhead).
 *
 * The QL code is written to a temporary qlpack under /tmp/sidecar-jobs/<auditId>/
 * (writable sidecar-local space), referencing the CodeQL DB by absolute path.
 *
 * FIX #1: Serialized execution — CodeQL holds an exclusive file lock on the DB
 * during `database analyze`. Concurrent executions on the same DB would fail.
 * We use a per-DB mutex to serialize all analyze operations against each DB path.
 */

import { join } from 'node:path'
import { existsSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs'
import { acquireGlobalSlot } from '../jobQueue'
import { MEM_WEIGHT } from '../memScheduler'
import { awaitExitBounded, readSarifSafe } from '../procUtil'

const CODEQL_PATH = process.env.CODEQL_PATH ?? '/opt/codeql/codeql'
const QLPACKS_PATH = process.env.CODEQL_PACKS_PATH ?? '/opt/codeql/qlpacks/codeql'

/**
 * FIX #1+H: Per-DB serialization + global execution slot.
 * - Per-DB lock prevents concurrent `database analyze` on the SAME DB.
 * - Global execution slot (shared with jobQueue) prevents OOM from multiple
 *   CodeQL processes running simultaneously (each ~2-4GB RAM).
 *
 * FIX B: Locks are cleaned up after release to prevent unbounded Map growth.
 */
const dbLocks = new Map<string, Promise<void>>()

function acquireDbLock(dbPath: string): { promise: Promise<void>; release: () => void } {
  const existing = dbLocks.get(dbPath) ?? Promise.resolve()
  let release: () => void
  const newLock = new Promise<void>((resolve) => { release = resolve })
  dbLocks.set(dbPath, existing.then(() => newLock))
  return {
    promise: existing,
    release: () => {
      release!()
      // FIX B: cleanup — if this was the last pending lock, remove the key
      // (resolved promises in the chain are GC-eligible but Map key leaks)
      dbLocks.delete(dbPath)
    },
  }
}

export interface CustomQueryRequest {
  auditId: string
  qlCode: string
  dryRun: boolean
  timeoutMs: number
  dbPath: string
  /** FIX #9: Language for qlpack dependency resolution (default: 'java'). */
  lang?: string
}

export interface CustomQueryResult {
  compiled: boolean
  errors?: string[]
  sarif?: unknown
}

/** FIX #9: Language → CodeQL pack dependency mapping. */
const LANG_TO_PACK: Record<string, string> = {
  java: 'codeql/java-all',
  python: 'codeql/python-all',
  javascript: 'codeql/javascript-all',
  go: 'codeql/go-all',
  csharp: 'codeql/csharp-all',
  cpp: 'codeql/cpp-all',
  ruby: 'codeql/ruby-all',
  swift: 'codeql/swift-all',
  rust: 'codeql/rust-all',
}

/**
 * Write a temporary qlpack containing the custom query.
 * FIX #9: lang parameter selects the correct pack dependency.
 * Returns the path to query.ql.
 */
function writeQlPack(queryDir: string, qlCode: string, lang?: string): string {
  mkdirSync(queryDir, { recursive: true })

  const packDep = LANG_TO_PACK[lang ?? 'java'] ?? 'codeql/java-all'
  const qlpackYml = `name: custom-query-pack
version: 0.0.1
dependencies:
  ${packDep}: "*"
`
  writeFileSync(join(queryDir, 'qlpack.yml'), qlpackYml)
  const queryPath = join(queryDir, 'query.ql')
  writeFileSync(queryPath, qlCode)
  return queryPath
}

/** Parse compile errors from stderr output. */
function parseCompileErrors(stderr: string): string[] {
  return stderr
    .split('\n')
    .filter(line => line.includes('ERROR') || line.includes('Error') || line.includes('error:'))
    .slice(0, 10) // cap at 10 error lines
}

/** Parse JSON format compile output (--format=json). Falls back to stderr parsing.
 *
 * The `codeql query compile --format=json` output is an array of PER-QUERY
 * objects, each shaped `{ query, relativeName, success, messages: [...] }`.
 * Diagnostics (severity/message/position) are NESTED inside `messages[]` — NOT
 * at the top level. A previous version filtered `severity` at the top level and
 * thus silently dropped EVERY real compile error (returning []), blinding the
 * failure corpus. We now descend into messages[]. */
export function parseJsonCompileOutput(stdout: string, stderr: string): string[] {
  try {
    const parsed = JSON.parse(stdout)
    if (Array.isArray(parsed)) {
      const errors: string[] = []
      for (const q of parsed as Array<{ messages?: Array<{ severity?: string; message?: string; position?: { fileName?: string; line?: number; column?: number } }> }>) {
        for (const m of q.messages ?? []) {
          const sev = (m.severity ?? '').toUpperCase()
          if (sev !== 'ERROR') continue
          const pos = m.position
          const loc = pos ? `(${pos.fileName?.split('/').pop() ?? '?'}:${pos.line},${pos.column})` : ''
          errors.push(`ERROR: ${m.message || 'unknown'} ${loc}`.trim())
          if (errors.length >= 10) return errors
        }
      }
      if (errors.length > 0) return errors
    }
  } catch { /* fallback to stderr */ }
  const fromStderr = parseCompileErrors(stderr)
  // Guarantee non-empty: a non-zero exit with no parseable diagnostic must still
  // yield a usable signal for the failure corpus (defense-in-depth, P1-C).
  if (fromStderr.length > 0) return fromStderr
  return [`compile failed with no parseable diagnostics; stderr: ${stderr.slice(0, 200) || '(empty)'}`]
}

export async function runCustomQuery(req: CustomQueryRequest): Promise<CustomQueryResult> {
  const queryDir = `/tmp/sidecar-jobs/${req.auditId}/custom-${Date.now()}`

  // Validate DB exists (not needed for compile-only dryRun — codeql query compile doesn't use DB)
  if (!req.dryRun && !existsSync(req.dbPath)) {
    return { compiled: false, errors: [`CodeQL database not found at ${req.dbPath}`] }
  }

  // FIX #10: Touch DB mtime before execution to prevent TTL cleanup during long audits
  if (req.dbPath && existsSync(req.dbPath)) {
    try {
      const now = new Date()
      utimesSync(req.dbPath, now, now)
    } catch { /* best-effort: atime/mtime update failure is non-fatal */ }
  }

  // Memory scheduling (root fix): BOTH compile (dryRun) and execute consume
  // significant memory (~1.6G compile, ~2.5G analyze). Previously dryRun bypassed
  // all gating → N parallel compiles from querySynthesis blew the 16G limit and
  // stalled. Now every CodeQL invocation reserves its memory weight via the
  // shared scheduler; execute additionally takes a per-DB lock (file lock).
  let releaseLock: (() => void) | undefined
  let releaseMem: (() => void) | undefined
  if (req.dryRun) {
    // compile-only: reserve compile weight (no DB lock — compile doesn't touch the DB)
    releaseMem = await acquireGlobalSlot(MEM_WEIGHT.compile)
  } else if (req.dbPath) {
    releaseMem = await acquireGlobalSlot(MEM_WEIGHT.analyze)
    // Per-DB lock (in case multiple custom queries target same DB from different audits)
    const lock = acquireDbLock(req.dbPath)
    await lock.promise
    releaseLock = lock.release
  }

  try {
    const queryPath = writeQlPack(queryDir, req.qlCode, req.lang)

    // Install pack dependencies (warm cache: ~2s — packs pre-baked in image).
    // NOTE: the synthesis timeout storm was NOT caused by pack install (POC:
    // warm install ~2s). Root cause was compile CPU contention under unbounded
    // concurrency (single `query compile` ~25s using 2+ cores; 15 parallel →
    // CPU thrash → >90s client timeout). Fixed gateway-side via a concurrency
    // cap (AUDIT_QUERY_SYNTH_CONCURRENCY) aligned to the memScheduler slots.
    const installProc = Bun.spawn([
      CODEQL_PATH, 'pack', 'install', queryDir,
    ], { stdout: 'pipe', stderr: 'pipe' })
    const installExit = await installProc.exited
    if (installExit !== 0) {
      const stderr = await new Response(installProc.stderr).text()
      return { compiled: false, errors: [`pack install failed: ${stderr.slice(0, 300)}`] }
    }

    if (req.dryRun) {
      // Compile-only mode: --check-only for speed, --format=json for structured errors
      const compileProc = Bun.spawn([
        CODEQL_PATH, 'query', 'compile',
        '--check-only',
        '--format=json',
        `--additional-packs=${QLPACKS_PATH}`,
        queryPath,
      ], { stdout: 'pipe', stderr: 'pipe' })

      const compileExit = await compileProc.exited
      if (compileExit !== 0) {
        const stdout = await new Response(compileProc.stdout).text()
        const stderr = await new Response(compileProc.stderr).text()
        return { compiled: false, errors: parseJsonCompileOutput(stdout, stderr) }
      }
      return { compiled: true }
    }

    // Execute mode: database analyze → SARIF
    const sarifPath = join(queryDir, 'results.sarif')
    const analyzeProc = Bun.spawn([
      CODEQL_PATH, 'database', 'analyze', req.dbPath,
      queryPath,
      `--additional-packs=${QLPACKS_PATH}`,
      '--format=sarif-latest',
      '--sarif-add-snippets',
      `--output=${sarifPath}`,
    ], { stdout: 'pipe', stderr: 'pipe' })

    // Bounded wait: SIGTERM → SIGKILL → abandon. Guarantees this resolves so the
    // finally{} below ALWAYS releases the global slot (root-cause fix for the
    // slot leak that froze all subsequent CodeQL operations).
    const exitResult = await awaitExitBounded(analyzeProc, req.timeoutMs)

    if (exitResult.abandoned) {
      return { compiled: false, errors: [`database analyze unkillable after timeout ${req.timeoutMs}ms (process abandoned, slot released)`] }
    }
    if (exitResult.exitCode !== 0) {
      const stderr = await new Response(analyzeProc.stderr).text().catch(() => '')
      const errors = parseCompileErrors(stderr)
      if (errors.length > 0) {
        return { compiled: false, errors }
      }
      const reason = exitResult.forceKilled ? `timeout/killed (${req.timeoutMs}ms)` : `exit ${exitResult.exitCode}`
      return { compiled: false, errors: [`database analyze failed (${reason}): ${stderr.slice(0, 300)}`] }
    }

    // Read SARIF result (size-guarded to avoid event-loop freeze on huge SARIF)
    const sarif = await readSarifSafe(sarifPath)
    return { compiled: true, sarif }
  } finally {
    // release per-DB lock (execute mode only)
    if (releaseLock) releaseLock()
    // release reserved memory (compile or execute)
    if (releaseMem) releaseMem()
    // Cleanup temporary query dir (keep the DB intact)
    try { rmSync(queryDir, { recursive: true, force: true }) } catch { /* best-effort */ }
  }
}
