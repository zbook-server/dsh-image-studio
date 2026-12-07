/**
 * `src/core.ts` and every module it reaches import no harness runtime: dsh-image-mcp runs it without Cordis, a
 * Session or a Workspace. Type-only imports are erased and allowed.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SRC = fileURLToPath(new URL('../src/', import.meta.url))
const FORBIDDEN = [
  '@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-attachment', '@deepseek-ai/dsh-sandbox-policy', '@deepseek-ai/dsh-local-confine-host',
  '@deepseek-ai/dsh-local-confine', '@deepseek-ai/dsh-typert-protocol', '@deepseek-ai/dsh-llm',
  '@deepseek-ai/schemastery',
]
/**
 * A static `import`/`export … from` (single or double quotes, a side-effect `import '…'` included) or a dynamic
 * `import('…')`; group 1 marks a type-only form, group 3 or 4 is the specifier.
 */
const IMPORT = /^\s*(?:import|export)\s+(type\s+)?(?:[^'";]*?\sfrom\s*)?(['"])([^'"]+)\2|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gmu

/**
 * The specifiers a module imports at run time; type-only imports are erased.
 * @param source - the module's text.
 * @returns the specifiers, in order.
 */
function runtimeSpecifiers(source: string): string[] {
  return [...source.matchAll(IMPORT)].flatMap(match => match[1] !== undefined ? [] : [match[3] ?? match[4]!])
}

/** Record the runtime import specifiers of `file` and of every relative module it reaches. */
function reach(file: string, seen: Map<string, string[]>): void {
  if (seen.has(file)) return
  const runtime: string[] = []
  seen.set(file, runtime)
  for (const specifier of runtimeSpecifiers(readFileSync(file, 'utf8'))) {
    if (specifier.startsWith('.')) reach(join(dirname(file), specifier), seen)
    else runtime.push(specifier)
  }
}

describe('image-studio core', () => {
  it('reads every import form, and only type-only ones are erased', () => {
    expect(runtimeSpecifiers([
      "import { a } from 'single'",
      'import { b } from "double"',
      "import 'side-effect-single'",
      'import "side-effect-double"',
      "export * from 'reexport'",
      'export { c } from "reexport-double"',
      'import d, {\n  e,\n} from \'multi-line\'',
      "const f = await import('dynamic')",
      "import type { G } from 'type-only'",
      "export type { H } from 'type-only-export'",
      "export const i = 'not an import'",
    ].join('\n'))).toEqual([
      'single', 'double', 'side-effect-single', 'side-effect-double', 'reexport', 'reexport-double', 'multi-line', 'dynamic',
    ])
  })

  it('reaches no harness runtime module', () => {
    const seen = new Map<string, string[]>()
    reach(join(SRC, 'core.ts'), seen)
    const offending = [...seen].flatMap(([file, specifiers]) => specifiers
      .filter(specifier => FORBIDDEN.some(name => specifier === name || specifier.startsWith(`${name}/`)))
      .map(specifier => `${file.slice(SRC.length)} -> ${specifier}`))
    expect(offending).toEqual([])
    const reached = [...seen.keys()].map(file => file.slice(SRC.length))
    expect(reached).toEqual(expect.arrayContaining(['config.ts', 'stack.ts', 'studio.ts', 'transform.ts', 'studio-error.ts', 'tool-concepts.ts']))
    expect(reached).not.toContain('index.ts')
    expect(reached).not.toContain('tools.ts')
  })

  it('loads without the plugin\'s peers and exports the core', async () => {
    const core = await import('../src/core.ts')
    expect(Object.keys(core).sort()).toEqual([
      'CONFIG_DEFAULTS', 'DESCRIBE_QUESTION_MAX_CHARS', 'IMAGE_TOOL_NAMES', 'IMAGE_TOOL_TASKS', 'StudioError', 'StudioJobKey',
      'createStudioStack', 'decodeInputImage', 'edgeDescription', 'encodeBase64', 'failureDetail', 'failureReason',
      'generateEdgeBound', 'modelFailureText', 'parseConfig', 'transformImage', 'transformLimits', 'transformStepsSchema',
    ])
  })
})
