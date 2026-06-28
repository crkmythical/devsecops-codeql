/**
 * In-memory async job queue for sidecar analyze requests.
 * Concurrency is governed by the shared memScheduler (weighted by memory), so
 * heavy db-create/analyze jobs and light custom-query compiles share one budget
 * and never collectively exceed the sidecar memory limit.
 */

import type { AnalyzeRequest, Job, JobStatus } from './types'
import { runCodeQL } from './engines/codeql'
import { codeqlScheduler, MEM_WEIGHT } from './memScheduler'

const jobs = new Map<string, Job>()
let nextId = 1

/**
 * Legacy global-slot API, now backed by the weighted memScheduler.
 * Kept for codeql-custom.ts compatibility. acquireGlobalSlot reserves the
 * given memory weight (default: analyze weight); release frees it.
 */
export async function acquireGlobalSlot(weightGb: number = MEM_WEIGHT.analyze): Promise<() => void> {
  return codeqlScheduler.acquire(weightGb)
}
/** @deprecated use the release fn returned by acquireGlobalSlot */
export function releaseGlobalSlot(): void { /* no-op: release is the returned fn */ }

export function submitJob(req: AnalyzeRequest): string {
  const id = `job-${nextId++}-${Date.now()}`
  const job: Job = { id, status: 'queued', request: req }
  jobs.set(id, job)
  // Fire and forget — run in background with serial guarantee
  processJob(job).catch(() => {})
  return id
}

export function getJob(id: string): Job | undefined {
  return jobs.get(id)
}

async function processJob(job: Job): Promise<void> {
  // db create + full analyze is the heaviest op → reserve dbCreate weight.
  const release = await codeqlScheduler.acquire(MEM_WEIGHT.dbCreate)
  job.status = 'running'
  job.startedAt = Date.now()
  try {
    const { engine, analysisType } = job.request
    if (engine === 'codeql') {
      if (analysisType === 'security-suite') {
        // Security-suite-only mode: create DB + run security suite → SARIF only (no call graph)
        const { runCodeQLSecurityOnly } = await import('./engines/codeql')
        const sarif = await runCodeQLSecurityOnly(job.request)
        job.result = { auditId: job.request.auditId, engine: 'codeql', resolution: 'signature_exact', methods: [], calls: [], sarif }
        // FIX #3: store DB path for potential custom query reuse
        job.dbPath = `/tmp/sidecar-jobs/${job.request.auditId}-${job.request.lang}/codeql-db`
      } else {
        const { graph, sarif } = await runCodeQL(job.request)
        job.result = { ...graph, sarif }
        // FIX #3: store DB path for custom query reuse
        job.dbPath = `/tmp/sidecar-jobs/${job.request.auditId}/codeql-db`
      }
    } else if (engine === 'joern') {
      // Joern is now a separate container (devsecops-joern) — not handled by this sidecar.
      // If someone sends engine='joern' to the CodeQL sidecar, reject gracefully.
      throw new Error(`engine 'joern' is handled by the devsecops-joern container, not this sidecar`)
    } else {
      throw new Error(`engine '${engine}' not yet implemented`)
    }
    job.status = 'done'
  } catch (err) {
    job.status = 'failed'
    job.error = err instanceof Error ? err.message : String(err)
  } finally {
    job.completedAt = Date.now()
    release()
  }
}

/** Cleanup old completed jobs (prevent memory leak). */
export function cleanupOldJobs(maxAgeMs = 30 * 60 * 1000): number {
  const now = Date.now()
  let removed = 0
  for (const [id, job] of jobs) {
    if (job.completedAt && now - job.completedAt > maxAgeMs) {
      jobs.delete(id)
      removed++
    }
  }
  return removed
}
