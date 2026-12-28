import { readFileSync } from 'node:fs'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const root = JSON.parse(read('../package.json'))
const tauri = JSON.parse(read('../tauri-desktop/tauri.conf.json'))
const mac = JSON.parse(read('../tauri-desktop/tauri.macos.conf.json'))
if (tauri.productName !== 'Quota Deck' || (mac.productName ?? tauri.productName) !== 'Quota Deck' ||
    tauri.mainBinaryName !== tauri.productName || (mac.mainBinaryName ?? tauri.mainBinaryName) !== tauri.productName ||
    tauri.identifier !== 'io.github.moyf.quota-deck-rust' || (mac.identifier ?? tauri.identifier) !== tauri.identifier) {
  throw new Error('Unexpected product name or profile identifier')
}
// Keep NSIS artwork valid on every platform before packaging; NSIS MUI
// accepts 24-bit RGB BMPs with these dimensions, and the existing app ICO.
const nsis = tauri.bundle.windows.nsis
const artwork = path => readFileSync(new URL(path, new URL('../tauri-desktop/tauri.conf.json', import.meta.url)))
for (const key of ['installerIcon', 'uninstallerIcon']) {
  if (nsis[key] !== '../assets/icon.ico') throw new Error('Unexpected NSIS icon: ' + key)
  const ico = artwork(nsis[key])
  if (ico.length < 6 || ico.readUInt16LE(0) !== 0 || ico.readUInt16LE(2) !== 1 || ico.readUInt16LE(4) === 0) {
    throw new Error('Invalid NSIS ICO: ' + key)
  }
}
for (const [key, width, height] of [['headerImage', 150, 57], ['sidebarImage', 164, 314]]) {
  const bmp = artwork(nsis[key])
  if (bmp.length < 54 || bmp.toString('ascii', 0, 2) !== 'BM' ||
      bmp.readUInt32LE(2) !== bmp.length || bmp.readUInt32LE(14) !== 40 ||
      bmp.readInt32LE(18) !== width || bmp.readInt32LE(22) !== height ||
      bmp.readUInt16LE(26) !== 1 || bmp.readUInt16LE(28) !== 24 || bmp.readUInt32LE(30) !== 0) {
    throw new Error('Invalid NSIS BMP: ' + key)
  }
}
const manifest = /^\[package\]\r?\nname = "quota-deck-tauri"\r?\nversion = "([^"]+)"/m
const lock = /^\[\[package\]\]\r?\nname = "quota-deck-tauri"\r?\nversion = "([^"]+)"/m
const versions = [
  root.version,
  tauri.version,
  manifest.exec(read('../tauri-desktop/Cargo.toml'))?.[1],
  lock.exec(read('../tauri-desktop/Cargo.lock'))?.[1],
]
if (!versions[0] || versions.some(v => v !== versions[0])) {
  throw new Error('Release versions disagree: ' + JSON.stringify(versions))
}
if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== 'v' + root.version) {
  throw new Error('Release tag does not match package version')
}
console.log('Release version: ' + root.version)
