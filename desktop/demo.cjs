'use strict'

// 演示与 smoke 共用的合成配额数据：不联网、不读认证、不保存布局。
function demoQuota(now = Date.now()) {
  const hour = 3600 * 1000
  return {
    glm: {
      data: {
        level: 'lite',
        tokenWindow: { usedPercent: 30, resetAt: now + 2.2 * hour, periodMs: 5 * hour },
        others: [{ type: 'TIME_LIMIT', label: 'MCP 余额', total: 100, current: 12, remaining: 88 }]
      },
      dataAt: now,
      error: null
    },
    codex: {
      data: {
        planType: 'prolite',
        windows: [
          {
            id: 'primary_window',
            label: '每周',
            usedPercent: 38,
            resetAt: now + 2.5 * 24 * hour,
            periodMs: 7 * 24 * hour
          }
        ],
        credits: 2,
        creditExpiries: [now + 1.5 * 24 * hour, now + 9 * 24 * hour]
      },
      dataAt: now,
      error: null
    }
  }
}

module.exports = { demoQuota }
