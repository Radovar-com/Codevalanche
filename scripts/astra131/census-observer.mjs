/** Measurement-only Node preload, never imported by the application. It adds
 * to each astra126 receipt whether the request came through the proxy, carried
 * a session cookie, and which census probe serial it was. The evidence host
 * discards Node's stdio, so the already redacted log lines are copied too. */
import http from 'node:http'
import { appendFileSync } from 'node:fs'
import { observeHttpReceipt } from '../astra126/measurement.mjs'
import { censusRequestFacts } from './native-census-contract.mjs'
const nodeLog = process.env.ASTRA131_CENSUS_NODE_LOG
if (nodeLog) {
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write
    stream.write = function (chunk, ...rest) {
      try { appendFileSync(nodeLog, typeof chunk === 'string' ? chunk : Buffer.from(chunk)) } catch {}
      return Reflect.apply(write, this, [chunk, ...rest])
    }
  }
}
const destination = process.env.ASTRA131_CENSUS_RECEIPTS
if (destination) {
  let serial = 0
  const original = http.Server.prototype.emit
  http.Server.prototype.emit = function (event, ...args) {
    if (event === 'request') {
      const requestId = `${process.pid}:${++serial}`, facts = censusRequestFacts(args[0].headers)
      const record = event => value => appendFileSync(destination, JSON.stringify({ requestId, event, ...value, ...facts }) + '\n')
      observeHttpReceipt(args[0], args[1], { emitStart: record('start'), emit: record('finish') })
    }
    return Reflect.apply(original, this, [event, ...args])
  }
}
