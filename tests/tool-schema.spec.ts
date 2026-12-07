import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { valueSchemaOf } from '../src/tool-schema.ts'
import { transformStepsSchema } from '../src/transform.ts'

const LIMITS = { maxInputPixels: 4_000_000, maxOutputEdge: 2048, maxSteps: 10, maxImages: 4, defaultQuality: 85 }

describe('valueSchemaOf', () => {
  it('projects the transform steps with every description, and each bound as a sentence', () => {
    const steps = valueSchemaOf(z.toJSONSchema(transformStepsSchema(LIMITS)), 'steps')
    expect(steps).toMatchObject({
      type: 'array',
      description: 'What to do, in order, for example [{"op": "rotate", "degrees": 90}, {"op": "resize", "width": 800}]. From 1 to 10 items.',
    })
    const branches = 'items' in steps && steps.items !== undefined && 'oneOf' in steps.items ? steps.items.oneOf : []
    expect(branches).toHaveLength(9)
    expect(branches[0]).toEqual({
      type: 'object',
      additionalProperties: false,
      properties: {
        op: { type: 'string', const: 'resize', required: true },
        width: { type: 'integer', description: 'Target width in pixels. From 1 to 2048.' },
        height: { type: 'integer', description: 'Target height in pixels. From 1 to 2048.' },
        fit: {
          type: 'string', enum: ['inside', 'cover', 'fill'],
          description: 'inside (default): fit within width and height keeping the aspect ratio; cover: fill both and crop the rest; fill: stretch to exactly width × height.',
        },
      },
    })
    expect(branches[1]).toMatchObject({
      description: 'Keep the region width × height whose top-left corner is at left, top.',
      properties: { left: { type: 'integer', description: 'At least 0.', required: true } },
    })
    expect(branches[2]).toMatchObject({ properties: { degrees: { type: 'number', enum: [90, 180, 270], description: 'Clockwise.', required: true } } })
  })

  it('names an upper bound without a lower one, and leaves a node without either unannotated', () => {
    expect(valueSchemaOf(z.toJSONSchema(z.number().max(3)), 'x')).toEqual({ type: 'number', description: 'At most 3.' })
    expect(valueSchemaOf(z.toJSONSchema(z.array(z.string()).max(2)), 'x')).toEqual({ type: 'array', items: { type: 'string' }, description: 'At most 2 items.' })
    expect(valueSchemaOf(z.toJSONSchema(z.int().max(9)), 'x')).toEqual({ type: 'integer', description: 'At most 9.' })
    expect(valueSchemaOf(z.toJSONSchema(z.int()), 'x')).toEqual({ type: 'integer' })
    expect(valueSchemaOf({ type: 'array' }, 'x')).toEqual({ type: 'array' })
    expect(valueSchemaOf({ type: 'object', additionalProperties: true }, 'x')).toEqual({ type: 'object', additionalProperties: true, properties: {} })
  })

  it('refuses a node it has no tool-parameter form for, naming its path', () => {
    expect(() => valueSchemaOf(z.toJSONSchema(z.object({ name: z.string().regex(/^a/u) })), 'arg')).toThrow('arg.name: the keywords pattern have no tool-parameter form')
    expect(() => valueSchemaOf(z.toJSONSchema(z.boolean()), 'arg')).toThrow('arg: the type boolean has no tool-parameter form')
    expect(() => valueSchemaOf(z.toJSONSchema(z.object({}).catchall(z.string())), 'arg')).toThrow('arg: additionalProperties must be true or false')
    expect(() => valueSchemaOf({ type: 'object', additionalProperties: false, properties: { a: true } }, 'arg')).toThrow('arg.a: a boolean schema has no tool-parameter form')
    expect(() => valueSchemaOf({ type: 'array', items: [{ type: 'string' }] }, 'arg')).toThrow('arg: a tuple has no tool-parameter form')
    expect(() => valueSchemaOf({ oneOf: [{ type: 'string' }] }, 'arg')).toThrow('arg: oneOf needs at least two branches')
    expect(() => valueSchemaOf({ type: 'string', enum: [1] }, 'arg')).toThrow('arg.enum: the literal 1 does not match the node\'s type')
    expect(() => valueSchemaOf({ type: 'number', const: 'x' }, 'arg')).toThrow('arg.const: the literal "x" does not match the node\'s type')
  })
})
