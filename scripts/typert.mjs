// Generate the Typert artifacts of the Host face (lib/typert.host.{js,d.ts} and
// lib/typert.remote-client.{js,d.ts,d.ts.map}) with upstream's published
// generator (@deepseek-ai/dsh-typert-generator), which analyzes a monorepo-
// shaped workspace: a root tsconfig.host.json referencing packages/*. This
// script stages the Host sources (src/ without src/client) in such a
// workspace under .typert/, runs the generator, and copies the artifacts to lib/.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WorkspaceTypertGenerator, writePackageArtifacts } from '@deepseek-ai/dsh-typert-generator'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const stage = join(root, '.typert')
const pkgDir = join(stage, 'packages', 'image-studio')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const base = JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8')).compilerOptions

rmSync(stage, { recursive: true, force: true })
mkdirSync(pkgDir, { recursive: true })
cpSync(join(root, 'src'), join(pkgDir, 'src'), { recursive: true, filter: source => !source.includes(`${join(root, 'src', 'client')}`) })
copyFileSync(join(root, 'server', 'rembg.py'), join(stage, 'rembg.py'))

const compilerOptions = { ...base, noEmit: false, declaration: true, composite: true, paths: undefined }
delete compilerOptions.paths
delete compilerOptions.jsx
// The generator recognizes @Remote and TypertRemoteService only when their declarations belong to a workspace
// package named @deepseek-ai/dsh-typert-protocol, and it refuses a merged interface (TypertResourceMap) with a
// declaration outside the workspace, as in upstream's monorepo: stage the published sources of the protocol and of
// the packages that augment TypertResourceMap as workspace packages, and resolve their specifiers to those sources.
const STAGED = ['dsh-typert-protocol']
const paths = {}
const references = []
for (const name of STAGED) {
  const dir = join(stage, 'packages', name)
  cpSync(join(root, 'node_modules', '@deepseek-ai', name), dir, { recursive: true, dereference: true })
  // The staged copy only lends declarations: drop its `ctx.typert` augmentation of Cordis, so the generator does not
  // treat the protocol as a contributor and analyze the registry's whole surface (whose merged interfaces span
  // packages outside this staging workspace). The runtime package is untouched.
  const typesFile = join(dir, 'src', 'types.ts')
  const types = readFileSync(typesFile, 'utf8')
  const augmentation = types.indexOf("declare module '@deepseek-ai/cordis' {")
  if (augmentation < 0) throw new Error('typert: the protocol no longer augments Cordis in src/types.ts; revisit scripts/typert.mjs')
  writeFileSync(typesFile, types.slice(0, augmentation))
  writeFileSync(join(dir, 'tsconfig.host.json'), JSON.stringify({
    compilerOptions: { ...compilerOptions, rootDir: 'src', outDir: 'lib/types', emitDeclarationOnly: true },
    include: ['src'],
  }, null, 2))
  paths[`@deepseek-ai/${name}`] = [`./packages/${name}/src/index.ts`]
  paths[`@deepseek-ai/${name}/*`] = [`./packages/${name}/src/*`]
  references.push({ path: `./packages/${name}/tsconfig.host.json` })
}
writeFileSync(join(stage, 'tsconfig.host.json'), JSON.stringify({
  compilerOptions: { ...compilerOptions, baseUrl: '.', paths },
  files: [],
  references: [...references, { path: './packages/image-studio/tsconfig.host.json' }],
}, null, 2))
writeFileSync(join(pkgDir, 'tsconfig.host.json'), JSON.stringify({
  compilerOptions: {
    ...compilerOptions, rootDir: 'src', outDir: 'lib/types', emitDeclarationOnly: true, rewriteRelativeImportExtensions: true,
    baseUrl: '../..', paths,
  },
  include: ['src'],
}, null, 2))
// The monorepo's package shape, which the generator validates: typed exports and the published artifact files.
writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
  name: manifest.name,
  version: manifest.version,
  type: 'module',
  exports: {
    '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
    './types': { types: './lib/types/types.d.ts', default: './lib/types/types.js' },
    './typert': { types: './lib/typert.host.d.ts', default: './lib/typert.host.js' },
    './remote': { types: './lib/typert.remote-client.d.ts', default: './lib/typert.remote-client.js' },
    './package.json': './package.json',
  },
  files: [
    'lib/typert.host.js', 'lib/typert.host.d.ts',
    'lib/typert.remote-client.js', 'lib/typert.remote-client.d.ts', 'lib/typert.remote-client.d.ts.map',
  ],
  dependencies: manifest.dependencies,
  peerDependencies: manifest.peerDependencies,
}, null, 2))

const generator = new WorkspaceTypertGenerator(stage)
const artifacts = generator.generateContributors(['host'])
if (artifacts.length !== 1) throw new Error(`typert: expected one Host artifact, got ${artifacts.length}`)
if (artifacts[0].remote === undefined) throw new Error('typert: the Host artifact has no Remote methods')
writePackageArtifacts(pkgDir, artifacts)
mkdirSync(join(root, 'lib'), { recursive: true })
for (const file of ['typert.host.js', 'typert.host.d.ts', 'typert.remote-client.js', 'typert.remote-client.d.ts', 'typert.remote-client.d.ts.map']) {
  const from = join(pkgDir, 'lib', file)
  if (!existsSync(from)) throw new Error(`typert: ${file} was not generated`)
  copyFileSync(from, join(root, 'lib', file))
}
console.log(`typert: ${artifacts.map(a => `${a.package} (${a.face})`).join(', ')} -> lib/`)
