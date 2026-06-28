import { describe, test, expect } from 'bun:test'

import { parseJsonCompileOutput } from './codeql-custom'

describe('parseJsonCompileOutput — 嵌套 messages[] 提取', () => {
  // 真实 codeql query compile --format=json 输出（来自 POC）
  const realJson = JSON.stringify([
    {
      query: '/tmp/poc-err/query.ql',
      relativeName: 'poc-err/query.ql',
      success: false,
      messages: [
        {
          severity: 'ERROR',
          message: 'thisIsNotARealPredicate() cannot be resolved for type Member::Method',
          position: { fileName: '/tmp/poc-err/query.ql', line: 4, column: 9, endLine: 4, endColumn: 32 },
        },
      ],
    },
  ])

  test('从嵌套 messages[] 提取真实 ERROR（修复前返回 []）', () => {
    const errors = parseJsonCompileOutput(realJson, '')
    expect(errors.length).toBe(1)
    expect(errors[0]).toContain('thisIsNotARealPredicate() cannot be resolved')
    expect(errors[0]).toContain('query.ql:4,9')
  })

  test('多条 ERROR 全部提取，封顶 10 条', () => {
    const many = JSON.stringify([{
      query: 'q', success: false,
      messages: Array.from({ length: 15 }, (_, i) => ({ severity: 'ERROR', message: `err${i}` })),
    }])
    const errors = parseJsonCompileOutput(many, '')
    expect(errors.length).toBe(10)
  })

  test('非 ERROR severity 被过滤（warning 不计）', () => {
    const warnOnly = JSON.stringify([{
      query: 'q', success: false,
      messages: [{ severity: 'WARNING', message: 'just a warning' }],
    }])
    // 无 ERROR → 走 stderr fallback → 无 stderr → 非空兜底
    const errors = parseJsonCompileOutput(warnOnly, '')
    expect(errors.length).toBe(1)
    expect(errors[0]).toContain('no parseable diagnostics')
  })

  test('非 JSON stdout → 回退 stderr 解析', () => {
    const errors = parseJsonCompileOutput('not json', 'ERROR: something broke (file.ql:1,1)')
    expect(errors.length).toBe(1)
    expect(errors[0]).toContain('something broke')
  })

  test('失败但无任何可解析诊断 → 非空兜底（永不返回 []）', () => {
    const errors = parseJsonCompileOutput('not json', '')
    expect(errors.length).toBe(1)
    expect(errors[0]).toContain('no parseable diagnostics')
  })
})
