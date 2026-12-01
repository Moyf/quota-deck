import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const portable = process.argv.includes('--portable')
if (portable && process.platform !== 'win32')
  throw new Error('Portable desktop packaging currently targets Windows only')
const requestedOutput = process.argv.find((arg) => arg.startsWith('--output='))
const destination = requestedOutput
  ? path.resolve(root, requestedOutput.slice('--output='.length))
  : path.join(root, 'dist', 'desktop')
const output = portable ? path.join(destination, 'resources', 'app') : path.join(destination, 'app')
await fs.mkdir(path.join(output, 'desktop'), { recursive: true })
await fs.mkdir(path.join(output, 'src'), { recursive: true })
await fs.mkdir(path.join(output, 'assets'), { recursive: true })
for (const icon of ['icon.png', 'icon.ico'])
  await fs.copyFile(path.join(root, 'assets', icon), path.join(output, 'assets', icon))
for (const file of [
  'main.cjs',
  'preload.cjs',
  'preferences.cjs',
  'glm-key-store.cjs',
  'glm-key-preload.cjs',
  'glm-key.html',
  'glm-key.css',
  'glm-key.js',
  'index.html',
  'renderer.js',
  'quota.css',
  'quota-format.js',
  'layout.js',
  'demo.cjs'
]) {
  await fs.copyFile(path.join(root, 'desktop', file), path.join(output, 'desktop', file))
}
await fs.copyFile(path.join(root, 'src', 'quota.cjs'), path.join(output, 'src', 'quota.cjs'))
const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'))
await fs.writeFile(
  path.join(output, 'package.json'),
  `${JSON.stringify(
    {
      name: 'quota-deck',
      productName: 'Quota Deck',
      version: pkg.version,
      main: 'desktop/main.cjs',
      type: 'commonjs',
      license: 'MIT'
    },
    null,
    2
  )}\n`
)
await fs.copyFile(path.join(root, 'README.md'), path.join(output, 'README.md'))
await fs.copyFile(path.join(root, 'LICENSE'), path.join(output, 'LICENSE'))
if (portable) {
  const runtime = path.dirname(require('electron'))
  await fs.cp(runtime, destination, { recursive: true })
  // 只替换生成的应用入口图标，保留原始 Electron 可执行文件。
  const { NtExecutable, NtExecutableResource, Data, Resource } = await import('resedit')
  const exe = NtExecutable.from(await fs.readFile(path.join(runtime, 'electron.exe')), { ignoreCert: true })
  const resources = NtExecutableResource.from(exe)
  const iconFile = Data.IconFile.from(await fs.readFile(path.join(output, 'assets', 'icon.ico')))
  const groups = Resource.IconGroupEntry.fromEntries(resources.entries)
  for (const { id, lang } of groups.length ? groups : [{ id: 101, lang: 1033 }]) {
    Resource.IconGroupEntry.replaceIconsForResource(resources.entries, id, lang, iconFile.icons.map(({ data }) => data))
  }
  resources.outputResource(exe)
  const executable = path.join(destination, 'Quota Deck.exe')
  await fs.writeFile(executable, Buffer.from(exe.generate()))
  console.log(`Portable desktop: ${executable}`)
} else console.log(`Desktop app: ${output}`)
