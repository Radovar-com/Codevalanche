import { test, expect } from '../fixtures/installed'
import { patchBlock, readSettings, writeChange } from './areas/z-setari'

test('T657 @P2 @f:setari.profil @f:setari.document — Profil: nume tăiat la 120, avatar SVG refuzat, inițiale curățate', async ({ app }) => {
  await writeChange(app, patchBlock('profile', {
    fullName: '  ' + 'Ă'.repeat(200) + '  ',
    avatarImageDataUrl: 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+',
    avatarInitials: 'ăb c!d',
  }))
  const check = async () => {
    const profile = (await readSettings(app)).settings.profile
    expect([...profile.fullName].length).toBe(120)
    expect(profile.avatarImageDataUrl).toBe('')
    expect(profile.avatarInitials).toBe('ĂBC')
  }
  await check()
  await app.restart()
  await check()
})
