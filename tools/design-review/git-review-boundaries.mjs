// Review UI remains real; only native launch and profile preference reads are
// isolated. API request/response datasets are intercepted inside the fixture.
export const boundaries={
  'lib/ui/codevalancheAppearanceRuntime':'exports.useCodevalancheAppearance=()=>({state:{timestampFormat:"24-hour"}});',
  'lib/desktop/codevalancheDesktopHostContract':`exports.resolveCodevalancheDesktopExternalHost=()=>null;exports.openCodevalancheDesktopExternalWithBrowserFallback=async input=>{window.dispatchEvent(new CustomEvent('review-git-native',{detail:input}));return {opened:false};};`,
};
