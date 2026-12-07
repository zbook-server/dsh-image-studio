import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { defineConfig } from 'vitest/config'

const decoratorSyntax = /^\s*@[A-Za-z_$][\w$]*/m

/** Lower standard TypeScript decorators (`@Remote`) before Vite parses a source file, as upstream's test config does. */
function standardDecorators() {
  return {
    name: 'dsh-image-studio-standard-decorators',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      const file = id.split('?', 1)[0]!
      if (!/\.[cm]?tsx?$/.test(file) || !decoratorSyntax.test(code)) return
      const result = ts.transpileModule(code, {
        fileName: file,
        compilerOptions: {
          target: ts.ScriptTarget.ES2024,
          module: ts.ModuleKind.ESNext,
          jsx: file.endsWith('x') ? ts.JsxEmit.ReactJSX : undefined,
          sourceMap: true,
        },
      })
      return { code: result.outputText.replace(/\n?\/\/# sourceMappingURL=.*$/u, '\n'), map: result.sourceMapText }
    },
  }
}

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url))

/**
 * A Client package's `./client` export is its browser bundle (window.__ModuleLoader__), which Node cannot run; tests
 * load the published sources instead, as upstream's own tests resolve `<package>/client` to `src/client/index.ts`.
 */
function clientSources() {
  return {
    name: 'dsh-image-studio-client-sources',
    enforce: 'pre' as const,
    resolveId(source: string) {
      const match = /^@deepseek-ai\/(dsh-[a-z0-9-]+)\/client$/.exec(source)
      if (match === null) return null
      for (const candidate of [`src/client/index.ts`, `src/client/index.tsx`, `src/client.ts`]) {
        const file = here(`./node_modules/@deepseek-ai/${match[1]}/${candidate}`)
        if (existsSync(file)) return file
      }
      return null
    },
  }
}

export default defineConfig({
  plugins: [standardDecorators(), clientSources()],
  resolve: {
    alias: [
      // The generated Remote contribution (scripts/typert.mjs) and the wire types it names.
      { find: 'dsh-image-studio/remote', replacement: here('./lib/typert.remote-client.js') },
      { find: 'dsh-image-studio/types', replacement: here('./src/types.ts') },
    ],
  },
  css: { modules: { generateScopedName: '[local]' } },
  test: {
    include: ['tests/**/*.spec.ts', 'tests/**/*.spec.tsx'],
    setupFiles: ['./tests/setup-dom.ts'],
    testTimeout: 30_000,
    // Published dsh packages ship TypeScript sources that Node cannot load from node_modules: let Vite transform them.
    server: { deps: { inline: [/@deepseek-ai\//] } },
    execArgv: process.allowedNodeEnvironmentFlags.has('--webstorage') ? ['--no-webstorage'] : [],
  },
})
