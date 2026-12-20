// Self-signed bridge certificate for the probe, minted with Node only (no
// openssl, no satellite binary). Stands in for what the desktop shell mints:
// cert + key PEM files and the SPKI SHA-256 pin (standard base64) the QR carries.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const len = (n) => (n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]))
const der = (tag, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), len(body.length), body]) }
const oid = (bytes) => der(0x06, Buffer.from(bytes))
const utf8 = (text) => der(0x0c, Buffer.from(text, 'utf8'))
const utc = (date) => der(0x17, Buffer.from(date.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'))
const ECDSA_SHA256 = der(0x30, oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]))
const pem = (label, bytes) => `-----BEGIN ${label}-----\n${bytes.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '')}\n-----END ${label}-----\n`

/** Mint a P-256 self-signed certificate. Returns the PEM texts and the pin. */
export function mintSelfSignedCertificate({ commonName = 'codevalanche-e2e-probe', days = 2 } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' })
  const serial = randomBytes(16); serial[0] &= 0x7f; serial[0] |= 0x01
  const name = der(0x30, der(0x31, der(0x30, oid([0x55, 0x04, 0x03]), utf8(commonName))))
  const now = Date.now()
  const san = der(0x30, der(0x82, Buffer.from('localhost')), der(0x87, Buffer.from([127, 0, 0, 1])))
  const extensions = der(0xa3, der(0x30, der(0x30, oid([0x55, 0x1d, 0x11]), der(0x04, san))))
  const tbs = der(0x30,
    der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, serial), ECDSA_SHA256, name,
    der(0x30, utc(new Date(now - 3600e3)), utc(new Date(now + days * 86400e3))), name, spkiDer, extensions)
  const signature = sign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' })
  const certDer = der(0x30, tbs, ECDSA_SHA256, der(0x03, Buffer.concat([Buffer.from([0]), signature])))
  return {
    certPem: pem('CERTIFICATE', certDer),
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    spkiSha256: createHash('sha256').update(spkiDer).digest('base64'),
  }
}

/** Write the material beside a profile and return the `tls` params the host start frame takes. */
export function writeTlsMaterial(directory, options) {
  const minted = mintSelfSignedCertificate(options)
  mkdirSync(directory, { recursive: true })
  const certPemPath = join(directory, 'bridge-cert.pem'), keyPemPath = join(directory, 'bridge-key.pem')
  writeFileSync(certPemPath, minted.certPem); writeFileSync(keyPemPath, minted.keyPem, { mode: 0o600 })
  return { certPemPath, keyPemPath, spkiSha256: minted.spkiSha256 }
}
