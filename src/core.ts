/**
 * The host-agnostic image core: everything an image service needs without
 * Cordis, a Session, the tool runtime or a Workspace. The image-studio plugin
 * wraps it for chats; dsh-image-mcp (packages/local/image-mcp) wraps it for
 * PCs. `tests/core-imports.spec.ts` keeps this module graph free of harness
 * runtime imports.
 * @module dsh-image-studio/core
 */

export { CONFIG_DEFAULTS, DESCRIBE_QUESTION_MAX_CHARS, parseConfig, transformLimits } from './config.ts'
export type { Config, InpaintModel } from './config.ts'
export { decodeInputImage } from './input.ts'
export type { InputImageLimits } from './input.ts'
export { IMAGE_TOOL_NAMES, StudioJobKey } from './names.ts'
export { encodeBase64 } from './raster.ts'
export type { RembgOutcome, RembgRun } from './rembg.ts'
export { createStudioStack } from './stack.ts'
export type { ScriptRun, StudioStack, StudioStackOptions } from './stack.ts'
export type { StudioDescription, StudioJob, StudioOps, StudioResult } from './studio.ts'
export { failureDetail, failureReason, modelFailureText, StudioError } from './studio-error.ts'
export type { StudioFailureReason } from './studio-error.ts'
export { edgeDescription, generateEdgeBound, IMAGE_TOOL_TASKS } from './tool-concepts.ts'
export type { EdgeBound } from './tool-concepts.ts'
export { transformImage, transformStepsSchema } from './transform.ts'
export type { TransformFormat, TransformLimits, TransformResult, TransformStep, TransformStepsSchema } from './transform.ts'
export type { ImageToolName, StudioJobView } from './types.ts'
