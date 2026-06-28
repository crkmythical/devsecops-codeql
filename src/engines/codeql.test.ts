import { describe, test, expect } from 'bun:test'

// Test the CSV normalize logic directly (extracted for testability)
import { parseCSVLine, normalizeCsvContent } from './codeql-normalize'
import { parseEndpointContextCsv } from './codeql'

describe('CodeQL CSV normalization', () => {
  test('parses quoted CSV fields', () => {
    expect(parseCSVLine('"com.Foo.bar","com.Dao.query","(String)"'))
      .toEqual(['com.Foo.bar', 'com.Dao.query', '(String)'])
  })

  test('handles unquoted fields', () => {
    expect(parseCSVLine('Foo.bar,Dao.query,(String)'))
      .toEqual(['Foo.bar', 'Dao.query', '(String)'])
  })

  test('normalizes CSV content to SidecarCallGraph', () => {
    const csv = `callerFqn,calleeFqn,calleeSig
"com.example.Ctrl.handle","com.example.Svc.process","(String)"
"com.example.Svc.process","java.lang.Runtime.exec","(String)"
`
    const graph = normalizeCsvContent(csv, { auditId: 'a1', lang: 'java' })
    expect(graph.engine).toBe('codeql')
    expect(graph.resolution).toBe('signature_exact')
    expect(graph.methods.length).toBe(3) // Ctrl.handle, Svc.process, Runtime.exec
    expect(graph.calls.length).toBe(2)
    expect(graph.calls[0]!.callerFqn).toBe('com.example.Ctrl.handle')
    expect(graph.calls[0]!.calleeFqn).toBe('com.example.Svc.process')
    expect(graph.calls[0]!.confidence).toBe(1.0)
  })

  test('skips incomplete rows', () => {
    const csv = `callerFqn,calleeFqn,calleeSig
"Foo.bar","Dao.query","()"
incomplete_row
`
    const graph = normalizeCsvContent(csv, { auditId: 'a2', lang: 'java' })
    expect(graph.calls.length).toBe(1)
  })
})


describe('parseEndpointContextCsv', () => {
  test('parses valid CSV with method-level routes', () => {
    const csv = `className,methodName,httpMethod,fullRoute,paramInfo
com.example.CardController,getCard,GET,/api/cards/{id},@PathVariable Long id
com.example.CardController,updateCard,PUT,/api/cards/{id},@PathVariable Long id;@RequestBody CardDto dto
com.example.CardController,listCards,GET,/api/cards,`

    const results = parseEndpointContextCsv(csv)

    expect(results).toHaveLength(3)
    expect(results[0]).toEqual({
      className: 'com.example.CardController',
      methodName: 'getCard',
      httpMethod: 'GET',
      fullRoute: '/api/cards/{id}',
      paramInfo: '@PathVariable Long id',
    })
    expect(results[1]!.paramInfo).toContain('@RequestBody CardDto dto')
    expect(results[2]!.fullRoute).toBe('/api/cards')
    expect(results[2]!.paramInfo).toBe('')
  })

  test('handles empty CSV (no rows after header)', () => {
    const csv = `className,methodName,httpMethod,fullRoute,paramInfo\n`
    const results = parseEndpointContextCsv(csv)
    expect(results).toHaveLength(0)
  })

  test('handles completely empty string', () => {
    const results = parseEndpointContextCsv('')
    expect(results).toHaveLength(0)
  })

  test('skips malformed rows with insufficient columns', () => {
    const csv = `className,methodName,httpMethod,fullRoute,paramInfo
com.example.CardController,getCard,GET,/api/cards/{id},@PathVariable Long id
badRow,missing
,,,`

    const results = parseEndpointContextCsv(csv)
    expect(results).toHaveLength(1) // only the valid row
  })

  test('defaults httpMethod to GET when column is empty', () => {
    const csv = `className,methodName,httpMethod,fullRoute,paramInfo
com.example.Controller,index,,,`

    const results = parseEndpointContextCsv(csv)
    expect(results).toHaveLength(1)
    expect(results[0]!.httpMethod).toBe('GET')
  })
})
