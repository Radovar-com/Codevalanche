// Runs before anything of the page does, so what it holds the page cannot read
// or replace: the road to the shell, the keys, the way a press is told apart
// from one a script made. Only the tab's own document is marked.
(() => {
  if (window.top !== window) return;
  const road = window.chrome && window.chrome.webview;
  if (!road) return;
  const tell = road.postMessage.bind(road, "__PERSON_PRESS_FRAME__");
  const tellChord = road.postMessage.bind(road, "__PERSON_CHORD_FRAME__");
  const reader = (name) => Object.getOwnPropertyDescriptor(KeyboardEvent.prototype, name).get;
  const [readKey, readCode, readCtrl, readMeta, readShift, readAlt, readRepeat] =
    [reader("key"), reader("code"), reader("ctrlKey"), reader("metaKey"), reader("shiftKey"), reader("altKey"), reader("repeat")];
  const call = Reflect.apply;
  const none = [];
  const press = (event) => { if (event.isTrusted) tell(); };
  window.addEventListener("pointerup", press, true);
  window.addEventListener("pointercancel", press, true);
  window.addEventListener("keydown", (event) => {
    if (!event.isTrusted) return;
    const key = call(readKey, event, none);
    if (key === "ArrowUp" || key === "ArrowDown") tell();
    // Ctrl+Shift+X, read as the overlay's isAnnotateChord reads it.
    const is = (read) => call(read, event, none);
    if ((is(readCtrl) || is(readMeta)) && is(readShift) && !is(readAlt) && !is(readRepeat)
      && (is(readCode) === "KeyX" || key === "X" || key === "x")) tellChord();
  }, true);
})();
