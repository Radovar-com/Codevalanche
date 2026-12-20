import { expect } from '@playwright/test'

export async function verifyAnswer(page: any, index: number, timeout = 15000) {
  const answer = page.locator('.cv-response-body').filter({hasText:new RegExp(`ASTRA58-ANSWER-${index}(?!\\d)`) }).last()
  await expect(answer).toBeVisible({timeout})
  await expect(answer.locator('.cv-agent-code').first()).toBeVisible({timeout})
  const image = answer.locator('img[alt="fixture image"]')
  await expect(image).toHaveCount(1,{timeout})
  await expect(async () => {
    await image.scrollIntoViewIfNeeded()
    await expect.poll(()=>image.evaluate((img:HTMLImageElement)=>img.complete && img.naturalWidth>1),{timeout}).toBe(true)
  }).toPass({timeout})
}
