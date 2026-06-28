/**
 * CodeQL engine — database create (build-mode none + extractor options) + calls.ql + normalize.
 *
 * Lifecycle per job:
 *   1. codeql database create --language=java --build-mode=none --extractor-option=...
 *   2. codeql query run calls.ql (extracts caller→callee)
 *   3. codeql bqrs decode → CSV
 *   4. normalize CSV → SidecarCallGraph
 *
 * Extractor options (v1.5): improves type resolution without requiring a build environment.
 *   - Java: java.version (default 17), java.buildless.gradle.allow.all (default true)
 *   - Python: python.python-version (default 3)
 *   - Configurable via: env CODEQL_JAVA_VERSION / request.extractorOptions
 *
 * POC-verified: osl-payfi-rest 69 files → 1842 edges all signature_exact,
 * including 1274 Spring/JDK framework calls precisely resolved.
 */

import { join } from 'node:path'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import type { AnalyzeRequest, SidecarCallGraph, SidecarEndpointContext } from '../types'
import { normalizeCsvContent } from './codeql-normalize'
import { awaitExitBounded, readSarifSafe } from '../procUtil'

interface CodeQLResult {
  graph: SidecarCallGraph
  sarif: unknown
}

const CODEQL_PATH = process.env.CODEQL_PATH ?? '/opt/codeql/codeql'
const QUERIES_BASE = join(import.meta.dir, '../../queries')

/**
 * Build CodeQL extractor options for improved type resolution in build-mode=none.
 *
 * Language-specific options:
 *   - Java: --extractor-option=java.version=<ver> (default 17, improves generics/lambda resolution)
 *   - Java: --extractor-option=java.buildless.gradle.allow.all=true (resolve Gradle deps without build)
 *
 * Config priority: request.extractorOptions > env CODEQL_{LANG}_* > built-in defaults.
 */
function buildExtractorArgs(lang: string, requestOptions?: Record<string, string>): string[] {
  const args: string[] = []

  if (lang === 'java') {
    const javaVersion = requestOptions?.['java.version']
      ?? process.env.CODEQL_JAVA_VERSION
      ?? '17'
    args.push(`--extractor-option=java.version=${javaVersion}`)

    // Gradle buildless resolution: allows CodeQL to resolve dependencies from build.gradle
    // without executing the build, improving type information for taint tracking
    const gradleAllow = requestOptions?.['java.buildless.gradle.allow.all']
      ?? process.env.CODEQL_JAVA_GRADLE_ALLOW_ALL
      ?? 'true'
    if (gradleAllow === 'true') {
      args.push('--extractor-option=java.buildless.gradle.allow.all=true')
    }
  }

  if (lang === 'python') {
    const pythonVersion = requestOptions?.['python.version']
      ?? process.env.CODEQL_PYTHON_VERSION
      ?? '3'
    args.push(`--extractor-option=python.python-version=${pythonVersion}`)
  }

  // Pass through any additional request-level extractor options not handled above
  if (requestOptions) {
    const handled = new Set(['java.version', 'java.buildless.gradle.allow.all', 'python.version'])
    for (const [key, value] of Object.entries(requestOptions)) {
      if (!handled.has(key)) {
        args.push(`--extractor-option=${key}=${value}`)
      }
    }
  }

  return args
}

/** Resolve the per-language queries directory. */
function getQueriesDir(lang: string): string {
  return join(QUERIES_BASE, lang)
}

/** Language → security suite mapping (used by both full and security-only modes). */
const LANG_SUITE: Record<string, string> = {
  java: 'codeql/java-queries:codeql-suites/java-security-and-quality.qls',
  python: 'codeql/python-queries:codeql-suites/python-security-and-quality.qls',
  javascript: 'codeql/javascript-queries:codeql-suites/javascript-security-and-quality.qls',
  go: 'codeql/go-queries:codeql-suites/go-security-and-quality.qls',
  ruby: 'codeql/ruby-queries:codeql-suites/ruby-security-and-quality.qls',
  csharp: 'codeql/csharp-queries:codeql-suites/csharp-security-and-quality.qls',
  cpp: 'codeql/cpp-queries:codeql-suites/cpp-security-and-quality.qls',
  swift: 'codeql/swift-queries:codeql-suites/swift-security-and-quality.qls',
  rust: 'codeql/rust-queries:codeql-suites/rust-security-and-quality.qls',
}

/** Language → source file extensions (for clone-completeness validation). */
const LANG_EXTENSIONS: Record<string, string[]> = {
  java: ['java', 'kt'],
  python: ['py'],
  javascript: ['js', 'jsx', 'ts', 'tsx'],
  go: ['go'],
  ruby: ['rb'],
  csharp: ['cs'],
  cpp: ['c', 'cc', 'cpp', 'cxx', 'h', 'hpp'],
  swift: ['swift'],
  rust: ['rs'],
}

/**
 * Count source files of a language under repoPath (clone-completeness check).
 * Returns 0 if the clone is empty/incomplete — caller treats as a clone failure
 * rather than letting CodeQL produce the cryptic "could not process any of it" error.
 */
async function countSourceFiles(repoPath: string, lang: string): Promise<number> {
  const exts = LANG_EXTENSIONS[lang] ?? [lang]
  // Build: find <repo> -name '*.java' -o -name '*.kt' ... | head -1000 | wc -l
  const findArgs = ['find', repoPath, '-type', 'f', '(']
  exts.forEach((ext, i) => {
    if (i > 0) findArgs.push('-o')
    findArgs.push('-name', `*.${ext}`)
  })
  findArgs.push(')')
  try {
    const proc = Bun.spawn(findArgs, { stdout: 'pipe', stderr: 'pipe' })
    const out = await new Response(proc.stdout).text()
    await proc.exited
    return out.split('\n').filter(l => l.trim().length > 0).length
  } catch {
    return -1 // unknown (find failed) — don't block, let CodeQL try
  }
}

/**
 * Validate a created CodeQL DB has real extracted content (TRAP).
 * build-mode=none can "succeed" (exit 0) but produce an empty DB when source
 * files fail to parse. We check the db-* relations dir size as a proxy.
 * Returns approximate extracted-data bytes, or -1 if undeterminable.
 */
function dbExtractedBytes(dbPath: string): number {
  try {
    // CodeQL stores extracted relations under <dbPath>/db-<lang>/
    const { readdirSync, statSync } = require('node:fs') as typeof import('node:fs')
    const entries = readdirSync(dbPath)
    const dbDir = entries.find((e: string) => e.startsWith('db-'))
    if (!dbDir) return -1
    const relPath = join(dbPath, dbDir, 'default', 'relations')
    if (!existsSync(relPath)) return -1
    let total = 0
    for (const f of readdirSync(relPath)) {
      try { total += statSync(join(relPath, f)).size } catch { /* skip */ }
    }
    return total
  } catch {
    return -1
  }
}

/** Parse endpoint-context.ql CSV output into SidecarEndpointContext[]. */
export function parseEndpointContextCsv(csv: string): SidecarEndpointContext[] {
  const lines = csv.split('\n').slice(1) // skip header
  const results: SidecarEndpointContext[] = []
  for (const line of lines) {
    if (!line.trim()) continue
    const cols = line.split(',').map(c => c.replace(/"/g, '').trim())
    if (cols.length >= 5 && cols[0] && cols[1]) {
      results.push({
        className: cols[0]!,
        methodName: cols[1]!,
        httpMethod: cols[2] || 'GET',
        fullRoute: cols[3] || '',
        paramInfo: cols[4] || '',
      })
    }
  }
  return results
}

export async function runCodeQL(req: AnalyzeRequest): Promise<CodeQLResult> {
  const workdir = `/tmp/sidecar-jobs/${req.auditId}`
  const dbPath = join(workdir, 'codeql-db')
  const bqrsPath = join(workdir, 'calls.bqrs')
  const csvPath = join(workdir, 'calls.csv')

  mkdirSync(workdir, { recursive: true })

  // Pre-clean: remove stale dbPath from previous crash/kill to ensure idempotent
  // re-creation. CodeQL --overwrite refuses to overwrite non-DB directories.
  rmSync(dbPath, { recursive: true, force: true })

  // 0. Clone-completeness check (#1): empty/incomplete clone → fail fast with a
  // clear message instead of CodeQL's cryptic "could not process any of it".
  const srcFileCount = await countSourceFiles(req.repoPath, req.lang)
  if (srcFileCount === 0) {
    throw new Error(`clone validation failed: 0 ${req.lang} source files found under ${req.repoPath} (incomplete clone or wrong branch — retry recommended)`)
  }

  // 1. Create database (build-mode none — no compilation needed)
  // Extractor options improve type resolution without requiring a build environment.
  // Hard timeout: configurable via env (default 10 min, increase for Rosetta2/large repos)
  const DB_CREATE_TIMEOUT_MS = Number(process.env.CODEQL_DB_CREATE_TIMEOUT_MS) || 20 * 60 * 1000
  const extractorArgs = buildExtractorArgs(req.lang, req.extractorOptions)
  const createProc = Bun.spawn([
    CODEQL_PATH, 'database', 'create', dbPath,
    `--language=${req.lang}`,
    '--build-mode=none',
    `--source-root=${req.repoPath}`,
    '--overwrite',
    ...extractorArgs,
  ], { stdout: 'pipe', stderr: 'pipe' })
  const createResult = await awaitExitBounded(createProc, DB_CREATE_TIMEOUT_MS)
  if (createResult.exitCode !== 0) {
    const stderr = await new Response(createProc.stderr).text().catch(() => '')
    const reason = createResult.abandoned ? 'TIMEOUT (10min, abandoned)'
      : createResult.forceKilled ? 'TIMEOUT (10min, killed)'
      : `exit ${createResult.exitCode}`
    throw new Error(`codeql database create failed (${reason}, ${srcFileCount} ${req.lang} src files): ${stderr.slice(0, 500)}`)
  }

  // 1b. TRAP-emptiness check (#2): DB created but 0 extracted data → distinguish
  // "extraction failed" (parse errors) from genuine success.
  const extracted = dbExtractedBytes(dbPath)
  if (extracted === 0) {
    throw new Error(`codeql database create produced empty DB (${srcFileCount} ${req.lang} src files found but 0 bytes extracted — likely parse failures or unsupported language level)`)
  }

  // 2. Run calls.ql query (per-language: queries/{lang}/calls.ql)
  const queriesDir = getQueriesDir(req.lang)
  const qlPath = join(queriesDir, 'calls.ql')

  // If no calls.ql for this language, skip call graph (security suite only)
  if (!existsSync(qlPath)) {
    const emptyGraph: SidecarCallGraph = { auditId: req.auditId, engine: 'codeql', resolution: 'signature_exact', methods: [], calls: [] }
    // Run security suite and return
    const sarifPath = join(workdir, 'security-results.sarif')
    const suite = LANG_SUITE[req.lang] ?? null
    let sarif: unknown = null
    if (suite) {
      try {
        const analyzeProc = Bun.spawn([
          CODEQL_PATH, 'database', 'analyze', dbPath,
          `--additional-packs=${process.env.CODEQL_PACKS_PATH ?? '/opt/codeql/qlpacks'}`,
          '--format=sarif-latest', '--sarif-add-snippets', `--output=${sarifPath}`, '--', suite,
        ], { stdout: 'pipe', stderr: 'pipe' })
        const ANALYZE_TIMEOUT_MS = 15 * 60 * 1000
        const r = await awaitExitBounded(analyzeProc, ANALYZE_TIMEOUT_MS)
        if (r.exitCode === 0) sarif = await readSarifSafe(sarifPath)
      } catch { /* non-fatal */ }
    }
    return { graph: emptyGraph, sarif }
  }

  const qlpackPath = join(queriesDir, 'qlpack.yml')

  const queryProc = Bun.spawn([
    CODEQL_PATH, 'query', 'run',
    `--database=${dbPath}`,
    `--additional-packs=${process.env.CODEQL_PACKS_PATH ?? '/opt/codeql/qlpacks'}`,
    `--output=${bqrsPath}`,
    qlPath,
  ], { stdout: 'pipe', stderr: 'pipe' })
  const queryExit = await queryProc.exited
  if (queryExit !== 0) {
    const stderr = await new Response(queryProc.stderr).text()
    throw new Error(`codeql query run failed (exit ${queryExit}): ${stderr.slice(0, 500)}`)
  }

  // 3. Decode BQRS → CSV
  const decodeProc = Bun.spawn([
    CODEQL_PATH, 'bqrs', 'decode',
    '--format=csv',
    `--output=${csvPath}`,
    bqrsPath,
  ], { stdout: 'pipe', stderr: 'pipe' })
  await decodeProc.exited

  // 3b. Run spring-routes.ql to extract @RequestMapping paths (for exposure detection)
  const routesQlPath = join(queriesDir, 'spring-routes.ql')
  const routesBqrsPath = join(workdir, 'routes.bqrs')
  const routesCsvPath = join(workdir, 'routes.csv')
  const routeMap = new Map<string, string>() // className → routePath

  if (existsSync(routesQlPath)) {
    const routesProc = Bun.spawn([
      CODEQL_PATH, 'query', 'run',
      `--database=${dbPath}`,
      `--additional-packs=${process.env.CODEQL_PACKS_PATH ?? '/opt/codeql/qlpacks'}`,
      `--output=${routesBqrsPath}`,
      routesQlPath,
    ], { stdout: 'pipe', stderr: 'pipe' })
    const routesExit = await routesProc.exited
    if (routesExit === 0) {
      await Bun.spawn([CODEQL_PATH, 'bqrs', 'decode', '--format=csv', `--output=${routesCsvPath}`, routesBqrsPath], { stdout: 'pipe', stderr: 'pipe' }).exited
      const routesCsv = await Bun.file(routesCsvPath).text().catch(() => '')
      for (const line of routesCsv.split('\n').slice(1)) {
        const cols = line.split(',').map(c => c.replace(/"/g, '').trim())
        if (cols[0] && cols[1]) routeMap.set(cols[0]!, cols[1]!)
      }
    }
    // Non-fatal: if spring-routes fails, methods just won't have routePath (graceful degrade)
  }

  // 3c. Run endpoint-context.ql for enriched endpoint metadata (v1.4 SecuritySpec quality)
  const endpointQlPath = join(queriesDir, 'endpoint-context.ql')
  const endpointBqrsPath = join(workdir, 'endpoint-context.bqrs')
  const endpointCsvPath = join(workdir, 'endpoint-context.csv')
  let endpointContexts: SidecarEndpointContext[] = []

  if (existsSync(endpointQlPath)) {
    const endpointProc = Bun.spawn([
      CODEQL_PATH, 'query', 'run',
      `--database=${dbPath}`,
      `--additional-packs=${process.env.CODEQL_PACKS_PATH ?? '/opt/codeql/qlpacks'}`,
      `--output=${endpointBqrsPath}`,
      endpointQlPath,
    ], { stdout: 'pipe', stderr: 'pipe' })
    const endpointExit = await endpointProc.exited
    if (endpointExit === 0) {
      await Bun.spawn([CODEQL_PATH, 'bqrs', 'decode', '--format=csv', `--output=${endpointCsvPath}`, endpointBqrsPath], { stdout: 'pipe', stderr: 'pipe' }).exited
      const endpointCsv = await Bun.file(endpointCsvPath).text().catch(() => '')
      endpointContexts = parseEndpointContextCsv(endpointCsv)
    }
    // Non-fatal: if endpoint-context.ql fails, endpointContexts stays empty
  }

  // 4. Normalize CSV → SidecarCallGraph
  const csvContent = await Bun.file(csvPath).text()
  const graph = normalizeCsvContent(csvContent, { auditId: req.auditId, lang: req.lang })

  // 4b. Merge Spring route paths into methods (exposure detection signal)
  for (const m of graph.methods) {
    const lastDot = m.fqn.lastIndexOf('.')
    const className = lastDot > 0 ? m.fqn.slice(0, lastDot) : m.fqn
    const route = routeMap.get(className)
    if (route) m.routePath = route
  }

  // 4c. Attach enriched endpoint contexts to the graph response
  graph.endpointContexts = endpointContexts

  // 5. Run CodeQL security analysis → SARIF (full vulnerability coverage)
  const sarifPath = join(workdir, 'security-results.sarif')
  let sarif: unknown = null
  const suite = LANG_SUITE[req.lang] ?? LANG_SUITE.java!
  // Hard timeout: 15 min for security suite analysis
  const ANALYZE_TIMEOUT_MS = 15 * 60 * 1000
  try {
    const analyzeProc = Bun.spawn([
      CODEQL_PATH, 'database', 'analyze', dbPath,
      `--additional-packs=${process.env.CODEQL_PACKS_PATH ?? '/opt/codeql/qlpacks'}`,
      '--format=sarif-latest',
      '--sarif-add-snippets',
      `--output=${sarifPath}`,
      '--', suite,
    ], { stdout: 'pipe', stderr: 'pipe' })
    const r = await awaitExitBounded(analyzeProc, ANALYZE_TIMEOUT_MS)
    if (r.exitCode === 0) {
      sarif = await readSarifSafe(sarifPath)
    }
  } catch { /* non-fatal: SARIF is best-effort enhancement */ }

  // Cleanup workdir (keep CodeQL DB for custom query reuse — P0 #1 fix)
  // Only remove intermediate files (bqrs, csv, routes), preserve codeql-db.
  try {
    const { rmSync: rm, existsSync: exists } = await import('node:fs')
    for (const f of [bqrsPath, csvPath, routesBqrsPath, routesCsvPath, sarifPath, endpointBqrsPath, endpointCsvPath]) {
      if (exists(f)) rm(f)
    }
  } catch { /* best-effort */ }

  return { graph, sarif }
}

/**
 * Security-suite-only mode: create DB + run standard security suite → SARIF.
 * No call graph extraction, no calls.ql. Used for secondary languages in multi-lang repos.
 * Much faster than full runCodeQL (~40% of time saved by skipping call graph).
 */
export async function runCodeQLSecurityOnly(req: AnalyzeRequest): Promise<unknown> {
  const workdir = `/tmp/sidecar-jobs/${req.auditId}-${req.lang}`
  const dbPath = join(workdir, 'codeql-db')
  mkdirSync(workdir, { recursive: true })

  // Pre-clean: remove stale dbPath from previous crash/kill (idempotent retry)
  rmSync(dbPath, { recursive: true, force: true })

  // 1. Create database
  const extractorArgs = buildExtractorArgs(req.lang, req.extractorOptions)
  const createProc = Bun.spawn([
    CODEQL_PATH, 'database', 'create', dbPath,
    `--language=${req.lang}`,
    '--build-mode=none',
    `--source-root=${req.repoPath}`,
    '--overwrite',
    ...extractorArgs,
  ], { stdout: 'pipe', stderr: 'pipe' })
  const createExit = await createProc.exited
  if (createExit !== 0) {
    const stderr = await new Response(createProc.stderr).text()
    throw new Error(`codeql database create (${req.lang}) failed (exit ${createExit}): ${stderr.slice(0, 500)}`)
  }

  // 2. Run security suite → SARIF
  const suite = LANG_SUITE[req.lang] ?? LANG_SUITE.java!
  const sarifPath = join(workdir, 'security-results.sarif')

  const analyzeProc = Bun.spawn([
    CODEQL_PATH, 'database', 'analyze', dbPath,
    `--additional-packs=${process.env.CODEQL_PACKS_PATH ?? '/opt/codeql/qlpacks'}`,
    '--format=sarif-latest',
    '--sarif-add-snippets',
    `--output=${sarifPath}`,
    '--', suite,
  ], { stdout: 'pipe', stderr: 'pipe' })
  const ANALYZE_TIMEOUT_MS = 15 * 60 * 1000
  const r = await awaitExitBounded(analyzeProc, ANALYZE_TIMEOUT_MS)
  if (r.exitCode !== 0) {
    const stderr = await new Response(analyzeProc.stderr).text().catch(() => '')
    const reason = r.abandoned ? 'timeout abandoned' : r.forceKilled ? 'timeout killed' : `exit ${r.exitCode}`
    throw new Error(`codeql analyze (${req.lang} security suite) failed (${reason}): ${stderr.slice(0, 300)}`)
  }

  return await readSarifSafe(sarifPath)
}
