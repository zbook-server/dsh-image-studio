import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { BUNDLED_REMBG_SCRIPT, checkConfig, CONFIG_DEFAULTS, ConfigSchema, parseConfig, transformLimits } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import ImageStudio from '../src/index.ts'
import { IMAGE_TOOL_NAMES, StudioJobKey } from '../src/names.ts'

/**
 * The two validators of a row: the Host service's inline schema followed by the cross-field check, as the service
 * runs them at load, and `parseConfig`, which dsh-image-mcp runs. Every case of the first suite holds for both.
 */
const VALIDATORS: Array<[string, (row: unknown) => Config]> = [
  ['the Host service schema', row => checkConfig(ImageStudio.Config(row as Partial<Config>))],
  ['parseConfig', parseConfig],
]

describe.each(VALIDATORS)('image-studio config through %s', (_name, validate) => {
  /** Validate a typed row. */
  const config = (row: Partial<Config>): Config => validate(row)
  /** Validate a JSON-shaped input the static type would refuse, like a cordis.yml row. */
  const parse = (row: string): Config => validate(JSON.parse(row))

  it('fills every field with neutral defaults', () => {
    expect(config({})).toEqual({
      sdControlURL: 'http://127.0.0.1:7860',
      sdTokenFile: '/run/secrets/sd-token',
      sdLoadTimeoutMs: 240_000,
      ollamaBaseURL: 'http://127.0.0.1:11434',
      leaseWaitTimeoutMs: 300_000,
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
      maxInputFileBytes: 67_108_864,
      maxInputPixels: 64_000_000,
      maxInputDimension: 8192,
      maxResultFileBytes: 20_971_520,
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
    })
  })

  it('maps the transform fields to the transform limits', () => {
    expect(transformLimits(config({})))
      .toEqual({ maxInputPixels: 40_000_000, maxOutputEdge: 8192, maxSteps: 10, maxImages: 4, defaultQuality: 85 })
  })

  it('refuses transform limits outside their ranges', () => {
    expect(() => config({ transformMaxImages: 1 })).toThrow()
    expect(() => config({ transformMaxImages: 9 })).toThrow()
    expect(() => config({ transformDefaultQuality: 0 })).toThrow()
    expect(() => config({ transformDefaultQuality: 101 })).toThrow()
    expect(() => config({ transformMaxSteps: 0 })).toThrow()
    expect(() => config({ transformMaxSteps: 51 })).toThrow()
    expect(() => config({ transformMaxOutputEdge: 255 })).toThrow()
    expect(() => config({ transformMaxInputPixels: 999_999 })).toThrow()
    expect(() => config({ transformMaxInputPixels: 268_402_690, maxInputPixels: 300_000_000 })).toThrow()
  })

  it('keeps every transform result readable as an input', () => {
    expect(() => config({ transformMaxInputPixels: 64_000_001 })).toThrow(
      'local-image-studio: transformMaxInputPixels 64000001 must not exceed maxInputPixels 64000000',
    )
    expect(config({ transformMaxInputPixels: 64_000_000 }).transformMaxInputPixels).toBe(64_000_000)
    expect(() => config({ transformMaxOutputEdge: 8193 })).toThrow('local-image-studio: transformMaxOutputEdge 8193 must not exceed maxInputDimension 8192')
    expect(config({ transformMaxOutputEdge: 16_383, maxInputDimension: 16_384 }).transformMaxOutputEdge).toBe(16_383)
    // WebP cannot encode an edge above 16383, so no larger result is allowed.
    expect(() => config({ transformMaxOutputEdge: 16_384, maxInputDimension: 16_384 })).toThrow()
  })

  it('refuses a describe model that is a URL or a path', () => {
    expect(() => config({ describeModel: 'http://x/y' })).toThrow()
    expect(() => config({ describeModel: '../m' })).toThrow()
    expect(() => config({ describeModel: '' })).toThrow()
    expect(config({ describeModel: 'library/qwen3-vl:4b-instruct' }).describeModel).toBe('library/qwen3-vl:4b-instruct')
  })

  it('keeps room in the description context for the image, the question and the answer', () => {
    expect(() => config({ describeNumCtx: 4096, describeMaxTokens: 1025 })).toThrow(
      'local-image-studio: describeNumCtx 4096 cannot hold a description: an image of describeMaxEdge 1024 px and the question take up to '
      + '3072 tokens, and describeMaxTokens 1025 more; raise describeNumCtx to at least 4097 or lower describeMaxEdge or describeMaxTokens',
    )
    expect(config({ describeNumCtx: 4096, describeMaxTokens: 1024 })).toMatchObject({ describeNumCtx: 4096, describeMaxTokens: 1024 })
    expect(() => config({ describeMaxEdge: 2048, describeMaxTokens: 2049 })).toThrow('describeMaxEdge 2048 px and the question take up to 6144 tokens')
    expect(config({ describeMaxEdge: 2048, describeMaxTokens: 2048 })).toMatchObject({ describeMaxEdge: 2048, describeMaxTokens: 2048 })
    expect(config({ describeMaxEdge: 1000 }).describeMaxEdge).toBe(1000)
  })

  it('refuses describe limits outside their ranges', () => {
    expect(() => config({ describeKeepAliveS: 601 })).toThrow()
    expect(config({ describeKeepAliveS: 600 }).describeKeepAliveS).toBe(600)
    expect(() => config({ describeNumCtx: 2048 })).toThrow()
    expect(() => config({ describeNumCtx: 32_769 })).toThrow()
    expect(() => config({ describeMaxTokens: 63 })).toThrow()
    expect(() => config({ describeMaxEdge: 255 })).toThrow()
    expect(() => config({ describeMaxEdge: 2049 })).toThrow()
    expect(() => config({ describeTimeoutMs: 0 })).toThrow()
  })

  it('keeps explicit overrides', () => {
    expect(config({ sdControlURL: 'http://127.0.0.1:7860', sdTokenFile: '/srv/token', inpaintModel: 'klein' }))
      .toMatchObject({ sdControlURL: 'http://127.0.0.1:7860', sdTokenFile: '/srv/token', inpaintModel: 'klein' })
  })

  it('refuses an inpaint model it does not have', () => {
    expect(() => parse('{"inpaintModel":"sdxl"}')).toThrow()
  })

  it('refuses a relative token file, rembg script, rembg Python or model folder', () => {
    expect(() => config({ sdTokenFile: 'dsh-sd-token' })).toThrow()
    expect(() => config({ rembgScript: 'rembg.py' })).toThrow()
    expect(() => config({ rembgPython: 'python3' })).toThrow()
    expect(() => config({ rembgModelDir: 'u2net' })).toThrow()
  })

  it('refuses a background-removal memory limit under 1 GiB and no concurrent run', () => {
    expect(() => config({ rembgMaxMemoryBytes: 512 * 1024 * 1024 })).toThrow()
    expect(() => config({ rembgMaxConcurrent: 0 })).toThrow()
  })

  it('defaults the rembg script to the copy this package ships', () => {
    expect(config({}).rembgScript).toMatch(/\/server\/rembg\.py$/u)
  })

  it('refuses a service address that is not an http(s) URL', () => {
    expect(() => config({ sdControlURL: 'dsh-sd:7860' })).toThrow()
    expect(() => config({ sdControlURL: 'ftp://dsh-sd' })).toThrow()
    expect(() => config({ ollamaBaseURL: 'ollama' })).toThrow()
    expect(config({ ollamaBaseURL: 'https://ollama.example:11434' }).ollamaBaseURL).toBe('https://ollama.example:11434')
  })

  it('refuses a lease wait that dsh-sd would cut short with 410', () => {
    expect(() => config({ leaseWaitTimeoutMs: 300_001 })).toThrow()
    expect(config({ leaseWaitTimeoutMs: 300_000 }).leaseWaitTimeoutMs).toBe(300_000)
    expect(() => config({ leaseWaitTimeoutMs: 0 })).toThrow()
  })

  it('refuses a heartbeat that does not leave dsh-sd\'s 60 s lease expiry room for a missed beat', () => {
    expect(() => config({ leaseHeartbeatMs: 30_001 })).toThrow()
    expect(config({ leaseHeartbeatMs: 30_000 }).leaseHeartbeatMs).toBe(30_000)
    expect(() => config({ leaseHeartbeatMs: 0 })).toThrow()
  })

  it('refuses a model load deadline at or below dsh-sd\'s own load timeout of 180 s', () => {
    expect(() => config({ sdLoadTimeoutMs: 180_000 })).toThrow()
    expect(config({ sdLoadTimeoutMs: 180_001 }).sdLoadTimeoutMs).toBe(180_001)
  })

  it('refuses a retry size above the default size or a size outside 256-2048', () => {
    expect(() => config({ defaultSize: 768, retrySize: 1024 })).toThrow('local-image-studio: retrySize 1024 must not exceed defaultSize 768')
    expect(config({ defaultSize: 768, retrySize: 768 })).toMatchObject({ defaultSize: 768, retrySize: 768 })
    expect(() => config({ defaultSize: 512 })).toThrow()
    expect(() => config({ defaultSize: 255 })).toThrow()
    expect(() => config({ defaultSize: 2049 })).toThrow()
    expect(() => config({ retrySize: 255 })).toThrow()
  })

  it('refuses a result limit above the attachment store\'s 20 MiB', () => {
    expect(() => config({ maxResultFileBytes: 20_971_521 })).toThrow()
    expect(config({ maxResultFileBytes: 20_971_520 }).maxResultFileBytes).toBe(20_971_520)
  })

  it('refuses zero, fractional or out-of-range numbers', () => {
    expect(() => config({ pollIntervalMs: 0 })).toThrow()
    expect(() => config({ requestTimeoutMs: 1.5 })).toThrow()
    expect(() => config({ jobTimeoutMs: 0 })).toThrow()
    expect(() => config({ turboSteps: 0 })).toThrow()
    expect(() => config({ kleinSteps: 0 })).toThrow()
    expect(() => config({ leaseTimeoutMs: 0 })).toThrow()
    expect(() => config({ ollamaUnloadRepeatMs: 0 })).toThrow()
    expect(() => config({ rembgTimeoutMs: 0 })).toThrow()
    expect(() => config({ maxInputFileBytes: 0 })).toThrow()
    expect(() => config({ maxInputPixels: 0 })).toThrow()
    expect(() => config({ maxInputDimension: 0 })).toThrow()
    expect(() => config({ maxVariations: 9 })).toThrow()
    expect(() => config({ maxVariations: 0 })).toThrow()
    expect(() => config({ inpaintStrength: 0.04 })).toThrow()
    expect(() => config({ inpaintStrength: 1.01 })).toThrow()
  })

  it('refuses an upscaler that is not a bare file stem', () => {
    expect(() => config({ upscaler: '' })).toThrow()
    expect(() => config({ upscaler: '../RealESRGAN_x4plus' })).toThrow()
    expect(config({ upscaler: '4x-UltraSharp' }).upscaler).toBe('4x-UltraSharp')
  })
})

/** One field's rules (`type`, `minimum`, `maximum`, `pattern`, `enum`, `default`), read from either schema library. */
type FieldRules = Readonly<Record<string, unknown>>

/** Drop the keys whose value is undefined, so two rule sets compare by what they state. */
function stated(rules: FieldRules): FieldRules {
  return Object.fromEntries(Object.entries(rules).filter(([, value]) => value !== undefined))
}

/** The rules of the Host service's inline schemastery schema, field by field. */
function inlineRules(): Record<string, FieldRules> {
  const fields = Object.entries(ImageStudio.Config.dict ?? {})
  return Object.fromEntries(fields.map(([key, schema]) => {
    const { meta } = schema
    if (schema.type === 'union') {
      const values: unknown[] = (schema.list ?? []).map((item): unknown => item.value)
      return [key, stated({ type: 'string', enum: values, default: meta.default })]
    }
    const type = schema.type === 'number' && meta.step === 1 ? 'integer' : schema.type
    return [key, stated({ type, minimum: meta.min, maximum: meta.max, pattern: meta.pattern?.source, default: meta.default })]
  }))
}

/** The rules of `parseConfig`'s zod schema, field by field, from its JSON Schema. */
function parseConfigRules(): Record<string, FieldRules> {
  const { properties = {} } = z.toJSONSchema(ConfigSchema)
  return Object.fromEntries(Object.entries(properties).map(([key, node]) => {
    if (typeof node === 'boolean') throw new Error(`${key}: a boolean schema`)
    const maximum = node.maximum === Number.MAX_SAFE_INTEGER ? undefined : node.maximum
    return [key, stated({ type: node.type, minimum: node.minimum, maximum, pattern: node.pattern, enum: node.enum, default: node.default })]
  }))
}

describe('image-studio config outside Cordis', () => {
  it('states the same field rules and defaults as the Host service\'s inline schema', () => {
    const inline = inlineRules()
    expect(Object.keys(inline)).toEqual(Object.keys(CONFIG_DEFAULTS))
    expect(parseConfigRules()).toEqual(inline)
    expect(ImageStudio.Config({})).toEqual(CONFIG_DEFAULTS)
  })

  it('names every unknown key and every field outside its bounds at once', () => {
    expect(() => parseConfig({ inpaintModle: 'turbo', defaultSize: 4096, upscaler: '../x' })).toThrow(
      'defaultSize: Too big: expected number to be <=2048; upscaler: Invalid string: must match pattern /^[A-Za-z0-9][A-Za-z0-9._-]*$/u; '
      + 'unknown key inpaintModle',
    )
    expect(() => parseConfig([])).toThrow('the row: Invalid input: expected object, received array')
  })

  it('runs the cross-field check', () => {
    expect(() => parseConfig({ defaultSize: 768, retrySize: 1024 })).toThrow('local-image-studio: retrySize 1024 must not exceed defaultSize 768')
  })
})

describe('image-studio names', () => {
  it('lists the eight image tools once each', () => {
    expect(IMAGE_TOOL_NAMES).toEqual([
      'image_generate', 'image_edit', 'image_inpaint', 'image_variations', 'image_upscale', 'image_remove_background',
      'image_describe', 'image_transform',
    ])
  })

  it('brands a job key without changing the string', () => {
    expect(StudioJobKey('call_1')).toBe('call_1')
  })
})
