// The light along the screen's edges while an agent controls the computer
// (`window/computer_use_presence.rs`): two empty elements and one animation, in
// one window per monitor. As a Next page each of those windows loaded 3.1 MB of
// Studio JavaScript to draw them, and stayed opaque until it had run. This page
// is written at build time from the same rules and tokens the Studio uses, so
// `ComputerUseScreenGlow` and the app's stylesheets stay the only source.
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import postcss from 'postcss'

export const COMPUTER_USE_GLOW_FILE = 'studio/computer-use-glow.html'
const STYLES = ['app/styles/ui-library.css', 'app/design-tokens.css', 'app/styles/ui-tokens.css', 'app/motion.css']

// The person's own text scale and reduced motion, as `lib/theme-script-source.ts` reads them.
const PREFERENCES = `(function(){function apply(){try{var s=JSON.parse(localStorage.getItem('codevalanche-appearance-v1'))||{},p=s.textScalePercent;`
  + `document.documentElement.setAttribute('data-reduce-motion',String(s.reduceMotion===true));`
  + `document.documentElement.style.zoom=typeof p==='number'&&isFinite(p)?Math.max(90,Math.min(200,Math.round(p)))/100:1}catch(e){}}`
  + `apply();addEventListener('storage',apply)})()`

/** Only the rules of `.cv-cu-presence-glow*`, and only the tokens they name. */
export function computerUseGlowStyles([library, ...tokenSheets]) {
  const kept = postcss.root()
  const animations = new Set()
  for (const node of postcss.parse(library).nodes) {
    if (node.type !== 'rule' || !node.selector.includes('.cv-cu-presence-glow')) continue
    kept.append(node.clone())
    node.walkDecls('animation', ({ value }) => { animations.add(value.split(/\s/u)[0]) })
  }
  postcss.parse(library).walkRules(/\.cv-cu-presence-glow/u, rule => {
    // The page carries the reduced-motion rule itself; any other condition would be dropped here.
    if (rule.parent.type !== 'root' && !/prefers-reduced-motion/u.test(rule.parent.params)) {
      throw new Error(`The Computer Use light has a rule its page would lose: @${rule.parent.name} ${rule.parent.params}`)
    }
  })
  postcss.parse(library).walkAtRules('keyframes', rule => { if (animations.has(rule.params)) kept.append(rule.clone()) })
  if (!kept.nodes.some(node => node.type === 'atrule')) throw new Error('The Computer Use light lost its styles.')

  const definitions = new Map()
  for (const sheet of [library, ...tokenSheets]) {
    postcss.parse(sheet).walkDecls(/^--/u, ({ prop, value }) => { definitions.set(prop, (definitions.get(prop) ?? new Set()).add(value)) })
  }
  const local = new Set()
  kept.walkDecls(/^--/u, ({ prop }) => { local.add(prop) })
  const tokens = new Map()
  const collect = css => {
    for (const [, name] of css.matchAll(/var\(\s*(--[\w-]+)/gu)) {
      if (local.has(name) || tokens.has(name)) continue
      if (!definitions.has(name)) throw new Error(`The Computer Use light names an unknown token: ${name}`)
      const [value, ...others] = definitions.get(name)
      if (others.length) throw new Error(`The Computer Use light names a token with several values: ${name}`)
      tokens.set(name, value)
      collect(value)
    }
  }
  collect(kept.toString())
  kept.walkComments(comment => { comment.remove() })
  return `:root{${[...tokens].map(([name, value]) => `${name}:${value}`).join(';')}}\n${kept}`
}

export async function computerUseGlowDocument(repositoryRoot) {
  const styles = computerUseGlowStyles(await Promise.all(STYLES.map(file => readFile(path.join(repositoryRoot, file), 'utf8'))))
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Codevalanche</title><style>
html,body{margin:0;height:100%;overflow:hidden;background:transparent}
${styles}
:root[data-reduce-motion="true"] *{animation:none!important}
@media (prefers-reduced-motion:reduce){*{animation:none!important}}
</style><script>${PREFERENCES}</script></head>
<body><div aria-hidden="true" data-testid="computer-use-screen-glow" class="cv-cu-presence-glow"><div class="cv-cu-presence-glow-edge"></div></div></body></html>
`
}
