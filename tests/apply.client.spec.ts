/**
 * One package carries both halves: the Host service is the package root, and the browser half is declared for
 * upstream's client module table (`dsh.client`, platform web) with its bundle at `exports["./client"]`.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import * as entry from '../src/client/index.ts'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  exports: Record<string, string>
  dsh: { client: { platform: string; inject: string[] } }
}

describe('image studio browser half', () => {
  it('is declared as a web client module whose bundle is the ./client export', () => {
    expect(manifest.dsh.client.platform).toBe('web')
    expect(manifest.exports['./client']).toBe('./lib/client.js')
    expect(manifest.dsh.client.inject).toEqual(expect.arrayContaining(['@deepseek-ai/dsh-api-remotes', '@deepseek-ai/dsh-client-ui-tool']))
  })

  it('exports apply and the services it waits for', () => {
    expect(typeof entry.apply).toBe('function')
    expect(entry.inject).toEqual(['remote', 'slots', 'locale'])
  })
})
