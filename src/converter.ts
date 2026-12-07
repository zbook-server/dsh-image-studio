/**
 * The background-removal runner of the image studio on stock upstream dsh: it
 * runs `rembg.py` on bytes that come from a chat, confined by upstream's own
 * process sandbox (`ctx.sandbox.confine`, Landlock in the dsh container) and
 * spawned through upstream's subprocess seam (`ctx.subprocess.spawn`). Each
 * run gets a fresh private folder (`HOME`, `TMPDIR`, working directory) that
 * is the only place the sandbox lets it write (policy `workspace-write` with
 * that folder as the workspace root), and the folder is removed afterwards.
 * The input is written to the script's stdin, so it never gets a path a
 * chat's shell could swap for a link; stdout is kept up to a byte cap, and a
 * script that writes more is stopped. Its address space is limited to
 * `maxMemoryBytes` (`RLIMIT_AS`, set by a small Python prelude before the
 * script runs); a `MemoryError` is reported as `outOfMemory`. At most
 * `maxConcurrent` runs at once. Every run ends with its process gone: on
 * cancellation, timeout or overflow it is terminated and awaited before the
 * outcome is reported or the error rethrown.
 *
 * Port of the fork's `ctx.localConverter` (dsh-local-confine-host): the
 * fork-only Landlock profile is replaced by upstream's sandbox provider, which
 * confines writes but not reads (reads are unconfined in upstream's sandbox,
 * as for the model's own shell).
 * @module dsh-image-studio/converter
 */

import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { SandboxProvider } from '@deepseek-ai/dsh-sandbox'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { hasErrno } from './util.ts'

/** Exit status of the prelude when the script raised `MemoryError`; the script itself exits 0, 2 or 3 only. */
export const OUT_OF_MEMORY_EXIT = 4

/**
 * Runs as `python -I -c PRELUDE <maxMemoryBytes> <script> <args...>`: limits the address space, then runs the
 * script as `__main__` with its own argv, and turns an uncaught `MemoryError` into one stderr line and
 * {@link OUT_OF_MEMORY_EXIT}.
 */
export const PRELUDE = [
  'import os, resource, runpy, sys',
  // One BLAS/OpenMP thread: per-thread buffers would otherwise take much of the address space.
  "os.environ['OPENBLAS_NUM_THREADS'] = '1'",
  "os.environ['OMP_NUM_THREADS'] = '1'",
  'limit = int(sys.argv[1])',
  'resource.setrlimit(resource.RLIMIT_AS, (limit, limit))',
  'sys.argv = sys.argv[2:]',
  'try:',
  "    runpy.run_path(sys.argv[0], run_name='__main__')",
  'except MemoryError:',
  "    sys.stderr.write('MemoryError: the converter exceeded its memory limit\\n')",
  '    sys.stderr.flush()',
  `    os._exit(${String(OUT_OF_MEMORY_EXIT)})`,
  '',
].join('\n')

/** One script run. */
export interface ConverterRun {
  /** Absolute path of the script. */
  readonly script: string
  /** The script's arguments (never a chat path). */
  readonly args: readonly string[]
  /** The bytes written to the script's stdin; a throw stops the run and is rethrown. */
  readonly input: AsyncIterable<Uint8Array>
  /** Largest stdout kept, in bytes; a script that writes more is stopped and the run reports `overflowed`. */
  readonly maxOutputBytes: number
  /** Milliseconds before the script is stopped and the run reports `timedOut`. */
  readonly timeoutMs: number
  /** Cancellation; once aborted, the run rejects with its reason after the script is gone. */
  readonly signal: AbortSignal
}

/** What a finished run reports; each fact is independent of the others. */
export interface ConverterOutcome {
  /** The script's stdout, at most `maxOutputBytes`. */
  readonly stdout: Buffer
  /** The script wrote more than `maxOutputBytes` and was stopped. */
  readonly overflowed: boolean
  /** The script ran longer than `timeoutMs`, or waited that long for a slot, and was stopped or never started. */
  readonly timedOut: boolean
  /** The script ran out of its address-space limit (`maxMemoryBytes`). */
  readonly outOfMemory: boolean
  /** Exit code; null when it died from a signal. */
  readonly exitCode: number | null
  /** Terminating signal; null on a normal exit. */
  readonly signal: NodeJS.Signals | null
  /** The tail of its stderr (diagnostics for the log, never for the model). */
  readonly stderr: string
}

/** Settings and collaborators of {@link ScriptRunner}. */
export interface ScriptRunnerOptions {
  /** Upstream's process sandbox (`ctx.sandbox`). */
  readonly sandbox: () => Pick<SandboxProvider, 'confine'>
  /** Upstream's subprocess seam (`ctx.subprocess`). */
  readonly subprocess: () => Pick<SubprocessRuntime, 'spawn'>
  /** Absolute Python 3 that runs the script. */
  readonly python: string
  /** Address-space limit of each run, in bytes. */
  readonly maxMemoryBytes: number
  /** Runs at once; a further run waits for a free slot within its timeout. */
  readonly maxConcurrent: number
  /** Extra environment of the script (merged onto upstream's scrubbed base); `HOME` and `TMPDIR` are the run's folder. */
  readonly env: Readonly<Record<string, string>>
  /** Receives a cleanup failure; never shown to the model. */
  readonly warn: (message: string) => void
}

/** Grace of a stopped script, in milliseconds. */
const STOP_GRACE_MS = 2000

/** Bound of the script's kept stderr, in bytes. */
const STDERR_BYTES = 4096

/** Runs harness-owned Python scripts confined by upstream's sandbox, one private folder per run. */
export class ScriptRunner {
  /** Scripts running now. */
  private running = 0
  /** Runs waiting for a slot, first come first served. */
  private readonly waiting = new Set<() => void>()

  constructor(private readonly options: ScriptRunnerOptions) {}

  /**
   * Run one script on `run.input`.
   * @param run - the script, its arguments, the input and the bounds.
   * @returns the outcome once the script exited.
   * @throws the cancellation reason when `run.signal` aborted; what `run.input` threw; `SandboxUnavailableError`
   *   when no sandbox backend enforces the policy; a subprocess error when the script cannot start.
   */
  async run(run: ConverterRun): Promise<ConverterOutcome> {
    run.signal.throwIfAborted()
    if (!isAbsolute(run.script)) throw new TypeError(`image-studio converter: script ${JSON.stringify(run.script)} must be an absolute path`)
    const timeout = AbortSignal.timeout(run.timeoutMs)
    if (!await this.acquire(AbortSignal.any([run.signal, timeout]))) {
      run.signal.throwIfAborted()
      return {
        stdout: Buffer.alloc(0), overflowed: false, timedOut: true, outOfMemory: false, exitCode: null, signal: null,
        stderr: `no converter slot became free within ${String(run.timeoutMs)} ms (${String(this.options.maxConcurrent)} running)`,
      }
    }
    try {
      const folder = await realpath(await mkdtemp(join(tmpdir(), 'dsh-image-studio-')))
      try {
        return await this.runIn(folder, run, timeout)
      } finally {
        await rm(folder, { recursive: true, force: true }).catch((error: unknown) => {
          this.options.warn(`image-studio converter: could not remove ${folder}: ${String(error)}`)
        })
      }
    } finally {
      this.release()
    }
  }

  /** Take a slot, waiting until one is free; false when `signal` aborted first. */
  private acquire(signal: AbortSignal): Promise<boolean> {
    if (this.running < this.options.maxConcurrent) {
      this.running++
      return Promise.resolve(true)
    }
    return new Promise((resolve) => {
      const wake = (): void => {
        signal.removeEventListener('abort', abort)
        this.waiting.delete(wake)
        this.running++
        resolve(true)
      }
      const abort = (): void => {
        this.waiting.delete(wake)
        resolve(false)
      }
      this.waiting.add(wake)
      signal.addEventListener('abort', abort, { once: true })
    })
  }

  /** Free a slot and hand it to the oldest waiting run. */
  private release(): void {
    this.running--
    const [next] = this.waiting
    next?.()
  }

  private async runIn(folder: string, run: ConverterRun, timeout: AbortSignal): Promise<ConverterOutcome> {
    const { python, maxMemoryBytes } = this.options
    const signal = AbortSignal.any([run.signal, timeout])
    // The run's folder is the only writable place: upstream's workspace-write policy with it as the workspace root.
    const confined = await this.options.sandbox().confine(
      [python, '-I', '-c', PRELUDE, String(maxMemoryBytes), run.script, ...run.args],
      { mode: 'workspace-write', workspaceRoot: folder },
      signal,
    )
    const handle = this.options.subprocess().spawn({
      argv: confined.argv,
      cwd: folder,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: STDERR_BYTES } },
      graceMs: STOP_GRACE_MS,
      signal,
      env: { ...this.options.env, HOME: folder, TMPDIR: folder },
    })
    const chunks: Buffer[] = []
    let kept = 0
    let overflowed = false
    /* v8 ignore next -- `stdio.stdout: 'pipe'` above always gives a stdout stream. */
    const stdout = handle.stdout ?? Readable.from([])
    stdout.on('data', (chunk: Buffer) => {
      if (overflowed) return
      if (kept + chunk.byteLength > run.maxOutputBytes) {
        chunks.push(chunk.subarray(0, run.maxOutputBytes - kept))
        kept = run.maxOutputBytes
        overflowed = true
        handle.terminate()
        return
      }
      chunks.push(chunk)
      kept += chunk.byteLength
    })
    let inputError: { readonly error: unknown } | undefined
    /* v8 ignore next -- `stdio.stdin: 'pipe'` above always gives a stdin stream. */
    const stdin = handle.stdin ?? new PassThrough()
    const pump = pipeline(Readable.from(run.input), stdin).catch((error: unknown) => {
      // EPIPE and a destroyed stdin: the script exited before reading everything; its exit status reports why.
      if (hasErrno(error, 'EPIPE', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_PREMATURE_CLOSE')) return
      inputError = { error }
      handle.terminate()
    })
    // `done` settles once stdout has ended (or the grace after exit elapsed), so every kept chunk has arrived.
    const outcome = await handle.done
    const timedOut = timeout.aborted
    await pump
    run.signal.throwIfAborted()
    if (inputError !== undefined) throw inputError.error
    /* v8 ignore next -- `stdio.stderr` above sets a byte bound, so the stderr collector always exists. */
    const stderr = handle.collected.stderr?.readFrom(0).text.trim() ?? ''
    return {
      stdout: Buffer.concat(chunks, kept),
      overflowed,
      timedOut,
      outOfMemory: outcome.exitCode === OUT_OF_MEMORY_EXIT,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      stderr,
    }
  }
}
