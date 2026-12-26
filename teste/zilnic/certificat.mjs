// Codex și serviciul de conturi vorbesc numai HTTPS, așa că serverele false au nevoie de un certificat.
// Se face pe loc, la fiecare probă, trăiește câteva zile și nu e adăugat în încrederea calculatorului:
// îl vede doar aplicația pornită de probă, prin SSL_CERT_FILE.
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'

const der = (eticheta, ...parti) => {
  const corp = Buffer.concat(parti)
  if (corp.length < 128) return Buffer.concat([Buffer.from([eticheta, corp.length]), corp])
  const lungime = Buffer.from(corp.length.toString(16).padStart(corp.length > 255 ? 4 : 2, '0'), 'hex')
  return Buffer.concat([Buffer.from([eticheta, 0x80 | lungime.length]), lungime, corp])
}
const sir = (...parti) => der(0x30, ...parti)
const oid = hex => der(0x06, Buffer.from(hex, 'hex'))
const bit = (corp, liberi = 0) => der(0x03, Buffer.from([liberi]), corp)
const ADEVARAT = der(0x01, Buffer.from([0xff]))
const ECDSA_SHA256 = sir(oid('2a8648ce3d040302'))
const nume = text => sir(der(0x31, sir(oid('550403'), der(0x0c, Buffer.from(text)))))
const timp = data => der(0x17, Buffer.from(`${data.toISOString().replace(/[-:T]/gu, '').slice(2, 14)}Z`))
const extensie = (id, valoare, critica = false) => sir(oid(id), ...(critica ? [ADEVARAT] : []), der(0x04, valoare))

function certificat({ subiect, emitent, cheiePublica, cheieEmitent, extensii }) {
  const ziua = 86_400_000
  const continut = sir(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.concat([Buffer.from([1]), randomBytes(12)])),
    ECDSA_SHA256, nume(emitent), sir(timp(new Date(Date.now() - ziua)), timp(new Date(Date.now() + 5 * ziua))), nume(subiect),
    cheiePublica.export({ type: 'spki', format: 'der' }),
    der(0xa3, sir(...extensii)),
  )
  const semnat = sir(continut, ECDSA_SHA256, bit(sign('sha256', continut, cheieEmitent)))
  return `-----BEGIN CERTIFICATE-----\n${semnat.toString('base64').replace(/(.{64})/gu, '$1\n').trim()}\n-----END CERTIFICATE-----\n`
}

/** `ca` se dă aplicației ca SSL_CERT_FILE; `cert` și `key` țin serverul. */
export function certificatDeProba(...gazde) {
  const radacina = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const server = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  // Nume propriu la fiecare: două rădăcini cu același nume, în același fișier, se încurcă între ele.
  const emitent = `Codevalanche proba ${randomBytes(4).toString('hex')}`
  return {
    ca: certificat({
      subiect: emitent, emitent, cheiePublica: radacina.publicKey, cheieEmitent: radacina.privateKey,
      extensii: [extensie('551d13', sir(ADEVARAT), true), extensie('551d0f', bit(Buffer.from([0x06]), 1), true)],
    }),
    cert: certificat({
      subiect: '127.0.0.1', emitent, cheiePublica: server.publicKey, cheieEmitent: radacina.privateKey,
      extensii: [
        extensie('551d11', sir(der(0x87, Buffer.from([127, 0, 0, 1])), ...['localhost', ...gazde].map(gazda => der(0x82, Buffer.from(gazda))))),
        extensie('551d25', sir(oid('2b06010505070301'))),
      ],
    }),
    key: server.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }
}
