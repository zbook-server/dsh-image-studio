/** Both dictionaries are complete, non-empty, and carry the spec's copy exactly. */
import { describe, expect, it } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en, NS, zh } from '../src/client/locales.ts'

/** Names of the `{name}` placeholders in one string. */
function placeholders(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]!).sort()
}

describe('localImageStudio dictionaries', () => {
  it('owns the localImageStudio namespace', () => {
    expect(NS).toBe('localImageStudio')
  })

  it('has non-empty text in both languages for every key', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    for (const [key, text] of Object.entries(en)) expect(text.trim(), `en ${key}`).not.toBe('')
    for (const [key, text] of Object.entries(zh)) expect(text.trim(), `zh ${key}`).not.toBe('')
  })

  it('uses the same placeholders in both languages', () => {
    for (const key of Object.keys(zh) as (keyof typeof zh)[]) {
      expect(placeholders(en[key]), key).toEqual(placeholders(zh[key]))
    }
  })

  it('uses the spec copy for the queue line, the quick actions and Send to chat', () => {
    const t = makeTranslate(en)
    expect(t('progress.waiting')).toBe('Waiting for GPU…')
    expect(t('progress.generatingOf', { index: 3, total: 4 })).toBe('Generating 3 of 4')
    expect([en['actions.removeBackground'], en['actions.upscale'], en['actions.variations']]).toEqual(['Remove background', 'Upscale ×2', 'Variations ×4'])
    expect(en['send.action']).toBe('Send to chat')
    expect(en['gallery.edit']).toBe('Edit')
  })

  it('names no backend in either language', () => {
    for (const text of [...Object.values(en), ...Object.values(zh)]) {
      expect(text).not.toMatch(/dsh-sd|sd\.cpp|rembg|real-?esrgan|stable diffusion|ollama/i)
    }
  })
})
