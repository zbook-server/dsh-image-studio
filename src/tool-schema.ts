/**
 * Projection of the JSON Schema that zod emits onto the tool-parameter schema
 * of `@deepseek-ai/dsh-tools`, so a tool argument whose rules live in a zod
 * schema shared with another host is shown to the model from that one
 * definition. The tool-parameter schema has no numeric or item-count bounds,
 * so each bound becomes a sentence of the node's description, and the zod
 * schema stays the validator of those bounds. A keyword the projection does
 * not know fails when the tool is defined.
 * @module dsh-image-studio/tool-schema
 */

import type { z } from 'zod'
import type { ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'

/** A JSON Schema node as zod emits it. */
type JsonSchema = z.core.JSONSchema.JSONSchema

const KNOWN_KEYWORDS = new Set([
  '$schema', 'type', 'properties', 'required', 'additionalProperties', 'items', 'oneOf', 'enum', 'const', 'description',
  'minimum', 'maximum', 'minItems', 'maxItems',
])

/**
 * The sentence naming a range, or undefined without bounds; zod's integer schema emits `-MAX_SAFE_INTEGER` and
 * `MAX_SAFE_INTEGER` for "no minimum" and "no maximum".
 */
function range(min: number | undefined, max: number | undefined, unit: string): string | undefined {
  const lower = min === -Number.MAX_SAFE_INTEGER ? undefined : min
  const upper = max === Number.MAX_SAFE_INTEGER ? undefined : max
  if (lower !== undefined && upper !== undefined) return `From ${lower} to ${upper}${unit}.`
  if (lower !== undefined) return `At least ${lower}${unit}.`
  if (upper !== undefined) return `At most ${upper}${unit}.`
  return undefined
}

/** The node's description followed by its bounds, or no annotation when it has neither. */
function annotations(node: JsonSchema): { description?: string } {
  const bounds = node.type === 'array' ? range(node.minItems, node.maxItems, ' items') : range(node.minimum, node.maximum, '')
  const text = [node.description, bounds].filter(part => part !== undefined).join(' ')
  return text === '' ? {} : { description: text }
}

/** A child schema; a boolean schema has no projection. */
function child(value: boolean | JsonSchema, path: string): ValueSchemaSpec {
  if (typeof value === 'boolean') throw new Error(`${path}: a boolean schema has no tool-parameter form`)
  return valueSchemaOf(value, path)
}

/** `value` when `guard` accepts it. */
function literal<T>(value: unknown, guard: (candidate: unknown) => candidate is T, path: string): T {
  if (!guard(value)) throw new Error(`${path}: the literal ${JSON.stringify(value)} does not match the node's type`)
  return value
}

/** The node's `enum` and `const`, each checked against the node's type. */
function literals<T>(node: JsonSchema, guard: (candidate: unknown) => candidate is T, path: string): { enum?: T[]; const?: T } {
  return {
    ...node.enum === undefined ? {} : { enum: node.enum.map(value => literal(value, guard, `${path}.enum`)) },
    ...node.const === undefined ? {} : { const: literal(node.const, guard, `${path}.const`) },
  }
}

const isString = (candidate: unknown): candidate is string => typeof candidate === 'string'
const isNumber = (candidate: unknown): candidate is number => typeof candidate === 'number'

/**
 * Project a JSON Schema node, as `z.toJSONSchema` emits it, onto a tool-parameter value schema.
 * @param node - the JSON Schema of objects, arrays, strings and numbers, with descriptions and bounds.
 * @param path - how a projection error names the node, such as the argument name.
 * @returns the value schema, with each bound appended to its node's description.
 * @throws Error naming the path of a node that has no tool-parameter form.
 */
export function valueSchemaOf(node: JsonSchema, path: string): ValueSchemaSpec {
  const unknown = Object.keys(node).filter(key => !KNOWN_KEYWORDS.has(key))
  if (unknown.length > 0) throw new Error(`${path}: the keywords ${unknown.join(', ')} have no tool-parameter form`)
  const notes = annotations(node)
  if (node.oneOf !== undefined) {
    const [first, second, ...rest] = node.oneOf.map((branch, index) => valueSchemaOf(branch, `${path}.oneOf[${index}]`))
    if (first === undefined || second === undefined) throw new Error(`${path}: oneOf needs at least two branches`)
    return { oneOf: [first, second, ...rest], ...notes }
  }
  switch (node.type) {
    case 'object': {
      if (typeof node.additionalProperties !== 'boolean') throw new Error(`${path}: additionalProperties must be true or false`)
      const required = new Set(node.required)
      const properties: ParameterSchemaSpec = {}
      for (const [key, value] of Object.entries(node.properties ?? {})) {
        properties[key] = { ...child(value, `${path}.${key}`), ...required.has(key) ? { required: true } : {} }
      }
      return { type: 'object', additionalProperties: node.additionalProperties, properties, ...notes }
    }
    case 'array':
      if (Array.isArray(node.items)) throw new Error(`${path}: a tuple has no tool-parameter form`)
      return { type: 'array', ...node.items === undefined ? {} : { items: child(node.items, `${path}.items`) }, ...notes }
    case 'string':
      return { type: 'string', ...literals(node, isString, path), ...notes }
    case 'number':
      return { type: 'number', ...literals(node, isNumber, path), ...notes }
    case 'integer':
      return { type: 'integer', ...literals(node, isNumber, path), ...notes }
    default:
      throw new Error(`${path}: the type ${String(node.type)} has no tool-parameter form`)
  }
}
