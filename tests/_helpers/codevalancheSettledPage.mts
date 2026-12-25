import type { Page } from "@playwright/test"

/** The page has painted what it was told: its pending renders ran and no finite animation is under way. */
export const settled = (page: Page) => page.evaluate(async () => {
  const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
  await frame()
  await frame()
  await Promise.all(document.getAnimations()
    .filter(animation => Number.isFinite(Number(animation.effect?.getComputedTiming().endTime ?? Infinity)))
    .map(animation => animation.finished.catch(() => undefined)))
  await frame()
})
