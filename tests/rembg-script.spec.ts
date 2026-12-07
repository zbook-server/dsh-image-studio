/**
 * The real script (server/rembg.py) with rembg, Pillow and the u2net model, run the way the plugin's ScriptRunner
 * runs it: `python -I -c PRELUDE <maxMemoryBytes> <script>` with a private TMPDIR, so the address-space limit applies.
 * It needs a Python with `rembg[cpu]`: `DSH_REMBG_PYTHON`, else the image's `/opt/rembg/bin/python3`, else `python3`,
 * and `U2NET_HOME` (else `/opt/rembg/u2net`) holding `models/u2net/u2net.onnx` (the image build puts both there). The
 * suite is skipped, with the reason printed, wherever either is missing; inside the dsh image both exist, and
 * checks/image-studio-e2e.sh removes a background through the plugin there.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PRELUDE } from '../src/converter.ts'
import { afterAll, describe, expect, it } from 'vitest'

const PYTHON = process.env.DSH_REMBG_PYTHON ?? (existsSync('/opt/rembg/bin/python3') ? '/opt/rembg/bin/python3' : 'python3')
const SCRIPT = fileURLToPath(new URL('../server/rembg.py', import.meta.url))
const MEMORY_LIMIT = 2 * 1024 * 1024 * 1024
const MODEL_HOME = process.env.U2NET_HOME ?? '/opt/rembg/u2net'
// find_spec, not an import: importing rembg compiles numba functions for about 25 s when no cache exists.
const ready = spawnSync(PYTHON, ['-c', 'import importlib.util, sys; sys.exit(0 if all(importlib.util.find_spec(m) for m in ("rembg", "PIL")) else 1)'], { encoding: 'utf8' }).status === 0
  && MODEL_HOME !== undefined && existsSync(join(MODEL_HOME, 'models', 'u2net', 'u2net.onnx'))
if (!ready) {
  console.warn(`rembg-script.spec: skipped, ${PYTHON} has no rembg and PIL, or U2NET_HOME has no models/u2net/u2net.onnx `
    + '(set DSH_REMBG_PYTHON and U2NET_HOME to a Python with rembg[cpu] installed and its model folder)')
}

const folders: string[] = []
afterAll(() => { for (const folder of folders) rmSync(folder, { recursive: true, force: true }) })

/** A square PNG: a red disc on light grey. */
function disc(edge: number): Buffer {
  const result = spawnSync(PYTHON, ['-c', [
    'import io, sys',
    'from PIL import Image, ImageDraw',
    'edge = int(sys.argv[1])',
    'image = Image.new("RGB", (edge, edge), (240, 240, 240))',
    'ImageDraw.Draw(image).ellipse((edge * 0.3, edge * 0.3, edge * 0.7, edge * 0.7), fill=(200, 30, 30))',
    'out = io.BytesIO()',
    'image.save(out, "PNG")',
    'sys.stdout.buffer.write(out.getvalue())',
  ].join('\n'), String(edge)])
  expect(result.status).toBe(0)
  return result.stdout
}

/** Mode, size and alpha extrema of a PNG. */
function inspect(bytes: Buffer): string {
  const result = spawnSync(PYTHON, ['-c', [
    'import io, sys',
    'from PIL import Image',
    'image = Image.open(io.BytesIO(sys.stdin.buffer.read()))',
    'print(image.format, image.mode, image.width, image.height, *image.getchannel("A").getextrema())',
  ].join('\n')], { input: bytes, encoding: 'buffer' })
  expect(result.status).toBe(0)
  return result.stdout.toString().trim()
}

/** Run the script under the converter's prelude; `env` replaces the default environment of a run. */
function convert(input: Buffer | string, options: { args?: string[]; env?: Record<string, string>; limit?: number } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'rembg-script-'))
  folders.push(folder)
  const env = options.env ?? { PATH: process.env.PATH ?? '', HOME: folder, TMPDIR: folder, U2NET_HOME: MODEL_HOME ?? '' }
  const result = spawnSync(
    PYTHON, ['-I', '-c', PRELUDE, String(options.limit ?? MEMORY_LIMIT), SCRIPT, ...options.args ?? []],
    { input, env, timeout: 180_000 },
  )
  return { status: result.status, stdout: result.stdout, stderr: result.stderr.toString() }
}

describe.skipIf(!ready)('rembg.py with rembg and the u2net model', () => {
  it('cuts out an image within the converter memory limit: an RGBA PNG of the same size with a transparent background', () => {
    const result = convert(disc(1024))
    expect([result.status, result.stderr]).toEqual([0, ''])
    const [format, mode, width, height, lowest, highest] = inspect(result.stdout).split(' ')
    expect([format, mode, width, height]).toEqual(['PNG', 'RGBA', '1024', '1024'])
    expect([Number(lowest), Number(highest)]).toEqual([0, 255])
  }, 180_000)

  it('exits 2 for bytes that are no image', () => {
    const result = convert('not an image'.repeat(100))
    expect([result.status, result.stderr.startsWith('UnidentifiedImageError: ')]).toEqual([2, true])
  }, 180_000)

  it('exits 3 for arguments, a missing TMPDIR and a model folder without the model', () => {
    expect(convert('', { args: ['--max-pixels', '1'] }).status).toBe(3)
    const bare = { PATH: process.env.PATH ?? '', U2NET_HOME: MODEL_HOME ?? '' }
    expect(convert(disc(8), { env: bare })).toMatchObject({ status: 3, stderr: expect.stringContaining('KeyError') as string })
    const empty = mkdtempSync(join(tmpdir(), 'rembg-empty-'))
    folders.push(empty)
    expect(convert(disc(8), { env: { PATH: process.env.PATH ?? '', TMPDIR: empty, U2NET_HOME: empty } }))
      .toMatchObject({ status: 3, stderr: 'FileNotFoundError: the u2net model file is missing from U2NET_HOME\n' })
  }, 180_000)

  it('lets the memory limit report a MemoryError as the converter does (exit 4), not as exit 2 or 3', () => {
    const result = convert(disc(8000))
    expect([result.status, result.stderr]).toEqual([4, 'MemoryError: the converter exceeded its memory limit\n'])
  }, 180_000)
})
