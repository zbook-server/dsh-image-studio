/**
 * Deployment rows: the package's own bundle patch (patch.yml) inserts the one `image-studio` row naming this package,
 * configures nothing else. Parsed with upstream's Loader YAML
 * dialect (`parseEntryYaml`), so `!!js` rows elsewhere in the bundle parse as they do at boot.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'

interface Row {
  id?: string
  name?: string
  insert?: Row[]
  config?: Record<string, unknown>
}

const OWN_PATCH = fileURLToPath(new URL('../patch.yml', import.meta.url))
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  name: string
  files: string[]
  dsh: { bundle: { patch: string } }
}

function rows(path: string): Row[] {
  return parseEntryYaml(readFileSync(path, 'utf8')) as Row[]
}

describe('image-studio deployment rows', () => {
  it('declares its own bundle patch, which inserts the one image-studio row naming the package', () => {
    expect(manifest.dsh.bundle.patch).toBe('./patch.yml')
    expect(manifest.files).toContain('patch.yml')
    const inserted = rows(OWN_PATCH).flatMap(entry => entry.insert ?? [])
    expect(inserted).toEqual([{ id: 'image-studio', name: manifest.name }])
  })
})
