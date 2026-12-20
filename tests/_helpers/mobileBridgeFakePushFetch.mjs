import { appendFile } from 'node:fs/promises'

// Fake transport only. No request can leave this process.
globalThis.fetch = async (url, options) => {
  if (String(url) !== 'https://exp.host/--/api/v2/push/send') {
    throw new Error('unexpected transport destination')
  }
  const messages = JSON.parse(options.body)
  await appendFile(process.env.HUNT_Z07_PUSH_LOG, `${JSON.stringify(messages)}\n`)
  return { ok: true, json: async () => ({ data: messages.map(() => ({ status: 'ok', id: 'fixture' })) }) }
}
