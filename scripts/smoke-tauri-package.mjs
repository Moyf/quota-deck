import { spawn } from 'node:child_process'

const binary = process.argv[2]
if (!binary) throw new Error('Pass the exact packaged executable')
const child = spawn(binary, ['--smoke-test'], { stdio: 'inherit', windowsHide: true })
const watchdog = setTimeout(() => {
  console.error('Timed out waiting for packaged WebView to signal readiness')
  child.kill('SIGKILL')
  process.exitCode = 1
}, 45000)
child.once('error', error => {
  clearTimeout(watchdog)
  console.error(error.message)
  process.exitCode = 1
})
child.once('exit', (code, signal) => {
  clearTimeout(watchdog)
  if (signal || code !== 0) {
    console.error('Packaged app did not start successfully:', signal ?? code)
    process.exitCode = 1
  }
})
