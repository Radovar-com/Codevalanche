/** Measurement-only preload, never imported by the application. */
import http from 'node:http'
import { appendFileSync } from 'node:fs'
import { observeHttpReceipt } from './measurement.mjs'
const destination = process.env.ASTRA126_RECEIPTS
if (destination) {
  let serial = 0
  const original = http.Server.prototype.emit
  http.Server.prototype.emit = function (event, ...args) {
    if (event === 'request') {
      const requestId = `${process.pid}:${++serial}`
      const record = event => value => appendFileSync(destination, JSON.stringify({ requestId, event, ...value }) + '\n')
      observeHttpReceipt(args[0], args[1], { emitStart: record('start'), emit: record('finish') })
    }
    return Reflect.apply(original, this, [event, ...args])
  }
}
