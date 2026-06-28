/**
 * CodeQL BQRS→CSV normalization (extracted for testability).
 * Pure functions: parseCSVLine + normalizeCsvContent.
 */

import type { SidecarCallGraph, SidecarMethod, SidecarCall } from '../types'

/** Simple CSV line parser (handles quoted fields with commas). */
export function parseCSVLine(line: string): string[] {
  const result: string[] = []
  let current = ''
  let inQuotes = false
  for (const ch of line) {
    if (ch === '"') { inQuotes = !inQuotes; continue }
    if (ch === ',' && !inQuotes) { result.push(current.trim()); current = ''; continue }
    current += ch
  }
  result.push(current.trim())
  return result
}

export function normalizeCsvContent(
  csv: string,
  meta: { auditId: string; lang: string },
): SidecarCallGraph {
  const lines = csv.split('\n').filter((l) => l.trim())
  const methods = new Map<string, SidecarMethod>()
  const calls: SidecarCall[] = []

  for (let i = 1; i < lines.length; i++) { // skip header
    const cols = parseCSVLine(lines[i]!)
    if (cols.length < 3) continue
    const [callerFqn, calleeFqn] = cols as [string, string]

    if (callerFqn && !methods.has(callerFqn)) {
      methods.set(callerFqn, fqnToMethod(callerFqn, meta.lang))
    }
    if (calleeFqn && !methods.has(calleeFqn)) {
      methods.set(calleeFqn, fqnToMethod(calleeFqn, meta.lang))
    }

    calls.push({
      callerFqn: callerFqn || null,
      calleeFqn: calleeFqn || null,
      calleeName: extractName(calleeFqn || ''),
      edgeType: 'call',
      resolution: 'signature_exact',
      confidence: 1.0,
    })
  }

  return {
    auditId: meta.auditId,
    engine: 'codeql',
    resolution: 'signature_exact',
    methods: [...methods.values()],
    calls,
  }
}

function fqnToMethod(fqn: string, lang: string): SidecarMethod {
  const name = extractName(fqn)
  const parts = fqn.split('.')
  const className = parts.length >= 2 ? parts[parts.length - 2] ?? '' : ''
  const EXT: Record<string, string> = { java: '.java', python: '.py', javascript: '.js', go: '.go', cpp: '.cpp', csharp: '.cs', ruby: '.rb', swift: '.swift', rust: '.rs' }
  const ext = EXT[lang] ?? ''
  return {
    fqn,
    name,
    filePath: className ? `${className}${ext}` : '',
    lineStart: 0,
    lineEnd: 0,
    signature: fqn,
    lang,
  }
}

function extractName(fqn: string): string {
  const parts = fqn.split('.')
  return parts[parts.length - 1] ?? fqn
}
