/**
 * image-studio configuration: the {@link Config} type, its defaults
 * ({@link CONFIG_DEFAULTS}), the field patterns and dsh-sd bounds the schema
 * uses, the cross-field check, and {@link parseConfig} for hosts without
 * Cordis. The Cordis schema is the inline `static Config` of the Host service
 * in `index.ts`, where the config catalog walks it; it takes every default from
 * {@link CONFIG_DEFAULTS}, and `tests/config.spec.ts` keeps its bounds equal to
 * {@link parseConfig}'s. Every default is this deployment's container-side
 * value: hostnames on `dsh_internal` and paths inside the `dsh` container.
 * Fields that must agree with the companion dsh-sd project's `models.json` name the dsh-sd value
 * they are bounded by.
 * @module dsh-image-studio/config
 */

import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { TransformLimits } from './transform.ts'

/** The model set that serves inpainting; the install spike (plan 06 Task 1) decided `turbo`. */
export type InpaintModel = 'turbo' | 'klein'

/** Container paths in Config must be absolute. */
export const ABSOLUTE_PATH = /^\//u

/** Service addresses are plain `http(s)://host[:port]` origins; paths and credentials are not accepted. */
export const HTTP_ORIGIN = /^https?:\/\/[^/\s?#@]+\/?$/u

/** An upscaler is a file stem, never a path. */
export const FILE_STEM = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u

/** dsh-sd `lease_wait_max_s` (300): it drops a ticket that waited longer, and the poll answers 410. */
export const SD_LEASE_WAIT_MAX_MS = 300_000

/** Half of dsh-sd `lease_ttl_s` (60): a heartbeat above it leaves no room for one missed beat. */
export const SD_LEASE_HEARTBEAT_MAX_MS = 30_000

/** dsh-sd `load_timeout_s` (180): the harness must outwait the control server's own load deadline. */
export const SD_LOAD_TIMEOUT_MS = 180_000

/** WebP's largest width and height, so every `image_transform` result can be encoded in each format. */
export const WEBP_MAX_EDGE = 16_383

/** Largest attachment the store accepts; results are stored there first. */
export const ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024

/** An Ollama model name (`name[:tag]`, optionally namespaced); never a URL or a path. */
export const OLLAMA_MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._-]+)*(?::[A-Za-z0-9._-]+)?$/u

/** Least address space of one background removal: onnxruntime cannot load u2net under 2 GiB. */
export const REMBG_MIN_MEMORY_BYTES = 1024 * 1024 * 1024

/**
 * The background-removal script this package ships (`server/rembg.py`), as an absolute path: beside `lib/` in the
 * installed package, beside `src/` in the source tree.
 */
export const BUNDLED_REMBG_SCRIPT = fileURLToPath(new URL('../server/rembg.py', import.meta.url))

/** Longest `image_describe` question, in characters. */
export const DESCRIBE_QUESTION_MAX_CHARS = 2000

/** Edge in pixels of the image area that costs the vision model one prompt token (qwen3-vl: 16 px patches merged 2x2). */
const DESCRIBE_PIXELS_PER_TOKEN_EDGE = 32

/** Prompt tokens kept for the question and the prompt template: the longest question at one token per character, rounded up. */
const DESCRIBE_QUESTION_TOKENS = 2048

/**
 * Prompt tokens of one description request at most: the image fitted to `maxEdge` (a 1024x1024 image with a short
 * question measured 1041 tokens on qwen3-vl:4b) plus the question reserve.
 * @param maxEdge - Config `describeMaxEdge`.
 * @returns the token count the context must hold before the answer.
 */
function describeInputTokens(maxEdge: number): number {
  return Math.ceil(maxEdge / DESCRIBE_PIXELS_PER_TOKEN_EDGE) ** 2 + DESCRIBE_QUESTION_TOKENS
}

/** Deployment configuration of the image-studio plugin. */
export interface Config {
  /** Base URL of the dsh-sd control server, which also forwards the sd-server API of the loaded model. */
  sdControlURL: string
  /** Absolute path of the file holding dsh-sd's bearer token (the compose secret `dsh-sd-token`). */
  sdTokenFile: string
  /** Deadline for one `POST /model` (stop the other model, load this one); above the control server's `load_timeout_s` of 180 s. */
  sdLoadTimeoutMs: number
  /** Ollama base URL whose models a job unloads (`dsh-gw`'s `ollama` alias). */
  ollamaBaseURL: string
  /** Longest wait for a dsh-sd lease ticket to be granted; at most dsh-sd's `lease_wait_max_s` of 300 s. */
  leaseWaitTimeoutMs: number
  /** Interval between lease heartbeats while a job holds the lease; at most half of dsh-sd's `lease_ttl_s` of 60 s. */
  leaseHeartbeatMs: number
  /** Longest wait for Ollama to release the GPU once the lease is granted (a chat reply may still be streaming). */
  leaseTimeoutMs: number
  /**
   * Least time between two `keep_alive: 0` requests for one Ollama model that stays loaded while the GPU is freed:
   * another request to that model resets its keep_alive, so the unload is asked again.
   */
  ollamaUnloadRepeatMs: number
  /** Poll interval for Ollama `/api/ps` and sd-server job status. */
  pollIntervalMs: number
  /** Deadline for one HTTP request to Ollama or dsh-sd (not a whole job, a model load or a lease long poll). */
  requestTimeoutMs: number
  /** Deadline for one sd-server job from submit to result. */
  jobTimeoutMs: number
  /** Default output edge for generation; also the long-edge cap for edit inputs. */
  defaultSize: number
  /** Long edge of the one retry after a job fails (usually out of VRAM); at most `defaultSize`. */
  retrySize: number
  /** Sampling steps for Z-Image-Turbo. */
  turboSteps: number
  /** Sampling steps for FLUX.2 klein 4B. */
  kleinSteps: number
  /** Model set used by `image_inpaint` and the editor's masked apply. */
  inpaintModel: InpaintModel
  /** Denoising strength inside the mask. */
  inpaintStrength: number
  /** Upper bound for `n` in variations. */
  maxVariations: number
  /** Upscaler file stem in `--hires-upscalers-dir` (a ×4 model; the result is resized to ×2). */
  upscaler: string
  /** Absolute path of the background-removal script `rembg.py`; the copy this package ships by default. */
  rembgScript: string
  /** Absolute Python that runs `rembgScript`, with `rembg[cpu]` installed (the image's `/opt/rembg` venv). */
  rembgPython: string
  /** `U2NET_HOME` of the script: holds `models/u2net/u2net.onnx` and the warmed `numba-cache` (the image build). */
  rembgModelDir: string
  /** Address-space limit of one background removal (`RLIMIT_AS`), in bytes; at least 1 GiB. */
  rembgMaxMemoryBytes: number
  /** Background removals running at once; a further one waits within its timeout. */
  rembgMaxConcurrent: number
  /** Deadline for one background removal. */
  rembgTimeoutMs: number
  /** Largest image file an `image` or `mask` path may name; a read fills a buffer of at most this size. */
  maxInputFileBytes: number
  /**
   * Largest width times height of an input image, by id or by path; refused before its pixels are decoded. The default
   * is the attachment store's own decoded-pixel limit.
   */
  maxInputPixels: number
  /** Largest width and largest height of an input image; the default is the attachment store's per-side limit. */
  maxInputDimension: number
  /** Largest result PNG stored and written to the chat's `images/` folder; at most the attachment store's 20 MiB. */
  maxResultFileBytes: number
  /** Ollama model that `image_describe` asks: a vision model, MAS's base model by default. */
  describeModel: string
  /**
   * Context window of a description request (`options.num_ctx`). It holds the image, the question and the answer;
   * 8192 keeps `qwen3-vl:4b` entirely on the 6 GB GPU.
   */
  describeNumCtx: number
  /** Seconds Ollama keeps the vision model after answering; 0 unloads it at once. The next image job unloads it anyway. */
  describeKeepAliveS: number
  /**
   * Longest output of a description request, in tokens (`options.num_predict`). The vision model thinks before it
   * answers, and the thinking counts against this limit.
   */
  describeMaxTokens: number
  /** Long edge the image is fitted to before it is sent to the vision model. */
  describeMaxEdge: number
  /** Deadline of one description request, the model load included; the GPU lease wait is bounded separately. */
  describeTimeoutMs: number
  /**
   * Largest image `image_transform` reads, in pixels (sharp `limitInputPixels`), for each of its images; also the
   * largest result of every step. At most `maxInputPixels`, so every result can be read back as an input.
   */
  transformMaxInputPixels: number
  /** Longest edge an `image_transform` step may produce; at most `maxInputDimension` and WebP's 16383. */
  transformMaxOutputEdge: number
  /** Most steps in one `image_transform` call. */
  transformMaxSteps: number
  /** Most images in one `image_transform` call, the first image included (combine). */
  transformMaxImages: number
  /** JPEG and WebP quality of `image_transform` when the call gives none. */
  transformDefaultQuality: number
}

/**
 * The limits of `image_transform` from Config, so every host builds them the same way.
 * @param config - the validated row.
 * @returns the five `transform*` values as {@link TransformLimits}.
 */
export function transformLimits(config: Config): TransformLimits {
  return {
    maxInputPixels: config.transformMaxInputPixels,
    maxOutputEdge: config.transformMaxOutputEdge,
    maxSteps: config.transformMaxSteps,
    maxImages: config.transformMaxImages,
    defaultQuality: config.transformDefaultQuality,
  }
}

/**
 * Reject combinations the per-field schema cannot see; the Host service runs it at load.
 * @param config - the row after field validation and defaulting.
 * @returns the same row.
 * @throws Error naming the fields when the combination is invalid.
 */
export function checkConfig(config: Config): Config {
  if (config.retrySize > config.defaultSize) {
    throw new Error(`local-image-studio: retrySize ${config.retrySize} must not exceed defaultSize ${config.defaultSize}`)
  }
  const input = describeInputTokens(config.describeMaxEdge)
  if (input + config.describeMaxTokens > config.describeNumCtx) {
    throw new Error(
      `local-image-studio: describeNumCtx ${config.describeNumCtx} cannot hold a description: an image of describeMaxEdge `
      + `${config.describeMaxEdge} px and the question take up to ${input} tokens, and describeMaxTokens ${config.describeMaxTokens} `
      + `more; raise describeNumCtx to at least ${input + config.describeMaxTokens} or lower describeMaxEdge or describeMaxTokens`,
    )
  }
  // A transform result is saved as a new image that later calls read as an input, so it must pass the input limits.
  if (config.transformMaxInputPixels > config.maxInputPixels) {
    throw new Error(`local-image-studio: transformMaxInputPixels ${config.transformMaxInputPixels} must not exceed maxInputPixels ${config.maxInputPixels}`)
  }
  if (config.transformMaxOutputEdge > config.maxInputDimension) {
    throw new Error(`local-image-studio: transformMaxOutputEdge ${config.transformMaxOutputEdge} must not exceed maxInputDimension ${config.maxInputDimension}`)
  }
  return config
}

/** The default of every {@link Config} field; the Host service's inline schema and {@link parseConfig} both use it. */
export const CONFIG_DEFAULTS: Readonly<Config> = {
  sdControlURL: 'http://127.0.0.1:7860',
  sdTokenFile: '/run/secrets/sd-token',
  sdLoadTimeoutMs: 240_000,
  ollamaBaseURL: 'http://127.0.0.1:11434',
  leaseWaitTimeoutMs: SD_LEASE_WAIT_MAX_MS,
  leaseHeartbeatMs: 10_000,
  leaseTimeoutMs: 300_000,
  ollamaUnloadRepeatMs: 5000,
  pollIntervalMs: 500,
  requestTimeoutMs: 15_000,
  jobTimeoutMs: 600_000,
  defaultSize: 1024,
  retrySize: 768,
  turboSteps: 8,
  kleinSteps: 4,
  inpaintModel: 'turbo',
  inpaintStrength: 0.8,
  maxVariations: 4,
  upscaler: 'RealESRGAN_x4plus',
  rembgScript: BUNDLED_REMBG_SCRIPT,
  rembgPython: '/opt/rembg/bin/python3',
  rembgModelDir: '/opt/rembg/u2net',
  rembgMaxMemoryBytes: 3 * 1024 * 1024 * 1024,
  rembgMaxConcurrent: 1,
  rembgTimeoutMs: 120_000,
  maxInputFileBytes: 64 * 1024 * 1024,
  maxInputPixels: 64_000_000,
  maxInputDimension: 8192,
  maxResultFileBytes: ATTACHMENT_MAX_BYTES,
  describeModel: 'qwen3-vl:4b',
  describeNumCtx: 8192,
  describeKeepAliveS: 0,
  describeMaxTokens: 1536,
  describeMaxEdge: 1024,
  describeTimeoutMs: 180_000,
  transformMaxInputPixels: 40_000_000,
  transformMaxOutputEdge: 8192,
  transformMaxSteps: 10,
  transformMaxImages: 4,
  transformDefaultQuality: 85,
}

const D = CONFIG_DEFAULTS

/**
 * The fields of {@link Config} with the bounds of the Host service's inline schema and the defaults of
 * {@link CONFIG_DEFAULTS}, unknown keys refused; `tests/config.spec.ts` compares it with the inline schema field by
 * field.
 */
export const ConfigSchema = z.strictObject({
  sdControlURL: z.string().regex(HTTP_ORIGIN).default(D.sdControlURL),
  sdTokenFile: z.string().regex(ABSOLUTE_PATH).default(D.sdTokenFile),
  sdLoadTimeoutMs: z.int().min(SD_LOAD_TIMEOUT_MS + 1).default(D.sdLoadTimeoutMs),
  ollamaBaseURL: z.string().regex(HTTP_ORIGIN).default(D.ollamaBaseURL),
  leaseWaitTimeoutMs: z.int().min(1).max(SD_LEASE_WAIT_MAX_MS).default(D.leaseWaitTimeoutMs),
  leaseHeartbeatMs: z.int().min(1).max(SD_LEASE_HEARTBEAT_MAX_MS).default(D.leaseHeartbeatMs),
  leaseTimeoutMs: z.int().min(1).default(D.leaseTimeoutMs),
  ollamaUnloadRepeatMs: z.int().min(1).default(D.ollamaUnloadRepeatMs),
  pollIntervalMs: z.int().min(1).default(D.pollIntervalMs),
  requestTimeoutMs: z.int().min(1).default(D.requestTimeoutMs),
  jobTimeoutMs: z.int().min(1).default(D.jobTimeoutMs),
  defaultSize: z.int().min(256).max(2048).default(D.defaultSize),
  retrySize: z.int().min(256).max(2048).default(D.retrySize),
  turboSteps: z.int().min(1).default(D.turboSteps),
  kleinSteps: z.int().min(1).default(D.kleinSteps),
  inpaintModel: z.enum(['turbo', 'klein']).default(D.inpaintModel),
  inpaintStrength: z.number().min(0.05).max(1).default(D.inpaintStrength),
  maxVariations: z.int().min(1).max(8).default(D.maxVariations),
  upscaler: z.string().regex(FILE_STEM).default(D.upscaler),
  rembgScript: z.string().regex(ABSOLUTE_PATH).default(D.rembgScript),
  rembgPython: z.string().regex(ABSOLUTE_PATH).default(D.rembgPython),
  rembgModelDir: z.string().regex(ABSOLUTE_PATH).default(D.rembgModelDir),
  rembgMaxMemoryBytes: z.int().min(REMBG_MIN_MEMORY_BYTES).default(D.rembgMaxMemoryBytes),
  rembgMaxConcurrent: z.int().min(1).default(D.rembgMaxConcurrent),
  rembgTimeoutMs: z.int().min(1).default(D.rembgTimeoutMs),
  maxInputFileBytes: z.int().min(1).default(D.maxInputFileBytes),
  maxInputPixels: z.int().min(1).default(D.maxInputPixels),
  maxInputDimension: z.int().min(1).default(D.maxInputDimension),
  maxResultFileBytes: z.int().min(1).max(ATTACHMENT_MAX_BYTES).default(D.maxResultFileBytes),
  describeModel: z.string().regex(OLLAMA_MODEL).default(D.describeModel),
  describeNumCtx: z.int().min(4096).max(32_768).default(D.describeNumCtx),
  describeKeepAliveS: z.int().min(0).max(600).default(D.describeKeepAliveS),
  describeMaxTokens: z.int().min(64).default(D.describeMaxTokens),
  describeMaxEdge: z.int().min(256).max(2048).default(D.describeMaxEdge),
  describeTimeoutMs: z.int().min(1).default(D.describeTimeoutMs),
  transformMaxInputPixels: z.int().min(1_000_000).max(268_402_689).default(D.transformMaxInputPixels),
  transformMaxOutputEdge: z.int().min(256).max(WEBP_MAX_EDGE).default(D.transformMaxOutputEdge),
  transformMaxSteps: z.int().min(1).max(50).default(D.transformMaxSteps),
  transformMaxImages: z.int().min(2).max(8).default(D.transformMaxImages),
  transformDefaultQuality: z.int().min(1).max(100).default(D.transformDefaultQuality),
})

/**
 * Validate a Config row on a host without Cordis (dsh-image-mcp): the same fields, bounds and defaults as the Host
 * service's inline schema, then {@link checkConfig}.
 * @param row - the row as parsed from JSON; absent fields take {@link CONFIG_DEFAULTS}.
 * @returns the complete Config.
 * @throws Error naming every unknown key and every field outside its bounds, or the cross-field problem.
 */
export function parseConfig(row: unknown): Config {
  const parsed = ConfigSchema.safeParse(row)
  if (!parsed.success) {
    const problems = parsed.error.issues.flatMap(issue => issue.code === 'unrecognized_keys'
      ? issue.keys.map(key => `unknown key ${key}`)
      : [`${issue.path.length === 0 ? 'the row' : issue.path.join('.')}: ${issue.message}`])
    throw new Error(problems.join('; '))
  }
  return checkConfig(parsed.data)
}
