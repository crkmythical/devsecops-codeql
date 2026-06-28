/**
 * Unified sidecar output contract (design §3.2.7).
 * Gateway's SidecarCallGraphBuilder consumes this JSON — nothing else.
 * Each engine (CodeQL/Joern/jar-analyzer/scip-java) normalizes to this shape
 * inside the sidecar before returning.
 */

export interface SidecarMethod {
  fqn: string
  name: string
  filePath: string
  lineStart: number
  lineEnd: number
  signature: string
  lang: string
  /** Spring @RequestMapping route path (for exposure detection). */
  routePath?: string
}

export interface SidecarCall {
  callerFqn: string | null
  calleeFqn: string | null
  calleeName: string
  edgeType: 'call' | 'direct_call' | 'implements' | 'ioc_injection' | 'interface_impl'
  resolution: 'signature_exact'
  confidence: number
}

/** Enriched endpoint context from endpoint-context.ql (v1.4). */
export interface SidecarEndpointContext {
  className: string
  methodName: string
  httpMethod: string
  fullRoute: string
  paramInfo: string
}

export interface SidecarCallGraph {
  auditId: string
  engine: 'codeql' | 'joern' | 'jar-analyzer'
  resolution: 'signature_exact'
  methods: SidecarMethod[]
  calls: SidecarCall[]
  /** CodeQL security analysis SARIF results (when available). */
  sarif?: unknown
  /** Enriched endpoint contexts from endpoint-context.ql (v1.4, optional for backward compat). */
  endpointContexts?: SidecarEndpointContext[]
}

export interface AnalyzeRequest {
  auditId: string
  repoPath: string
  lang: string
  engine: 'codeql' | 'joern' | 'jar-analyzer'
  mode?: string
  analysisType: 'callgraph' | 'security-suite'
  /** CodeQL extractor options (language-specific, improves type resolution in build-mode=none). */
  extractorOptions?: Record<string, string>
}

export type JobStatus = 'queued' | 'running' | 'done' | 'failed'

export interface Job {
  id: string
  status: JobStatus
  request: AnalyzeRequest
  result?: SidecarCallGraph
  error?: string
  startedAt?: number
  completedAt?: number
  /** FIX #3: Absolute path to the CodeQL DB created during this job (for custom query reuse). */
  dbPath?: string
}
