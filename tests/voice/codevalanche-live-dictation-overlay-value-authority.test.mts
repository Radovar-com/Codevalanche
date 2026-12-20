import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from '@playwright/test'
import { buildCodevalancheChromiumBundle } from '../_helpers/codevalancheChromiumComponentBundle.mts'

test('G-26 qualification: real controlled composer textarea and overlay in isolated Chromium', async t => {
  const browser = await chromium.launch({ headless: true, args: ['--disable-gpu'] })
  try {
    const source = await buildCodevalancheChromiumBundle({ entry: `
      import React from 'react'; import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioComposerTextarea} from '@/app/studio/_components/CodevalancheStudioComposerTextarea.tsx';
      import {attachCodevalancheLiveDictationOverlay} from '@/app/studio/_components/codevalancheComposerLiveDictationOverlay.ts';
      let setValue, ref, overlay, previous;
      function App(){const [value,set]=React.useState('typed provisional');setValue=set;ref=React.useRef(null);
        const handlers=React.useRef(null);handlers.current={onChangeAgentPrompt:set,syncAgentPromptFromTextarea:el=>set(el.value),
          setSlashCommandTriggerFromTextarea(){},handlePasteAttachment(){},handleComposerKeyDown(){}};
        return <div style={{position:'relative',width:400}}><CodevalancheStudioComposerTextarea inputRef={ref} value={value}
          disabled={false} readOnlyReason={null} label="Synthetic composer" placeholder="Prompt" slashCommandMenuOpen={false}
          activeSlashCommandDescendant={undefined} handlersRef={handlers}/></div>;
      }
      createRoot(document.getElementById('root')).render(<App/>);
      globalThis.__g26={begin(){overlay=attachCodevalancheLiveDictationOverlay(ref.current,{listening:'Listening'});
        overlay.update({value:ref.current.value,provisionalStart:Math.max(0,ref.current.value.length-11),provisionalEnd:ref.current.value.length});},
        external(value){setValue(value)},dispose(){overlay.dispose();overlay.dispose()},
        replace(){previous=overlay;this.begin();previous.dispose()},
        hostStyle(){ref.current.style.color='rgb(12, 34, 56)';ref.current.setAttribute('placeholder','New host placeholder')},
        scroll(){ref.current.scrollTop=30;ref.current.dispatchEvent(new Event('scroll'))},
        read(){const el=ref.current;return {value:el.value,color:el.style.color,placeholder:el.getAttribute('placeholder'),caret:el.selectionStart,
          mirrors:document.querySelectorAll('[data-testid="composer-live-dictation-overlay"]').length,
          mirrorScroll:document.querySelector('[data-testid="composer-live-dictation-overlay"]')?.scrollTop}}};
    ` })
    async function fixture() {
      const page = await browser.newPage(); await page.setContent('<style>textarea{width:400px;height:64px;overflow:auto;color:rgb(20,20,20)}</style><div id="root"></div>')
      await page.addScriptTag({ content: source }); await page.waitForSelector('textarea')
      const call = (name: string, ...args: unknown[]) => page.evaluate(([name, args]) => (globalThis as any).__g26[name](...args), [name, args])
      const flush = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
      return { page, call, flush, read: () => call('read') as Promise<any> }
    }
    await t.test('trusted ordinary typing invalidates stale transparent mirror immediately', async () => {
      const f = await fixture()
      try {
        await f.call('begin'); assert.equal((await f.read()).color, 'transparent'); assert.equal((await f.read()).mirrors, 1)
        await f.page.focus('textarea'); await f.page.keyboard.press('End'); await f.page.keyboard.type(' edited'); await f.flush()
        const state = await f.read(); assert.equal(state.value, 'typed provisional edited')
        assert.notEqual(state.color, 'transparent'); assert.equal(state.mirrors, 0); assert.equal(state.caret, state.value.length)
      } finally { await f.page.close() }
    })
    await t.test('external React value updates invalidate without waiting for a transcript or input event', async () => {
      const f = await fixture()
      try { await f.call('begin'); await f.call('external', 'replacement'); await f.flush()
        assert.equal((await f.read()).mirrors, 0); assert.notEqual((await f.read()).color, 'transparent')
      } finally { await f.page.close() }
    })
    await t.test('dispose preserves a newer host style and placeholder', async () => {
      const f = await fixture()
      try { await f.call('begin'); await f.call('hostStyle'); await f.call('dispose')
        assert.equal((await f.read()).color, 'rgb(12, 34, 56)'); assert.equal((await f.read()).placeholder, 'New host placeholder')
      } finally { await f.page.close() }
    })
    await t.test('replacement, scrolling and repeated dispose preserve the current overlay owner', async () => {
      const f = await fixture()
      try {
        await f.call('external', Array.from({ length: 30 }, () => 'line').join('\n')); await f.flush()
        await f.call('begin'); await f.call('replace'); assert.equal((await f.read()).mirrors, 1); assert.equal((await f.read()).color, 'transparent')
        await f.call('scroll'); assert.equal((await f.read()).mirrorScroll, 30)
        await f.call('dispose'); assert.equal((await f.read()).mirrors, 0); assert.notEqual((await f.read()).color, 'transparent')
      } finally { await f.page.close() }
    })
  } finally { await browser.close() }
})
