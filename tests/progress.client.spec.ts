/** The queue line says the spec's words for each job phase. */
import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { StudioJobKey, StudioJobView } from '../src/types.ts'
import { en } from '../src/client/locales.ts'
import { jobFor, progressText } from '../src/client/progress.ts'

const key = brandString<StudioJobKey>('call-7')
const t = makeTranslate(en)

function view(overrides: Partial<StudioJobView>): StudioJobView {
  return { key, operation: 'variations', phase: 'waiting', index: 0, total: 4, ...overrides }
}

describe('progress text', () => {
  it('finds the job of one tool call or editor request', () => {
    const frame = { jobs: [view({}), view({ key: brandString<StudioJobKey>('editor-1') })] }
    expect(jobFor(frame, 'call-7')).toBe(frame.jobs[0])
    expect(jobFor(frame, 'editor-1')).toBe(frame.jobs[1])
    expect(jobFor(frame, 'call-8')).toBeUndefined()
  })

  it('says "Waiting for GPU…" while queued or unloading, then the image count', () => {
    expect(progressText(undefined, t)).toBeNull()
    expect(progressText(view({ phase: 'waiting' }), t)).toBe('Waiting for GPU…')
    expect(progressText(view({ phase: 'unloading' }), t)).toBe('Waiting for GPU…')
    expect(progressText(view({ phase: 'loading' }), t)).toBe('Loading the image model…')
    expect(progressText(view({ phase: 'running', index: 3 }), t)).toBe('Generating 3 of 4')
    expect(progressText(view({ phase: 'running', index: 1, total: 1, operation: 'generate' }), t)).toBe('Generating…')
  })

  it('shows Looking at the image… while a description runs, after the same waiting line', () => {
    const describing = { operation: 'describe' as const, total: 1 }
    expect(progressText(view({ ...describing, phase: 'unloading' }), t)).toBe('Waiting for GPU…')
    expect(progressText(view({ ...describing, phase: 'running', index: 1 }), t)).toBe('Looking at the image…')
  })
})
