/**
 * The background-removal runner over upstream's real subprocess seam (`@deepseek-ai/dsh-subprocess-local`) with a
 * recording sandbox stand-in (the dsh image's Landlock runner is exercised by checks/image-studio-e2e.sh): a real
 * Python runs a stand-in script under the address-space prelude in a private folder, which is removed afterwards.
 */
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { spawnSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import { OUT_OF_MEMORY_EXIT, ScriptRunner } from '../src/converter.ts'

const PYTHON = '/usr/bin/python3'
const ready = existsSync(PYTHON) && spawnSync(PYTHON, ['-c', 'import resource'], { encoding: 'utf8' }).status === 0

let dir: string
beforeAll(async () => { dir = await realpath(await mkdtemp(join(tmpdir(), 'image-studio-converter-'))) })
afterAll(async () => { await rm(dir, { recursive: true, force: true }) })

/** A stand-in script under `dir`. */
async function script(name: string, body: string): Promise<string> {
  const path = join(dir, name)
  await writeFile(path, body)
  return path
}

async function runner(options: { maxMemoryBytes?: number; maxConcurrent?: number } = {}) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LocalSubprocess)
  const policies: SandboxPolicy[] = []
  const warnings: string[] = []
  const run = new ScriptRunner({
    sandbox: () => ({
      confine: (argv: readonly string[], policy: SandboxPolicy) => {
        policies.push(policy)
        return Promise.resolve({ argv: [...argv], enforcement: 'full' as const, denialSignatures: [], runnerFailureRules: [] })
      },
    }),
    subprocess: () => ctx.subprocess,
    python: PYTHON,
    maxMemoryBytes: options.maxMemoryBytes ?? 1024 * 1024 * 1024,
    maxConcurrent: options.maxConcurrent ?? 1,
    env: { U2NET_HOME: '/opt/rembg/u2net' },
    warn: (message) => { warnings.push(message) },
  })
  return { run, policies, warnings }
}

const input = (text: string) => Readable.from([Buffer.from(text)])
const never = new AbortController().signal

describe.skipIf(!ready)('ScriptRunner over upstream\'s subprocess seam', () => {
  it('pipes stdin to the script and keeps its stdout, in a private writable folder that is removed afterwards', async () => {
    const echo = await script('echo.py', [
      'import os, sys',
      'data = sys.stdin.buffer.read()',
      'folder = os.environ["TMPDIR"]',
      'open(os.path.join(folder, "scratch"), "w").write("x")',
      'sys.stdout.buffer.write(data.upper() + b"|" + os.environ["U2NET_HOME"].encode() + b"|" + str(os.getcwd() == folder == os.environ["HOME"]).encode())',
    ].join('\n'))
    const { run, policies } = await runner()
    const outcome = await run.run({ script: echo, args: [], input: input('hello'), maxOutputBytes: 1024, timeoutMs: 30_000, signal: never })
    expect(outcome).toMatchObject({ exitCode: 0, overflowed: false, timedOut: false, outOfMemory: false, stderr: '' })
    expect(outcome.stdout.toString()).toBe('HELLO|/opt/rembg/u2net|True')
    expect(policies).toHaveLength(1)
    expect(policies[0]?.mode).toBe('workspace-write')
    expect((await readdir(tmpdir())).filter(name => name.startsWith('dsh-image-studio-'))
      .some(name => policies[0]?.workspaceRoot.endsWith(name))).toBe(false)
  })

  it('reports a MemoryError under the address-space limit as outOfMemory', async () => {
    const hog = await script('hog.py', 'import sys\nsys.stdin.buffer.read()\nblock = bytearray(1 << 31)\n')
    const { run } = await runner({ maxMemoryBytes: 1024 * 1024 * 1024 })
    const outcome = await run.run({ script: hog, args: [], input: input(''), maxOutputBytes: 1024, timeoutMs: 30_000, signal: never })
    expect(outcome).toMatchObject({ exitCode: OUT_OF_MEMORY_EXIT, outOfMemory: true })
    expect(outcome.stderr).toBe('MemoryError: the converter exceeded its memory limit')
  })

  it('stops a script that writes more than the cap, and one that outlives its timeout', async () => {
    const flood = await script('flood.py', 'import sys\nsys.stdin.buffer.read()\nsys.stdout.buffer.write(b"x" * 100000)\n')
    const { run } = await runner()
    const big = await run.run({ script: flood, args: [], input: input(''), maxOutputBytes: 10, timeoutMs: 30_000, signal: never })
    expect(big.overflowed).toBe(true)
    expect(big.stdout.byteLength).toBe(10)
    const sleepy = await script('sleepy.py', 'import sys, time\nsys.stdin.buffer.read()\ntime.sleep(30)\n')
    const slow = await run.run({ script: sleepy, args: [], input: input(''), maxOutputBytes: 10, timeoutMs: 300, signal: never })
    expect(slow.timedOut).toBe(true)
  })

  it('rethrows the cancellation reason once the script is gone', async () => {
    const sleepy = await script('sleepy2.py', 'import sys, time\nsys.stdin.buffer.read()\ntime.sleep(30)\n')
    const { run } = await runner()
    const controller = new AbortController()
    const reason = new Error('the turn was stopped')
    const pending = run.run({ script: sleepy, args: [], input: input(''), maxOutputBytes: 10, timeoutMs: 30_000, signal: controller.signal })
    setTimeout(() => { controller.abort(reason) }, 200)
    await expect(pending).rejects.toBe(reason)
  })

  it('refuses a relative script path', async () => {
    const { run } = await runner()
    await expect(run.run({ script: 'rembg.py', args: [], input: input(''), maxOutputBytes: 10, timeoutMs: 1000, signal: never }))
      .rejects.toThrow('must be an absolute path')
  })
})
