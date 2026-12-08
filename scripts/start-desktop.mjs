import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SMOKE_TIMEOUT_MS = Number(process.env.QUOTA_DECK_SMOKE_TIMEOUT_MS) || 90000

// 主进程脚本有语法错误时，Electron 会弹出一个模态错误框并一直等人点；本脚本以隐藏窗口的方式
// 启动它，那个框看不见，表现为无声地挂起。所以先做一次纯编译检查，把这种情况变成明确的报错。
async function findSyntaxError(dirs) {
  for (const dir of dirs) {
    for (const name of await fs.readdir(dir).catch(() => [])) {
      if (!/\.(cjs|js)$/.test(name)) continue
      const file = path.join(dir, name)
      try {
        new vm.Script(await fs.readFile(file, 'utf8'), { filename: file })
      } catch (error) {
        return { file: path.relative(root, file), message: error.message }
      }
    }
  }
  return null
}

const syntaxError = await findSyntaxError([path.join(root, 'desktop'), path.join(root, 'src')])
if (syntaxError) {
  console.error(`Syntax error in ${syntaxError.file}:\n${syntaxError.message}`)
  process.exitCode = 1
} else {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_NO_ATTACH_CONSOLE
  // smoke 每次使用一个一次性的临时目录存放用户数据，跑完即删，不在系统临时目录里累积。
  const smokeDir = process.argv.includes('--smoke-test')
    ? await fs.mkdtemp(path.join(os.tmpdir(), 'quota-deck-smoke-run-'))
    : null
  if (smokeDir) env.QUOTA_DECK_SMOKE_DIR = smokeDir
  const child = spawn(
    require('electron'),
    [path.join(root, 'desktop/main.cjs'), ...process.argv.slice(2)],
    {
      cwd: root,
      env,
      stdio: 'inherit',
      windowsHide: true
    }
  )
  // smoke 必须自己结束：启动阶段的运行时错误同样会停在看不见的错误框里，到时限就结束并判为失败。
  let watchdog = null
  if (smokeDir) {
    watchdog = setTimeout(() => {
      console.error(
        `Smoke test did not finish within ${SMOKE_TIMEOUT_MS / 1000}s and was ended. ` +
          'Electron may be stuck on a hidden startup error dialog; run desktop/main.cjs directly to see it.'
      )
      process.exitCode = 1
      child.kill()
    }, SMOKE_TIMEOUT_MS)
    watchdog.unref()
  }
  child.once('error', () => {
    clearTimeout(watchdog)
    console.error('Cannot launch Electron. Run pnpm install --frozen-lockfile first.')
    process.exitCode = 1
    void removeSmokeData()
  })
  child.once('exit', (code) => {
    clearTimeout(watchdog)
    process.exitCode = code ?? 1
    void removeSmokeData()
  })
  async function removeSmokeData() {
    if (!smokeDir) return
    if (env.QUOTA_DECK_KEEP_SMOKE_DATA === '1') {
      console.log(`Smoke data retained: ${smokeDir}`)
      return
    }
    try {
      // 进程刚退出时个别文件可能仍被占用，带重试。
      await fs.rm(smokeDir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    } catch (error) {
      console.error(
        `Smoke data could not be removed and is still in ${smokeDir}: ${error.code || error.message}`
      )
    }
  }
}
