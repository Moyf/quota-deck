;(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.QuotaLayout = factory()
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const MIN_WIDTH = 260
  const MIN_HEIGHT = 180
  const DEFAULT_WIDTH = 400
  const DEFAULT_HEIGHT = 360

  function resizeBounds(start, edge, dx, dy, workArea) {
    let left = start.x
    let top = start.y
    let right = start.x + start.width
    let bottom = start.y + start.height
    if (edge.includes('w')) left = Math.min(right - MIN_WIDTH, Math.max(workArea.x, left + dx))
    if (edge.includes('n')) top = Math.min(bottom - MIN_HEIGHT, Math.max(workArea.y, top + dy))
    if (edge.includes('e')) {
      right = Math.max(left + MIN_WIDTH, Math.min(workArea.x + workArea.width, right + dx))
    }
    if (edge.includes('s')) {
      bottom = Math.max(top + MIN_HEIGHT, Math.min(workArea.y + workArea.height, bottom + dy))
    }
    return { x: left, y: top, width: right - left, height: bottom - top }
  }

  function restoreBounds(value, workAreas) {
    const fallback = workAreas[0]
    const width = Math.min(
      fallback.width,
      Math.max(MIN_WIDTH, Math.round(Number.isFinite(value?.width) ? value.width : DEFAULT_WIDTH))
    )
    const height = Math.min(
      fallback.height,
      Math.max(MIN_HEIGHT, Math.round(Number.isFinite(value?.height) ? value.height : DEFAULT_HEIGHT))
    )
    // 默认落在主工作区右下角，避开常见的顶部常驻栏。
    const x = Number.isFinite(value?.x)
      ? Math.round(value.x)
      : fallback.x + fallback.width - width - 24
    const y = Number.isFinite(value?.y)
      ? Math.round(value.y)
      : fallback.y + fallback.height - height - 24
    const area = workAreas.find(
      (item) =>
        x >= item.x &&
        y >= item.y &&
        x + width <= item.x + item.width &&
        y + height <= item.y + item.height
    )
    return area
      ? { x, y, width, height }
      : {
          x: Math.max(fallback.x, Math.min(x, fallback.x + fallback.width - width)),
          y: Math.max(fallback.y, Math.min(y, fallback.y + fallback.height - height)),
          width,
          height
        }
  }

  function moveBounds(start, dx, dy, areas) {
    const proposed = { x: start.x + dx, y: start.y + dy, width: start.width, height: start.height }
    const centerX = proposed.x + start.width / 2
    const centerY = proposed.y + start.height / 2
    const closest = [...areas].sort((a, b) => {
      const distance = (area) =>
        Math.hypot(
          centerX - Math.max(area.x, Math.min(centerX, area.x + area.width)),
          centerY - Math.max(area.y, Math.min(centerY, area.y + area.height))
        )
      return distance(a) - distance(b)
    })[0]
    // 拖出屏幕时仍保留一条可抓回的边缘。
    proposed.x = Math.max(
      closest.x - start.width + 32,
      Math.min(proposed.x, closest.x + closest.width - 32)
    )
    proposed.y = Math.max(closest.y, Math.min(proposed.y, closest.y + closest.height - 32))
    return proposed
  }

  return { MIN_WIDTH, MIN_HEIGHT, DEFAULT_WIDTH, DEFAULT_HEIGHT, moveBounds, resizeBounds, restoreBounds }
})
