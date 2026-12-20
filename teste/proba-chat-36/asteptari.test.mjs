import assert from 'node:assert/strict'
import { compileFunction } from 'node:vm'
import { ts, fisier } from './raportare.ts'
import { verdictPasi } from './verifica-pasi.mjs'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
const { chromium } = createRequire(import.meta.url)('@playwright/test')

test('Chat 36 păstrează doar expirarea pasului și limitele de măsurare', () => {
  const spec = readFileSync(new URL('./proba-chat-36.spec.ts', import.meta.url), 'utf8')
  assert.equal(/from ['"]\.\//u.test(spec), false, 'lansatoarele copiază numai spec-ul')
  assert.equal((spec.match(/\bawait pause\(/gu) ?? []).length, 0)
  assert.equal((spec.match(/\bsetTimeout\(/gu) ?? []).length, 2) // test.setTimeout și Promise.race
  for (const regula of ['st.n === 30', 'Math.abs(dupa.t - inainte.t) <= 0.5', 'Math.abs(dupa - tinta.top) <= 24', 'S51_CERE_REDARE = true']) {
    assert.ok(spec.includes(regula), regula)
  }
})

test('măsurarea surprinde și o abatere tranzitorie, până la ultima mostră', async () => {
  const { masoaraInterval } = await import('./raportare.ts')
  let n = 0
  const valori = await masoaraInterval(90, 15, async () => ++n === 2)
  assert.equal(valori[1].valoare, true)
  assert.ok(valori.at(-1).ms >= 90)
  assert.equal(valori.at(-1).valoare, false)
  await assert.rejects(masoaraInterval(50, 10, async () => { throw new Error('lectură') }), /lectură/u)
})

test('semnale DOM pe pagină sintetică, fără aplicație', async t => {
  const { redaVideo, scrieCiorna, deruleaza, conversatieActiva } = await import('./raportare.ts')
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ offline: true })
  await page.setContent('<textarea></textarea><a data-codevalanche-sidebar-row="c"></a><video></video><div style="height:3000px"></div>')
  await t.test('ciorna cere salvarea conversației potrivite, după editare', async () => {
    const input = page.locator('textarea')
    await page.evaluate(() => {
      const anunta = id => window.dispatchEvent(new CustomEvent('codevalanche-studio-composer-draft-persisted', { detail: { conversationId: id, workspaceId: 'w' } }))
      window.addEventListener('input', () => anunta('alta'))
      window.addEventListener('input', () => requestAnimationFrame(() => anunta('c')), { once: true })
    })
    await scrieCiorna(input, 'test', 'w', 'c', 1500)
    await assert.rejects(scrieCiorna(input, 'nou', 'w', 'c', 150), /ciornă/u)
  })
  await t.test('activarea se confirmă după navigare și derularea chiar deplasează pagina', async () => {
    await page.evaluate(() => requestAnimationFrame(() => document.querySelector('a').setAttribute('aria-current', 'page')))
    await conversatieActiva(page, 'c', 1200)
    await assert.rejects(conversatieActiva(page, 'alta', 100))
    await page.mouse.move(160, 240)
    await deruleaza(page, 600, 1500)
    assert.ok(await page.evaluate(() => scrollY > 0))
  })
  await t.test('flux media sintetic, cu ceasul nativ Chromium', async () => {
    const player = page.locator('video')
    await player.evaluate(v => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 32
      const ctx = canvas.getContext('2d')
      const flux = canvas.captureStream(20)
      const cadru = ms => {
        if (!flux.active) return
        ctx.fillStyle = 'rgb(' + Math.floor(ms % 256) + ', 0, 0)'
        ctx.fillRect(0, 0, 32, 32)
        requestAnimationFrame(cadru)
      }
      requestAnimationFrame(cadru)
      v.srcObject = flux
    })
    try {
      const start = await player.evaluate(v => v.currentTime)
      await redaVideo(player, 3.2, true)
      const pauza = await player.evaluate(v => ({ t: v.currentTime, paused: v.paused }))
      assert.ok(pauza.paused && pauza.t - start >= 3.2)
      await redaVideo(player, 2, false)
      const final = await player.evaluate(v => ({ t: v.currentTime, paused: v.paused }))
      assert.ok(!final.paused && final.t - pauza.t >= 2)
    } finally {
      await player.evaluate(v => {
        for (const track of v.srcObject.getTracks()) track.stop()
        v.replaceWith(document.createElement('video'))
      })
    }
  })
  for (const defect of ['detașat', 'pauză ignorată', 'sursă schimbată']) {
    await t.test('respinge playerul cu defect injectat — ' + defect, async () => {
      const player = page.locator('video')
      await player.evaluate((v, defect) => {
        Object.defineProperties(v, {
          currentTime: { value: 0, writable: true }, paused: { value: true, writable: true },
          currentSrc: { value: 'blob:film-a', writable: true },
        })
        v.pause = () => { if (defect !== 'pauză ignorată') v.paused = true }
        v.play = async () => {
          v.paused = false
          if (defect === 'detașat') v.replaceWith(document.createElement('video'))
          if (defect === 'sursă schimbată') v.currentSrc = 'blob:film-b'
          v.currentTime = 3.2
        }
      }, defect)
      try {
        await assert.rejects(redaVideo(player, 3.2, true, 1500), /player|pauză|sursă/u)
      } finally {
        await page.locator('video').evaluate(v => v.replaceWith(document.createElement('video')))
      }
    })
  }
  await t.test('video cere progres relativ, nu acceptă salt sau blocaj', async () => {
    const player = page.locator('video')
    await player.evaluate(v => {
      Object.defineProperties(v, {
        currentTime: { value: 7, writable: true }, paused: { value: true, writable: true },
        seeking: { value: false, writable: true },
      })
      v.pause = () => { v.paused = true }
      v.play = async () => {
        v.paused = false
        requestAnimationFrame(() => {
          v.currentTime += 1
          v.dispatchEvent(new Event('timeupdate'))
          requestAnimationFrame(() => {
            v.currentTime += 1
            v.dispatchEvent(new Event('timeupdate'))
          })
        })
      }
    })
    await redaVideo(player, 2, true, 1500)
    assert.deepEqual(await player.evaluate(v => [v.currentTime, v.paused]), [9, true])
    await redaVideo(player, 2, false, 1500)
    assert.deepEqual(await player.evaluate(v => [v.currentTime, v.paused]), [11, false])
    await player.evaluate(v => { v.play = async () => { v.dispatchEvent(new Event('seeking')) } })
    await assert.rejects(redaVideo(player, 2, false, 1500), /salt/u)
    await player.evaluate(v => {
      v.play = async () => {
        v.paused = false
        v.currentTime += 2
        v.dispatchEvent(new Event('timeupdate'))
        throw new Error('redare refuzată')
      }
    })
    await assert.rejects(redaVideo(player, 2, true, 1500), /redare refuzată/u)
    await player.evaluate(v => { v.play = () => new Promise(() => {}) })
    await assert.rejects(redaVideo(player, 2, true, 150), /expirat/u)
    assert.ok(await player.evaluate(v => v.paused))
  })
})

test('coada și Stop resetează fiecare fereastra de șase secunde', async () => {
  const { repausStabil } = await import('./raportare.ts')
  await Promise.all(['stop', 'coada'].map(async semnal => {
    let n = 0
    const page = { locator: () => ({ filter: () => ({ count: async () => Number(semnal === 'coada' && n === 3) }) }) }
    const a = { app: { page }, stopVizibil: async () => ++n === 3 && semnal === 'stop' }
    const mostre = []
    await repausStabil(a, 15_000, (stop, coada) => mostre.push({ stop, coada, t: performance.now() }))
    assert.ok(mostre[2][semnal])
    assert.ok(mostre.at(-1).t - mostre[3].t >= 6000)
    await assert.rejects(repausStabil({ ...a, stopVizibil: async () => true }, 400))
  }))
})

test('ora fiecărei observații include timpul necesar citirii', async () => {
  const { masoaraInterval } = await import('./raportare.ts')
  const inceput = performance.now()
  const mostre = await masoaraInterval(60, 10, async () => {
    await new Promise(resolve => setImmediate(resolve))
    return performance.now() - inceput
  })
  // Primul apel poate avea cost de inițializare. Comparăm și o citire suspendată.
  assert.ok(mostre.length >= 2)
  assert.ok(mostre.every(x => Number.isFinite(x.inceputMs) && x.ms >= x.inceputMs))
  assert.ok(mostre.some(x => x.ms > x.inceputMs))
})

test('jurnalul nu pierde un eveniment corupt și nu inventează date din câmpuri lipsă', async () => {
  const { evenimenteMotor } = await import('./raportare.ts')
  const real = { runId: 'run_a', kind: 'run.started', seq: 1, ts: '2026-12-12T12:00:00Z' }
  const baza = JSON.stringify(real) + '\n'
  assert.equal(evenimenteMotor(baza + '{"runId":').length, 1)
  for (const defect of ['invalid', '{}', ...['runId', 'kind', 'seq', 'ts'].map(k => JSON.stringify({ ...real, [k]: null }))]) {
    assert.throws(() => evenimenteMotor(baza + defect), /linia 2$/u)
  }
})

// Compilăm numai declarația sau blocul verificat, fără importurile ori scenariile spec-ului.
function izolat(alege, date) {
  const fragmente = []
  function vizita(n) {
    if (alege(n)) fragmente.push(n)
    ts.forEachChild(n, vizita)
  }
  vizita(fisier)
  assert.equal(fragmente.length, 1)
  const n = fragmente[0]
  const cod = ts.transpileModule(n.getText(fisier), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const corp = ts.isTryStatement(n) ? 'return (async () => { ' + cod + ' })()' : cod + '\nreturn ' + n.name.text
  return compileFunction(corp, Object.keys(date))(...Object.values(date))
}

test('Escape nu primește verde dintr-o citire încheiată după limita de 700 ms', () => {
  const verdict = izolat(n => ts.isFunctionDeclaration(n) && n.name?.text === 'repausLaTermen', {})
  const activ = { ms: 640, valoare: true }
  const gata = { ms: 700, valoare: false }
  assert.ok(verdict([activ, gata, { ms: 720, valoare: false }], 700))
  assert.equal(verdict([activ, { ms: 701, valoare: false }], 700), false)
  assert.equal(verdict([activ, gata, { ms: 701, valoare: true }], 700), false)
})

test('cadru nescris — păstrează eroarea și confirmă cadrul către CDP', async () => {
  const randuri = [], ack = []
  let cadru
  const cdp = {
    on: (_, fn) => { cadru = fn },
    send: async (nume, date) => { if (nume === 'Page.screencastFrameAck') ack.push(date.sessionId) },
  }
  const Filmare = izolat(n => ts.isClassDeclaration(n) && n.name?.text === 'Filmare', {
    out: 'simulare', path: { join: (...x) => x.join('/') }, mkdirSync: () => undefined,
    writeFileSync: () => { throw new Error('disc plin') }, err: e => e.message,
    rec: (pas, valori) => randuri.push({ pas, ...valori }),
  })
  const film = new Filmare('test')
  await film.porneste({ context: () => ({ newCDPSession: async () => cdp }) })
  cadru({ data: 'QQ==', sessionId: 7 })
  assert.equal((await film.codeaza()).ok, false)
  assert.deepEqual(ack, [7])
  assert.deepEqual(randuri, [{ pas: 'video-cadre', ok: false, informativ: true, eroare: 'disc plin', pierdute: 1 }])
})

test('restabilirea accesului refuzată este înregistrată fără apel extern', async () => {
  const randuri = []
  await izolat(n => ts.isTryStatement(n) && n.catchClause?.getText(fisier).includes('t06-restabilire-acces'), {
    execFileSync: (program, args) => {
      assert.equal(program, 'icacls')
      assert.deepEqual(args, ['simulare', '/remove:d', 'Utilizator QA'])
      throw new Error('refuz sintetic')
    },
    getEnvironment: () => ({ USERNAME: 'Utilizator QA' }), secret: 'simulare',
    err: e => e.message, pasi: { informativ: (pas, date) => randuri.push({ pas, ...date }) },
  })
  assert.deepEqual(randuri, [{ pas: 't06-restabilire-acces', ok: false, eroare: 'refuz sintetic' }])
})

test('jurnalul defect propagă eșecul după închiderea resurselor simulate', async () => {
  const ordine = []
  await assert.rejects(izolat(n => ts.isTryStatement(n) && n.tryBlock.statements.length === 1
    && n.tryBlock.statements[0].getText(fisier) === 'pasi.inchide()', {
    pasi: { inchide: () => { throw new Error('jurnal defect') } },
    film: { opreste: async () => ordine.push('film') },
    umbra: { app: { stop: async () => ordine.push('gazdă') } },
  }), /jurnal defect/u)
  assert.deepEqual(ordine, ['film', 'gazdă'])
})

test('verdictul pe jurnal sintetic respinge omiterea, dublarea, eșecul, expirarea și rezultatul nul', async () => {
  for (const caz of ['martor', 'omite', 'dublu', 'esec', 'expirat', 'nul']) {
    const linii = []
    const rec = (pas, valori) => linii.push({ rulare: 'sintetic', pas, ...valori })
    const jurnal = () => linii.map(l => JSON.stringify(l)).join('\n')
    const obligatorii = ['proba', 'dependent']
    const Pasi = izolat(n => ts.isClassDeclaration(n) && n.name?.text === 'Pasi', {
      INJECTIE: ['omite', 'esec'].includes(caz) ? caz + ':proba' : '',
      rec, err: e => e.message, GRUP: 'test', OBLIGATORII: { test: obligatorii },
      PASI_JSONL: 'memorie', existsSync: () => true, readFileSync: jurnal,
    })
    rec('pornire', { ok: true })
    const pasi = new Pasi(async () => undefined)
    const valid = async () => ({ ok: true })
    const corp = caz === 'expirat' ? () => new Promise(() => {}) : caz === 'nul' ? async () => ({ ok: null }) : valid
    await pasi.pas('proba', [], corp, 50)
    if (caz === 'dublu') await pasi.pas('proba', [], valid)
    await pasi.pas('dependent', ['proba'], valid)
    pasi.inchide()
    rec('video', { ok: true })
    // Nu adăugăm marcaj de injecție în jurnal. Verificatorul trebuie să vadă defectul însuși.
    const verdict = verdictPasi(jurnal(), obligatorii)
    assert.equal(verdict.ok, caz === 'martor', caz)
    if (caz === 'expirat') assert.match(linii[1].eroare, /timp expirat/u)
    if (caz === 'omite') assert.ok(!linii.some(l => l.pas === 'proba'))
    if (caz === 'esec') assert.match(linii[1].motiv, /EȘEC INJECTAT/u)
    if (!['martor', 'dublu'].includes(caz)) assert.equal(linii.find(l => l.pas === 'dependent').stare, 'neexecutat')
  }
})
