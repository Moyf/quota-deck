'use strict'

// Fictional data only. This module has no network, credentials, or filesystem I/O.
const SAMPLE_RESPONSE = {
  subscription: 'Explorer',
  rollingWindow: { spentUnits: 36, totalUnits: 120, minutesUntilReset: 90 }
}

function normalizeExample(payload, now = Date.now()) {
  const { spentUnits, totalUnits, minutesUntilReset } = payload.rollingWindow
  if (!Number.isFinite(spentUnits) || spentUnits < 0 || !Number.isFinite(totalUnits) || totalUnits <= 0 ||
      !Number.isFinite(minutesUntilReset) || minutesUntilReset < 0 || minutesUntilReset > 240)
    throw new RangeError('Invalid fictional quota window')
  return {
    planType: payload.subscription,
    windows: [{
      id: 'rolling_window',
      label: '4h 窗口',
      usedPercent: Math.min(100, (spentUnits / totalUnits) * 100),
      resetAt: now + minutesUntilReset * 60_000,
      periodMs: 4 * 60 * 60_000
    }]
  }
}

if (require.main === module) console.log(JSON.stringify(normalizeExample(SAMPLE_RESPONSE), null, 2))
module.exports = { normalizeExample, SAMPLE_RESPONSE }
