// After a finished Safe Reset, before the page reads anything: the Studio's own
// storage held drafts, sent messages and the open projects. Once per reset.
((id, left) => {
  const DONE = "codevalanche-studio:safe-reset";
  // What the reset could not delete: the Studio says so until it is dismissed.
  const LEFT = "codevalanche-studio:safe-reset-left";
  // They exist only here, and the reset's plan says that they stay.
  const scopedRecipe = (key) => {
    const prefix = "codevalanche-recipes:";
    if (!key.startsWith(prefix)) return false;
    try {
      const parts = JSON.parse(key.slice(prefix.length));
      return Array.isArray(parts) && parts.length === 4 &&
        parts.slice(0, 2).every(value => typeof value === "string" && value.trim()) &&
        parts.slice(2).every(value => value === null || typeof value === "string") &&
        key === prefix + JSON.stringify(parts);
    } catch { return false; }
  };
  const kept = (key) =>
    /^(codevalanche|creator)(-recipes$|\.dictation\.)/.test(key) || scopedRecipe(key);
  try {
    if (localStorage.getItem(DONE) === id) return;
    for (const key of Object.keys(localStorage)) if (!kept(key)) localStorage.removeItem(key);
    // Said before what may be refused: a later start must not clear what was written since.
    localStorage.setItem(DONE, id);
    if (left.length) localStorage.setItem(LEFT, JSON.stringify(left));
    sessionStorage.clear();
    for (const name of ["codevalanche-visual-proof", "codevalanche-steer-client-outbox-v1"])
      indexedDB.deleteDatabase(name);
  } catch { /* A page without storage: the next load tries again. */ }
})("__RESET__", __KEPT__);
