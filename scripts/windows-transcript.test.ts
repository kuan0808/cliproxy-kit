import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { windowsTranscript } from '../mod/hooks/windowsTranscript'

test.skipIf(process.platform !== 'win32')('Windows PowerShell reads only the requested transcript records', () => {
  const dir = mkdtempSync(join(tmpdir(), "O'Brien $帳本 "))
  try {
    const path = join(dir, 'session.jsonl')
    const ask = '{"type":"user","message":{"role":"user","content":"請檢查"}}'
    const title = '"customTitle":"帳本"'
    writeFileSync(path, [
      '{"aiTitle":"too early"}',
      '{"type":"user","data":"' + 'x'.repeat(4 * 1024 * 1024) + '"}',
      ask,
      'x'.repeat(8 * 1024 * 1024),
      '{' + title + '}',
    ].join('\r\n'))
    for (const request of [true, false]) {
      const result = Bun.spawnSync(windowsTranscript(process.env.SystemRoot!, path, request))
      expect(result.stderr.toString()).toBe('')
      expect(result.exitCode).toBe(0)
      expect(result.stdout.toString().trim().split(/\r?\n/)).toEqual(request ? [title, ask] : [title])
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)
