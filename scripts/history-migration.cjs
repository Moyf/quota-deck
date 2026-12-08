'use strict'
const { readPair, preview } = require('./history-migration-core.cjs')
async function main() {
  if (process.argv.length !== 6 || process.argv[2] !== '--preflight' || process.argv[3] !== '--source-target') throw new Error('用法: node scripts/history-migration.cjs --preflight --source-target <旧历史文件> <新历史文件>')
  const { left, right } = await readPair(process.argv[4], process.argv[5])
  process.stdout.write(JSON.stringify({ ...preview(left.data, right.data), note: '只读预检；尚未验证停写、账号分组或执行迁移' }, null, 2) + '\n')
}
main().catch(() => { console.error('预检失败：请检查文件是否存在、可读取、为不同的普通文件且未发生变化。'); process.exitCode = 1 })
