import assert from 'node:assert/strict'
import test from 'node:test'
import { citeste, piesePeSursa, slug, verifica } from './vitrina-piese.mjs'

// The Vitrina's approved inventory (testing strategy, 24 Nov 2026): a piece that vanishes, a new piece
// nobody approved and a screenshot left without its piece each read as their own problem.

test('the gallery today declares exactly the approved pieces', () => {
  assert.deepEqual(verifica(citeste()), [])
})

const english = '"studio.core.tasks": "Tasks",'
const source = '<Piece name="Buttons" file="b"/> <Piece name={t("studio.core.tasks")} file="p"/>'
const images = { luminos: ['buttons', 'tasks'], intunecat: ['buttons', 'tasks'] }
const list = { piese: ['Buttons', 'Tasks'], faraReferinta: [] }

test('a localized piece name is read through the English bundle', () => {
  assert.deepEqual(piesePeSursa(source, english), ['Buttons', 'Tasks'])
  assert.equal(slug('Start, Stop and the typing capsule'), 'start-stop-and-the-typing-capsule')
  assert.deepEqual(verifica({ source, english, list, images }), [])
})

test('a piece that vanishes from the gallery is named', () => {
  const problems = verifica({ source: '<Piece name="Buttons" file="b"/>', english, list, images })
  assert.ok(problems.includes('Piesă aprobată care lipsește din Vitrina: „Tasks”.'), problems.join('\n'))
})

test('a new piece is not approved by appearing', () => {
  const problems = verifica({ source: source + '<Piece name="Ring" file="r"/>', english, list, images })
  assert.ok(problems.includes(`Piesă nouă, neaprobată în teste/vizual/vitrina-piese.json: „Ring”.`), problems.join('\n'))
})

test('a listed piece needs its approved screenshot in both themes, unless it is a known gap', () => {
  const missing = { luminos: ['buttons', 'tasks'], intunecat: ['buttons'] }
  assert.deepEqual(verifica({ source, english, list, images: missing }), ['„Tasks” nu are captura aprobată în tema intunecat.'])
  const gap = { ...list, faraReferinta: ['tasks'] }
  assert.ok(verifica({ source, english, list: gap, images: missing }).some(p => p.includes('scoate-l din faraReferinta')))
})

test('a screenshot whose piece is gone is named', () => {
  const problems = verifica({ source, english, list, images: { luminos: [...images.luminos, 'old'], intunecat: images.intunecat } })
  assert.deepEqual(problems, ['Captura aprobată luminos/old.png nu mai are piesă.'])
})
