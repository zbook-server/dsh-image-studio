// Build the published files of dsh-image-studio (package.json "files"):
//   lib/typert.host.js, lib/typert.remote-client.js   scripts/typert.mjs (upstream's Typert generator)
//   lib/index.js    the Host service, ESM for Node; the package's dependencies and the dsh packages it shares
//                   with the running dsh (peerDependencies) stay imports, everything else is bundled
//   lib/client.js   the browser half as upstream's client module format: one
//                   `window.__ModuleLoader__.load({ id, factory(require) })` registration whose factory returns
//                   the module's exports, with React, Cordis, Zod and the platform UI packages taken from the
//                   page's module table through `require` (upstream's ui-plugin guide and client-modules README)
import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { transform as transformCss } from 'lightningcss'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

rmSync(join(root, 'lib'), { recursive: true, force: true })
const typert = spawnSync(process.execPath, [join(root, 'scripts', 'typert.mjs')], { stdio: 'inherit' })
if (typert.status !== 0) process.exit(typert.status ?? 1)

// ── Host ────────────────────────────────────────────────────────────────────
const hostExternal = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})]
await build({
  entryPoints: [join(root, 'src', 'index.ts')],
  outfile: join(root, 'lib', 'index.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  // A bare specifier and its subpaths (`zod`, `@deepseek-ai/dsh-tools/pipeline`).
  external: hostExternal.flatMap(name => [name, `${name}/*`]),
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'warning',
})

// ── Client ──────────────────────────────────────────────────────────────────
// The page's module table (upstream PLATFORM_MODULES plus Cordis): required, never bundled.
const CLIENT_TABLE = [
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'zod',
  '@deepseek-ai/cordis', '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots', '@deepseek-ai/dsh-client-ui-slots/client',
  '@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-ui-primitives/client',
  '@deepseek-ai/dsh-client-ui-dockkit', '@deepseek-ai/dsh-client-ui-dockkit/client',
]
// Class names unique to this package, so its stylesheet cannot collide with another plugin's.
const CSS_PATTERN = 'dshis-[hash]-[local]'

/** CSS modules: `x.module.css` is its class map, `x.css?inline` its compiled text, from one lightningcss pass. */
const cssModules = {
  name: 'dsh-image-studio-css',
  setup(esbuild) {
    esbuild.onResolve({ filter: /\.css(\?inline)?$/ }, args => {
      const inline = args.path.endsWith('?inline')
      const file = join(args.resolveDir, inline ? args.path.slice(0, -'?inline'.length) : args.path)
      return { path: file, namespace: inline ? 'css-inline' : 'css-module' }
    })
    const compile = (file) => transformCss({
      filename: file, code: readFileSync(file), minify: true,
      cssModules: file.endsWith('.module.css') ? { pattern: CSS_PATTERN } : undefined,
    })
    esbuild.onLoad({ filter: /.*/, namespace: 'css-module' }, args => {
      const { exports } = compile(args.path)
      const map = Object.fromEntries(Object.entries(exports ?? {}).map(([key, value]) => [key, value.name]))
      return { contents: `export default ${JSON.stringify(map)}`, loader: 'js' }
    })
    esbuild.onLoad({ filter: /.*/, namespace: 'css-inline' }, args => {
      const { code } = compile(args.path)
      return { contents: `export default ${JSON.stringify(code.toString())}`, loader: 'js' }
    })
  },
}

const client = await build({
  entryPoints: [join(root, 'src', 'client', 'index.ts')],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: 'es2024',
  jsx: 'automatic',
  minify: true,
  legalComments: 'none',
  external: CLIENT_TABLE,
  alias: {
    // The generated Remote contribution (scripts/typert.mjs) and the wire types it names.
    'dsh-image-studio/remote': join(root, 'lib', 'typert.remote-client.js'),
  },
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [cssModules],
  logLevel: 'warning',
})
const body = client.outputFiles[0].text
// Every `require` the bundle makes must be a module-table row: anything else would fail in the browser.
const required = new Set([...body.matchAll(/\brequire\("([^"]+)"\)/g)].map(match => match[1]))
const unknown = [...required].filter(specifier => !CLIENT_TABLE.includes(specifier))
if (unknown.length > 0) throw new Error(`client bundle requires modules outside the page's module table: ${unknown.join(', ')}`)
const wrapped = `window.__ModuleLoader__.load({id:${JSON.stringify(manifest.name)},factory:require=>{var module={exports:{}};var exports=module.exports;${body}\nreturn module.exports}});\n`
const { writeFileSync } = await import('node:fs')
writeFileSync(join(root, 'lib', 'client.js'), wrapped)
console.log(`build: lib/index.js, lib/client.js (requires ${[...required].sort().join(', ')}), lib/typert.*`)
