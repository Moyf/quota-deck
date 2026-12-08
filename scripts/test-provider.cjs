'use strict'

// Offline only: never reads credentials or connects to a server.
const fs = require('node:fs')
const { MAX_CONFIG, validateConfig, mapResponse } = require('../src/extra-providers.cjs')

function readJson(file, limit) {
  const fd = fs.openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(limit + 1)
    const count = fs.readSync(fd, buffer, 0, buffer.length, 0)
    if (count > limit) throw new Error('文件过大')
    return JSON.parse(buffer.subarray(0, count).toString('utf8'))
  } finally { fs.closeSync(fd) }
}
try {
  if (process.argv.length !== 4) throw new Error('用法：node scripts/test-provider.cjs 配置.json 合成响应.json')
  const config = validateConfig(readJson(process.argv[2], MAX_CONFIG))
  const data = mapResponse(config, readJson(process.argv[3], 1024 * 1024))
  console.log(JSON.stringify(data, null, 2))
} catch (error) {
  console.error(error instanceof SyntaxError ? 'JSON 格式无效' : error.message)
  process.exitCode = 1
}
