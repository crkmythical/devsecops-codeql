/**
 * devsecops-codeql HTTP server (Bun + Hono).
 *
 * Endpoints:
 *   POST /analyze   → submit async job, return { jobId }
 *   GET  /result/:id → poll job status + result
 *   GET  /health     → liveness probe
 *
 * Auth: Bearer token (CODEQL_TOKEN env, fail-closed).
 * Port: CODEQL_PORT env (default 8799).
 */

import { Hono } from 'hono'
import { existsSync, readdirSync, statSync, rmSync } from 'node:fs'
import { submitJob, getJob, cleanupOldJobs } from './jobQueue'
import type { AnalyzeRequest } from './types'
import { runCustomQuery, type CustomQueryRequest } from './engines/codeql-custom'

const app = new Hono()
const TOKEN = process.env.CODEQL_TOKEN ?? ''

// ── Auth middleware ──
app.use('*', async (c, next) => {
  if (c.req.path === '/health') return next() // health is public
  const auth = c.req.header('Authorization')
  if (!TOKEN || !auth || auth !== `Bearer ${TOKEN}`) {
    return c.json({ error: 'unauthorized' }, 401)
  }
  return next()
})

// ── POST /analyze ──
app.post('/analyze', async (c) => {
  const body = await c.req.json<AnalyzeRequest>()
  if (!body.auditId || !body.repoPath || !body.lang || !body.engine) {
    return c.json({ error: 'missing required fields: auditId, repoPath, lang, engine' }, 400)
  }
  const jobId = submitJob(body)
  return c.json({ jobId }, 202)
})

// ── GET /result/:id ──
app.get('/result/:id', (c) => {
  const job = getJob(c.req.param('id'))
  if (!job) return c.json({ error: 'job not found' }, 404)
  if (job.status === 'done') {
    // FIX #3: include dbPath in response so gateway doesn't hardcode sidecar-internal paths
    return c.json({ status: 'done', graph: job.result, dbPath: job.dbPath })
  }
  if (job.status === 'failed') {
    return c.json({ status: 'failed', error: job.error })
  }
  return c.json({ status: job.status })
})

// ── GET /health ──
app.get('/health', (c) => c.json({ status: 'ok', uptime: process.uptime() }))

// ── POST /analyze-custom (AI Query Synthesis, spec §2) ──
app.post('/analyze-custom', async (c) => {
  const body = await c.req.json<CustomQueryRequest>()
  if (!body.auditId || !body.qlCode) {
    return c.json({ error: 'missing required fields: auditId, qlCode' }, 400)
  }
  // dbPath required for execution (dryRun=false) but optional for compile-only
  if (!body.dryRun && !body.dbPath) {
    return c.json({ error: 'dbPath required for execution (dryRun=false)' }, 400)
  }
  const req: CustomQueryRequest = {
    auditId: body.auditId,
    qlCode: body.qlCode,
    dryRun: body.dryRun ?? false,
    timeoutMs: Math.min(body.timeoutMs ?? 60_000, 120_000), // cap at 2min
    dbPath: body.dbPath || '',
    lang: body.lang, // FIX #9: pass lang for multi-language qlpack dependency
  }
  const result = await runCustomQuery(req)
  return c.json(result)
})

// ── Periodic cleanup ──
setInterval(() => cleanupOldJobs(), 10 * 60 * 1000)

// ── CodeQL DB TTL cleanup (P0 #1: DBs persist for custom query reuse, cleanup after 60min) ──
// FIX #10: extended from 30min to 60min — long audits (>30min pipeline) could
// lose DB while querySynthesis custom queries still execute against it.
setInterval(async () => {
  try {
    const { join } = await import('node:path')
    const jobsDir = '/tmp/sidecar-jobs'
    if (!existsSync(jobsDir)) return
    const now = Date.now()
    const TTL_MS = 60 * 60 * 1000 // 60 minutes (was 30min, increased for long pipelines)
    for (const entry of readdirSync(jobsDir)) {
      const dbPath = join(jobsDir, entry, 'codeql-db')
      if (!existsSync(dbPath)) continue
      try {
        const stat = statSync(dbPath)
        if (now - stat.mtimeMs > TTL_MS) {
          rmSync(join(jobsDir, entry), { recursive: true, force: true })
        }
      } catch { /* skip individual failures */ }
    }
  } catch { /* non-fatal */ }
}, 5 * 60 * 1000) // check every 5 min

// ── Pre-install all language query packs on startup (avoid cold-start delay) ──
;(async () => {
  const { join } = await import('node:path')
  const QUERIES_BASE = join(import.meta.dir, '../queries')
  const langs = ['java', 'python', 'javascript', 'go', 'cpp', 'csharp', 'ruby', 'swift', 'rust']
  for (const lang of langs) {
    const dir = join(QUERIES_BASE, lang)
    if (existsSync(dir)) {
      try {
        const proc = Bun.spawn([process.env.CODEQL_PATH ?? '/opt/codeql/codeql', 'pack', 'install', dir], { stdout: 'pipe', stderr: 'pipe' })
        await proc.exited
      } catch { /* best-effort */ }
    }
  }
})()

// ── Startup cleanup (P1 HA): on boot no job is running, so all residual
// /tmp/sidecar-jobs/* dirs from a previous crash are stale — remove immediately
// (each codeql-db is ~2GB; waiting for the 5-min TTL timer risks disk pressure). ──
;(() => {
  try {
    const jobsDir = '/tmp/sidecar-jobs'
    if (!existsSync(jobsDir)) return
    let cleaned = 0
    for (const entry of readdirSync(jobsDir)) {
      try {
        rmSync(`${jobsDir}/${entry}`, { recursive: true, force: true })
        cleaned++
      } catch { /* skip individual failures */ }
    }
    if (cleaned > 0) console.log(`devsecops-codeql: startup cleanup removed ${cleaned} stale job dir(s)`)
  } catch { /* non-fatal */ }
})()

// ── Start ──
const port = Number(process.env.CODEQL_PORT) || 8799
console.log(`devsecops-codeql listening on :${port}`)
export default { port, fetch: app.fetch }
