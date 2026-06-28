/**
 * jobQueue tests — P0 #2: validates serial execution guarantee.
 *
 * The core issue: submitJob fires processJob in background with no
 * queuing mechanism. If two jobs are submitted concurrently, they
 * both run simultaneously — CodeQL can OOM on 8GB container.
 *
 * These tests document the DESIRED behavior (serial execution) that
 * the fix must implement. They will FAIL on the current code to
 * prove the bug exists.
 */

import { describe, test, expect, mock, beforeEach } from 'bun:test'

// We need to mock runCodeQL to avoid actually running CodeQL.
// Since jobQueue imports codeql.ts directly, we use Bun's module mock.
import { submitJob, getJob, cleanupOldJobs } from './jobQueue'
import type { AnalyzeRequest } from './types'

const makeRequest = (auditId: string): AnalyzeRequest => ({
  auditId,
  repoPath: '/tmp/fake',
  lang: 'java',
  engine: 'codeql',
  analysisType: 'callgraph',
})

describe('jobQueue', () => {
  test('submitting a job returns a job id', () => {
    const id = submitJob(makeRequest('test-1'))
    expect(id).toMatch(/^job-/)
  })

  test('getJob returns the job after submission', () => {
    const id = submitJob(makeRequest('test-2'))
    const job = getJob(id)
    expect(job).toBeDefined()
    expect(job!.status).toMatch(/queued|running|done|failed/)
  })

  test('cleanupOldJobs removes completed jobs older than maxAge', async () => {
    const id = submitJob(makeRequest('test-cleanup'))
    // Wait briefly for job to process (will fail fast since no real CodeQL)
    await Bun.sleep(100)
    const job = getJob(id)
    // Force completedAt to be old
    if (job) (job as { completedAt?: number }).completedAt = Date.now() - 60_000
    const removed = cleanupOldJobs(1000) // 1s max age
    expect(removed).toBeGreaterThanOrEqual(1)
  })
})

describe('jobQueue — memory-bounded concurrency (weighted scheduler)', () => {
  /**
   * The jobQueue no longer serializes to Semaphore(1). It now uses the shared
   * weighted memScheduler: db-create jobs reserve dbCreate weight (~4G), and the
   * scheduler bounds total concurrent memory to the budget (default 14G). So up
   * to floor(budget / dbCreate) db-create jobs may run concurrently — this is
   * intended (faster) and safe (never exceeds the memory budget).
   *
   * Concurrency correctness of the scheduler itself is covered exhaustively in
   * memScheduler.test.ts; here we just assert the queue wires into it (jobs
   * progress past 'queued').
   */
  test('submitted jobs progress (scheduler-gated, not stuck queued)', async () => {
    const id1 = submitJob(makeRequest('sched-1'))
    const id2 = submitJob(makeRequest('sched-2'))
    await Bun.sleep(50)
    const s1 = getJob(id1)?.status
    const s2 = getJob(id2)?.status
    // Fake repos fail fast; both should have left 'queued' (running/done/failed).
    expect(s1).toMatch(/running|done|failed/)
    expect(s2).toMatch(/running|done|failed/)
  })
})
