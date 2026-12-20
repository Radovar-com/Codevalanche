// The palette and all its models/primitives remain real. Only profile storage
// and desktop keymap synchronization are isolated from the person's session.
export const boundaries = {
  'lib/ui/codevalancheKeymapRuntime': 'const {EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP}=require("@/lib/ui/keyboard-keymap.ts");exports.useCodevalancheKeymap=()=>EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP;',
  'lib/ui/codevalancheAppearanceRuntime': `
    const React=require('react');
    const {normalizeCodevalancheThemeState}=require('@/lib/ui/theme-state.ts');
    exports.useCodevalancheAppearance=()=>{
      const [state,setState]=React.useState(()=>normalizeCodevalancheThemeState(null));
      const current=React.useRef(state);current.current=state;
      const [,refresh]=React.useReducer(n=>n+1,0);
      React.useEffect(()=>{const receive=event=>{if(event.source===window.parent&&event.origin===location.origin&&event.data?.type==='review-settings')refresh();};window.addEventListener('message',receive);return()=>window.removeEventListener('message',receive);},[]);
      return {state,variant:document.documentElement.classList.contains('dark')?'dark':'light',updateState:mutator=>{
        const next=normalizeCodevalancheThemeState(mutator(current.current));current.current=next;setState(next);
        window.dispatchEvent(new CustomEvent('review-navigation-appearance',{detail:{preference:next.preference,codeThemeIds:next.codeThemeIds}}));
        return next;
      }};
    };`,
};
