"use strict";

(() => {
  const STORAGE_KEY = "codevalanche-design-review-settings-v1";
  const LOTS = new Map([["composer", "Composer"], ["panels", "Sidebar și panouri"], ["settings", "Setări generale și Browser"], ["response", "Lot 04 · Răspunsul agentului"], ["menus", "Lot 05 · Meniuri și popup-uri"], ["controls", "Lot 06 · Căutare și segmente"], ["dialogs", "Lot 07 · Dialoguri și confirmări"], ["feedback", "Lot 08 · Acțiuni și încărcare"], ["notices", "Lot 09 · Indicii și notificări"], ["activity", "Lot 10 · Activitatea agentului"], ["plan", "Lot 11 · Planul agentului"], ["attachments", "Lot 12 · Atașamente și referințe"], ["recovery", "Lot 13 · Pornire și revenire"], ["files", "Lot 14 · Arbore și rânduri de fișiere"], ["preview", "Lot 15 · Previzualizare atașamente"], ["navigation", "Lot 16 · Command Palette și navigație"], ["ai-settings", "Lot 17 · Settings AI"], ["secondary-settings", "Lot 18 · Pluginuri și arhivare"], ["git-review", "Lot 19 · Git și diff review"], ["workspace-tools", "Lot 20 · Editor, terminal și controale desktop"], ["auxiliary", "Lot 21 · Onboarding și automatizări"]]);
  const DEFAULT_SCENARIOS = { composer: [
    ["empty", "Composer gol"], ["draft", "Mesaj în lucru"],
    ["multiline", "Mesaj pe mai multe rânduri"], ["attachments", "Atașamente"],
    ["running", "Agent în lucru"], ["error", "Eroare"], ["disabled", "Control dezactivat"],
  ], panels: [
    ["open", "Panouri deschise"], ["sidebar_closed", "Sidebar închis"],
    ["side_closed", "Panou lateral închis"], ["bottom_open", "Panou inferior deschis"],
    ["expanded", "Panou extins"], ["loading", "Încărcare"],
  ], settings: [
    ["general", "Setări generale"], ["browser", "Browser"],
    ["loading", "Încărcare"], ["error", "Eroare"], ["disabled", "Control dezactivat"],
  ], response: [
    ["prose", "Text"], ["code", "Cod"], ["table", "Tabel"],
    ["streaming", "Răspuns în curs"], ["long", "Răspuns lung"], ["empty", "Răspuns gol"],
  ], menus: [
    ["dropdown", "Meniu de acțiuni"], ["submenu", "Submeniu"], ["select", "Select"],
    ["context", "Meniu contextual"], ["tooltip", "Tooltip"], ["disabled", "Dezactivat"], ["rtl", "RTL"],
  ], controls: [
    ["overview", "Controale comune"], ["search", "Căutare completată"], ["segments", "Segmente"],
    ["error", "Eroare"], ["disabled", "Dezactivat"], ["readonly", "Doar citire"], ["rtl", "RTL"],
  ], dialogs: [
    ["rename", "Redenumire"], ["archive", "Arhivare"], ["delete", "Ștergere"],
    ["pending", "În curs"], ["error", "Eroare"], ["light_dismiss", "Închidere la exterior"],
    ["long", "Conținut lung"], ["custom_surface", "Suprafață particularizată"], ["rtl", "RTL"],
  ], feedback: [
    ["overview", "Controale comune"], ["buttons", "Butoane"], ["switches", "Switch-uri"],
    ["loading", "Încărcare"], ["pending", "Confirmare în curs"], ["disabled", "Dezactivat"], ["error", "Eroare"], ["rtl", "RTL"],
  ], notices: [
    ["icons", "Indiciile iconițelor"], ["tooltip_long", "Indiciu lung"], ["success", "Succes"], ["error", "Eroare"],
    ["action", "Notificare cu acțiune"], ["long_notice", "Notificare lungă"], ["announcement", "Anunț accesibil"], ["rtl", "RTL"],
  ], activity: [
    ["settled", "Activitate încheiată"], ["expanded", "Grup expandabil"], ["warning", "Avertisment"], ["blocked", "Blocaj"],
    ["updates", "Actualizare primită"], ["empty", "Fără activitate"], ["many", "Istoric mai lung"], ["rtl", "RTL"],
  ], plan: [
    ["running", "În rulare"], ["completed", "Încheiat"], ["warning", "Încheiat cu avertismente"], ["failed", "Eșec"], ["stopped", "Oprit"],
    ["updates", "Valori primite"], ["long", "Plan lung"], ["hidden", "Fără plan declarat"], ["rtl", "RTL"], ["dual", "Două planuri"],
  ], attachments: [
    ["ready", "Pregătite"], ["uploading", "Încărcare"], ["error", "Eroare"], ["long", "Nume lungi"], ["disabled", "Agent în curs"],
    ["references", "Referințe"], ["stale", "Referință modificată"], ["rtl", "RTL"], ["empty", "Fără atașamente"],
  ], recovery: [
    ["start", "Pornire"], ["no-agent", "Fără agent"], ["missing-project", "Proiect absent"], ["missing-conversation", "Conversație absentă"],
    ["error", "Eroare"], ["opening", "Deschidere în curs"], ["starting", "Sarcină în curs"], ["model", "Conectare model"], ["rtl", "RTL"], ["long", "Conținut lung"],
  ], files: [
    ["overview", "Arbore"], ["collapsed", "Restrângere"], ["search", "Filtrare"], ["long", "Căi lungi"], ["empty", "Fără fișiere"],
    ["updates", "Cale primită"], ["rtl", "RTL"], ["dual", "Două instanțe"], ["hidden", "Ascundere fără remontare"],
  ], preview: [
    ["image", "Imagine"], ["minimum", "Zoom minim"], ["maximum", "Zoom maxim"], ["text", "Document text"], ["pdf", "PDF indisponibil"],
    ["document", "Document în iframe"], ["long", "Text lung"], ["rtl", "RTL"], ["reopen", "Închidere și redeschidere"],
  ], navigation: [["overview","Comenzi"],["search","Căutare"],["empty","Fără rezultate"],["long","Selecție la capăt"],["appearance","Aspect"],["rtl","RTL"],["reopen","Redeschidere"]],
  "ai-settings": [["overview","Privire generală"],["providers","Providere"],["local","Local AI"],["loading","Încărcare"],["error","Eroare"],["disabled","Dezactivat"],["progress","Progres primit"],["indeterminate","Progres nedeterminat"],["long","Conținut lung"],["rtl","RTL"],["dual","Două logo-uri"]],
  "secondary-settings": [["plugins","Pluginuri"],["mcps","MCP"],["disabled","Dezactivat"],["error","Eroare"],["loading","Încărcare"],["archive","Arhivare"],["customdays","Zile particularizate"],["confirmation","Confirmare"],["partial","Plan incomplet"],["rtl","RTL arhivare"],["icons","Iconițe"],["plugins-rtl","RTL pluginuri"]]
  , "git-review": [["overview","Git"],["diff","Diff"],["hunks","Hunk-uri"],["branches","Branch-uri"],["blocked","Blocaj"],["clean","Curat"],["unavailable","Git indisponibil"],["long","Conținut lung"],["rtl","RTL"],["activity","Activitate Git"],["activity-empty","Fără branch-uri"],["activity-default","Branch principal"]],
  "workspace-tools": [["terminal","Terminal"],["editor","Editor"],["markdown","Markdown"],["runner","Comenzi"],["captions","Controale fereastră"],["empty","Gol"],["loading","Încărcare"],["error","Eroare"],["disabled","Dezactivat"],["long","Conținut lung"],["rtl","RTL"],["permission","Permisiuni native"],["discovering","Descoperire permisiuni"],["permission-error","Eroare permisiuni"],["permission-unselected","Alegere explicită"],["permission-rtl","Permisiuni RTL"],["permission-dual","Două controale"],["model-picker","Listă modele"],["model-long","Modele lungi"],["model-rtl","Modele RTL"]],
  auxiliary: [["onboarding","Onboarding"],["models","Modele"],["onboarding-error","Eroare onboarding"],["checks","Verificări"],["checking","În verificare"],["form","Formular"],["saving","Salvare"],["empty","Gol"],["runs","Rulări"],["dialog","Dialog"],["automation-error","Eroare automatizare"],["loading","Încărcare"],["disabled","Dezactivat"],["long","Conținut lung"],["rtl","RTL automatizări"],["onboarding-rtl","RTL onboarding"],["dual","Două formulare"]]
  };
  const requestedLot = new URLSearchParams(location.search).get("lot");
  let activeLot = LOTS.has(requestedLot) ? requestedLot : "composer";
  const SCENARIOS = new Map(DEFAULT_SCENARIOS[activeLot]);
  const DECISIONS = {
    pending: { label: "În așteptare", description: "Candidatul așteaptă decizia ta." },
    changes_requested: { label: "Modificări cerute", description: "Ai cerut modificări pentru acest candidat." },
    approved: { label: "Aprobat", description: "Ai aprobat acest candidat." },
  };
  const element = (id) => document.getElementById(id);
  const dom = Object.fromEntries([
    "baseline-sha", "candidate-id", "notice", "notice-text", "retry-review", "scenario", "viewport",
    "theme", "motion", "annotate", "annotation-hint", "reload-frames", "ab-controls", "stage",
    "stage-description", "readiness", "frame-grid", "before-label", "after-label", "before-ready", "after-ready",
    "decision-badge", "decision-description", "approve", "request-changes", "approval-hint", "reopen-review",
    "note-form", "note-version", "selection", "selection-label", "selection-selector", "clear-selection",
    "note-text", "note-context", "note-length", "save-note", "note-count", "notes-empty", "notes-list",
    "export-notes", "scope", "baseline-label", "baseline-full-sha", "candidate-label", "candidate-source", "capabilities",
    "capture-opacity", "capture-opacity-value", "capture-canvas",
    "lot", "lot-context", "capture-label", "capture-description", "before-capture", "after-capture",
    "toggle-inspector", "review-inspector", "review-workspace",
  ].map((id) => [id, element(id)]));
  const frames = { before: element("before-frame"), after: element("after-frame") };
  const ready = { before: false, after: false };
  const renderedCandidateId = { before: null, after: null };
  const frameSources = { before: null, after: null };
  // The last conditions posted to each frame; a note's conditions are what the
  // frame shows matching these at selection/create, never later settings.
  const sentSettings = { before: null, after: null };
  const systemMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const settings = { mode: "side-by-side", visibleVersion: "after", scenario: "empty", viewport: 640, theme: "light", motion: "system" };
  let review = null;
  let selection = null;
  let annotating = false;
  let busy = false;
  let readinessTimer;
  let noticeTimer;
  let savedPreferences = {};
  let settingsInitialized = false;
  let inspectorVisible = window.innerWidth >= 1150;
  try {
    const saved = localStorage.getItem(`${STORAGE_KEY}:inspector`);
    if (saved === "shown" || saved === "hidden") inspectorVisible = saved === "shown";
  } catch { /* The viewport fallback remains available without preference storage. */ }

  function setInspectorVisible(visible, persist = false) {
    inspectorVisible = visible;
    dom["review-inspector"].hidden = !visible;
    dom["review-inspector"].inert = !visible;
    dom["review-inspector"].setAttribute("aria-hidden", String(!visible));
    dom["review-workspace"].dataset.inspector = visible ? "shown" : "hidden";
    dom["toggle-inspector"].textContent = visible ? "Ascunde inspectorul" : "Arată inspectorul";
    dom["toggle-inspector"].setAttribute("aria-expanded", String(visible));
    if (persist) {
      try { localStorage.setItem(`${STORAGE_KEY}:inspector`, visible ? "shown" : "hidden"); } catch { /* Optional preference storage. */ }
    }
  }

  function restoreLotSettings() {
    Object.assign(settings, { mode: "side-by-side", visibleVersion: "after", scenario: DEFAULT_SCENARIOS[activeLot][0][0], viewport: activeLot === "composer" ? 640 : 900, theme: "light", motion: "system" });
    settingsInitialized = false;
    savedPreferences = {};
    SCENARIOS.clear();
    DEFAULT_SCENARIOS[activeLot].forEach(([id, label]) => SCENARIOS.set(id, label));
    try {
      const saved = JSON.parse(localStorage.getItem(`${STORAGE_KEY}:${activeLot}`) || (activeLot === "composer" ? localStorage.getItem(STORAGE_KEY) : "null") || "null");
      if (saved && typeof saved === "object") {
      savedPreferences = saved;
      if (["side-by-side", "ab"].includes(saved.mode)) settings.mode = saved.mode;
      if (["before", "after"].includes(saved.visibleVersion)) settings.visibleVersion = saved.visibleVersion;
      if (typeof saved.scenario === "string") settings.scenario = saved.scenario;
      if ([360, 640, 900, 1200].includes(saved.viewport)) settings.viewport = saved.viewport;
      if (["light", "dark"].includes(saved.theme)) settings.theme = saved.theme;
      if (["system", "reduced"].includes(saved.motion)) settings.motion = saved.motion;
      }
    } catch { /* Settings storage may be unavailable; review persistence uses the API. */ }
    if (!SCENARIOS.has(settings.scenario)) settings.scenario = DEFAULT_SCENARIOS[activeLot][0][0];
    populateScenarios([...SCENARIOS].map(([id, label]) => ({ id, label })));
    dom.lot.value = activeLot;
    dom["lot-context"].textContent = LOTS.get(activeLot);
  }

  function populateScenarios(fixtures) {
    SCENARIOS.clear();
    dom.scenario.replaceChildren(...fixtures.map((fixture) => {
      const label = fixture.label || fixture.id;
      SCENARIOS.set(fixture.id, label);
      const option = addText("option", "", label);
      option.value = fixture.id;
      return option;
    }));
  }

  function reviewLotId() {
    return typeof review?.lot === "string" ? review.lot : review?.lot?.id;
  }

  function lotLabel() {
    const available = review?.availableLots?.find((lot) => lot.id === activeLot);
    return review?.lot?.label || review?.lotLabel || available?.label || LOTS.get(activeLot);
  }

  function resetFrames() {
    for (const version of ["before", "after"]) {
      ready[version] = false;
      renderedCandidateId[version] = null;
      dom[`${version}-ready`].dataset.state = "loading";
    }
    renderReadiness();
  }

  function syncReviewAssets(force = false) {
    let changed = false;
    for (const version of ["before", "after"]) {
      const source = review.frames?.[version] || `/${version}.html?lot=${activeLot}`;
      if (force || frameSources[version] !== source) {
        changed = true;
        ready[version] = false;
        renderedCandidateId[version] = null;
        dom[`${version}-ready`].dataset.state = "loading";
        frameSources[version] = source;
        const url = new URL(source, location.origin);
        if (force) url.searchParams.set("reload", String(Date.now()));
        frames[version].src = url.href;
      }
      dom[`${version}-capture`].src = review.captures?.[version] || `/${version}-composer.png?lot=${activeLot}`;
    }
    const captureLabel = review.captureLabel || "Capturi statice ale lotului curent";
    dom["capture-label"].textContent = captureLabel.startsWith("Suprapunere") ? captureLabel : `Suprapunere de capturi · ${captureLabel}`;
    dom["capture-description"].textContent = `Capturi statice pentru «${lotLabel()}» · ${captureLabel}. Nu urmăresc scenariul sau setările vederilor live.`;
    for (const version of ["before", "after"]) dom[`${version}-capture`].alt = `${displayVersion(version)} — captură statică · ${captureLabel}`;
    if (changed) startReadinessTimer();
  }

  function showNotice(message, tone = "success", retry = false) {
    clearTimeout(noticeTimer);
    dom.notice.hidden = false;
    dom.notice.dataset.tone = tone;
    dom["notice-text"].textContent = message;
    dom["retry-review"].hidden = !retry;
    if (tone !== "error") noticeTimer = setTimeout(() => { dom.notice.hidden = true; }, 6500);
  }

  function candidateMatches() {
    return Boolean(review?.candidate?.id && review?.state?.candidateId === review.candidate.id && (!reviewLotId() || reviewLotId() === activeLot));
  }

  function currentNotes() {
    return candidateMatches() && Array.isArray(review.state.notes) ? review.state.notes : [];
  }

  function frameMatchesCandidate(version) {
    return candidateMatches() && ready[version] && renderedCandidateId[version] === review.candidate.id;
  }

  function displayVersion(version) {
    return version === "before" ? "Before" : "After";
  }

  function scenarioLabel(scenario) {
    return SCENARIOS.get(scenario) || scenario || "Scenariu necunoscut";
  }

  function syncNoteContext() {
    dom["note-context"].textContent = `${scenarioLabel(settings.scenario)} · ${displayVersion(dom["note-version"].value)}`;
    dom["note-length"].textContent = `${dom["note-text"].value.length} / 2000`;
  }

  function clearSelection() {
    selection = null;
    dom.selection.hidden = true;
    dom["selection-label"].textContent = "";
    dom["selection-selector"].textContent = "";
  }

  function sendSettings() {
    const payload = {
      type: "review-settings", scenario: settings.scenario, theme: settings.theme,
      viewport: settings.viewport, reducedMotion: systemMotion.matches || settings.motion === "reduced", annotating,
    };
    for (const [version, frame] of Object.entries(frames)) {
      if (!frame.contentWindow) continue;
      frame.contentWindow.postMessage(payload, location.origin);
      sentSettings[version] = { scenario: payload.scenario, theme: payload.theme, viewport: payload.viewport, reducedMotion: payload.reducedMotion, motionPreference: settings.motion, systemReduced: systemMotion.matches };
    }
  }

  // M-FE W02 (mirrors review-note-context.mjs): read what the frame document
  // actually renders. Candidate readiness alone does not prove it applied the
  // conditions, so a frame that has not caught up is refused, not assumed.
  function observeFrame(version) {
    try {
      const view = frames[version].contentWindow;
      const root = frames[version].contentDocument?.documentElement;
      if (!view || !root) return null;
      return {
        scenario: root.dataset.reviewScenario || null, theme: root.classList.contains("dark") ? "dark" : "light",
        reducedMotion: root.dataset.reviewReduce === "true", direction: root.dir === "rtl" ? "rtl" : "ltr",
        width: Number.isFinite(view.innerWidth) ? Math.round(view.innerWidth) : null,
      };
    } catch { return null; }
  }

  function captureNoteContext(version, phase, reportedScenario) {
    if (!frameMatchesCandidate(version)) return { error: "candidate" };
    const seen = observeFrame(version);
    const sent = sentSettings[version];
    if (!seen || !sent) return { error: "unobservable" };
    const scenario = seen.scenario || reportedScenario || null;
    if (!scenario || scenario !== sent.scenario || seen.theme !== sent.theme || seen.reducedMotion !== sent.reducedMotion) return { error: "not-applied" };
    return { context: {
      v: 1, capturedAt: new Date().toISOString(), phase, frame: version, candidateId: renderedCandidateId[version], scenario,
      viewport: sent.viewport, observedWidth: seen.width, theme: seen.theme,
      motion: { preference: sent.motionPreference, systemReduced: sent.systemReduced, effective: sent.reducedMotion ? "reduced" : "full" },
      direction: seen.direction,
    } };
  }

  function noteContextStatus(note) {
    const context = note?.context;
    if (context === undefined || context === null) return "unknown";
    const valid = context && typeof context === "object" && context.v === 1 && ["before", "after"].includes(context.frame)
      && typeof context.candidateId === "string" && typeof context.scenario === "string" && [360, 640, 900, 1200].includes(context.viewport)
      && ["light", "dark"].includes(context.theme) && ["ltr", "rtl"].includes(context.direction) && context.motion && typeof context.motion === "object"
      && ["system", "reduced"].includes(context.motion.preference) && typeof context.motion.systemReduced === "boolean"
      && context.motion.effective === (context.motion.preference === "reduced" || context.motion.systemReduced ? "reduced" : "full");
    return valid ? "known" : "malformed";
  }

  function noteIsHistorical(note) {
    return note?.candidateId !== review?.candidate?.id;
  }

  function describeConditions(note) {
    const status = noteContextStatus(note);
    if (status === "unknown") return "Condiții necunoscute (notă fără condiții înregistrate)";
    if (status === "malformed") return "Condiții invalide în înregistrare";
    const context = note.context;
    const motion = context.motion.effective === "reduced"
      ? `mișcare redusă${context.motion.preference === "reduced" ? "" : " (de sistem)"}` : "mișcare completă";
    return `${context.viewport} px · ${context.theme === "dark" ? "temă întunecată" : "temă luminoasă"} · ${motion}${context.direction === "rtl" ? " · RTL" : ""}`;
  }

  function restoreNote(note) {
    const status = noteContextStatus(note);
    const source = status === "known" ? { scenario: note.context.scenario, version: note.context.frame } : { scenario: note.scenario, version: note.version };
    const partial = [];
    if (noteIsHistorical(note)) partial.push("vederile arată candidatul curent, nu artefactul candidatului notei");
    if (status !== "known") partial.push(status === "malformed" ? "condițiile înregistrate sunt invalide" : "condițiile originale nu sunt cunoscute");
    if (SCENARIOS.has(source.scenario)) settings.scenario = source.scenario;
    else partial.push("scenariul notei nu există în acest lot");
    if (["before", "after"].includes(source.version)) settings.visibleVersion = source.version;
    if (status === "known") {
      settings.viewport = note.context.viewport;
      settings.theme = note.context.theme;
      settings.motion = note.context.motion.preference;
      if (note.context.motion.effective === "full" && systemMotion.matches) partial.push("sistemul cere mișcare redusă, deci mișcarea completă nu poate fi reprodusă");
    }
    if (selection) clearSelection();
    applySettings();
    dom.stage.focus({ preventScroll: true });
    if (partial.length) showNotice(`Restaurare parțială: ${partial.join("; ")}.`);
  }

  function applySettings() {
    dom.scenario.value = settings.scenario;
    dom.viewport.value = String(settings.viewport);
    dom.theme.value = settings.theme;
    dom.motion.value = settings.motion;
    dom["frame-grid"].style.setProperty("--frame-width", `${settings.viewport}px`);
    dom["frame-grid"].dataset.mode = settings.mode;
    dom["frame-grid"].dataset.visible = settings.visibleVersion;
    dom["ab-controls"].hidden = settings.mode !== "ab";
    document.querySelectorAll("[data-mode]").forEach((button) => {
      if (button.tagName === "BUTTON") button.setAttribute("aria-pressed", String(button.dataset.mode === settings.mode));
    });
    document.querySelectorAll("button[data-version]").forEach((button) => {
      button.setAttribute("aria-pressed", String(button.dataset.version === settings.visibleVersion));
    });
    for (const version of ["before", "after"]) {
      const hidden = settings.mode === "ab" && settings.visibleVersion !== version;
      element(`${version}-panel`).inert = hidden;
      element(`${version}-panel`).setAttribute("aria-hidden", String(hidden));
    }
    dom["stage-description"].textContent = settings.mode === "ab"
      ? `A / B la ${settings.viewport} px, aceeași lățime pentru ambele versiuni.`
      : `Două vederi de ${settings.viewport} px, fără redimensionare vizuală.`;
    dom.annotate.setAttribute("aria-pressed", String(annotating));
    dom.annotate.textContent = annotating ? "Încheie selecția" : "Selectează un element";
    dom["annotation-hint"].textContent = annotating
      ? "Apasă pe un element dintr-o vedere pentru a lega observația de el. Escape încheie selecția."
      : "Activează selecția, apoi apasă pe un element din Before sau After.";
    syncNoteContext();
    sendSettings();
    try { localStorage.setItem(`${STORAGE_KEY}:${activeLot}`, JSON.stringify(settings)); } catch { /* Optional preference storage. */ }
  }

  function updateControls() {
    const loaded = candidateMatches();
    const bothReady = frameMatchesCandidate("before") && frameMatchesCandidate("after");
    const unsavedNote = Boolean(dom["note-text"].value.trim());
    const decision = loaded ? review.state.decision : "pending";
    dom.lot.disabled = busy;
    dom.annotate.disabled = busy || !loaded;
    dom["reload-frames"].disabled = busy;
    dom.approve.disabled = busy || !loaded || !bothReady || unsavedNote || decision === "approved";
    dom["request-changes"].disabled = busy || !loaded;
    dom["save-note"].disabled = busy || !loaded || !unsavedNote;
    dom["reopen-review"].disabled = busy || !loaded;
    dom["reopen-review"].hidden = decision === "pending";
    dom["export-notes"].disabled = !loaded;
    dom["note-text"].disabled = busy;
    dom["note-version"].disabled = busy;
    dom["clear-selection"].disabled = busy;
    dom["approval-hint"].textContent = !loaded
      ? "Decizia necesită identificarea candidatului afișat."
      : !bothReady && ready.before && ready.after
        ? "Vederile nu corespund candidatului identificat. Reîncarcă vederile înainte de aprobare."
      : !bothReady
        ? "Aprobarea devine disponibilă după încărcarea ambelor vederi."
        : unsavedNote
          ? "Salvează observația înainte de aprobare. «Cere modificări» o salvează automat."
          : decision === "approved"
            ? "Decizia este salvată pentru acest candidat."
            : "Aprobă numai după ce ai verificat candidatul afișat.";
    dom["note-form"].setAttribute("aria-busy", String(busy));
    dom["notes-list"].querySelectorAll("button").forEach((button) => { button.disabled = busy; });
  }

  function renderReadiness() {
    const count = ["before", "after"].filter(frameMatchesCandidate).length;
    dom.readiness.textContent = count === 2 ? "Ambele vederi sunt pregătite" : `${count} / 2 vederi pregătite`;
    dom.readiness.dataset.ready = String(count === 2);
    for (const version of ["before", "after"]) {
      const badge = dom[`${version}-ready`];
      if (frameMatchesCandidate(version)) {
        badge.textContent = "Pregătit";
        badge.dataset.state = "ready";
      } else if (ready[version]) {
        badge.textContent = candidateMatches() ? "Reîncarcă vederea" : "Se verifică";
        badge.dataset.state = candidateMatches() ? "slow" : "loading";
      } else if (badge.dataset.state !== "slow") {
        badge.textContent = "Se încarcă";
        badge.dataset.state = "loading";
      }
    }
    if (count === 2) clearTimeout(readinessTimer);
    updateControls();
  }

  function startReadinessTimer() {
    clearTimeout(readinessTimer);
    readinessTimer = setTimeout(() => {
      for (const version of ["before", "after"]) {
        if (!frameMatchesCandidate(version)) {
          dom[`${version}-ready`].textContent = "Încă nu răspunde";
          dom[`${version}-ready`].dataset.state = "slow";
        }
      }
      if (!frameMatchesCandidate("before") || !frameMatchesCandidate("after")) showNotice("O vedere încă nu este pregătită pentru acest candidat. Folosește «Reîncarcă vederile» pentru a încerca din nou.", "error");
    }, 20000);
  }

  function addText(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.textContent = String(text ?? "");
    return node;
  }

  function renderNotes() {
    const notes = currentNotes();
    dom["note-count"].textContent = String(notes.length);
    dom["notes-empty"].hidden = notes.length > 0;
    dom["notes-list"].replaceChildren();
    for (const note of notes) {
      const row = addText("li", "note", "");
      const heading = addText("div", "note-heading", "");
      const context = addText("button", "note-context-button", `${scenarioLabel(note.scenario)} · ${displayVersion(note.version)}`);
      context.type = "button";
      context.title = "Deschide scenariul și condițiile acestei observații";
      context.addEventListener("click", () => restoreNote(note));
      const remove = addText("button", "note-delete", "Șterge");
      remove.type = "button";
      remove.setAttribute("aria-label", `Șterge observația: ${String(note.text || "").slice(0, 80)}`);
      remove.addEventListener("click", () => deleteNote(note.id));
      heading.append(context, remove);
      row.append(heading);
      // A note of an earlier candidate is provenance, not a note on this one.
      if (noteIsHistorical(note)) {
        row.dataset.provenance = "historical";
        row.append(addText("p", "note-element", `Candidat anterior: ${String(note.candidateId || "neidentificat").slice(0, 16)}`));
      }
      const conditions = addText("p", "note-element", describeConditions(note));
      conditions.dataset.conditions = noteContextStatus(note);
      row.append(addText("p", "note-text", note.text), conditions);
      if (note.element) {
        const target = typeof note.element === "string" ? note.element : (note.element.label || note.element.selector);
        const targetNode = addText("p", "note-element", target);
        if (typeof note.element === "object" && note.element.selector) targetNode.title = note.element.selector;
        row.append(targetNode);
      }
      const timestamp = new Date(note.createdAt);
      if (!Number.isNaN(timestamp.getTime())) {
        const time = addText("time", "note-time", new Intl.DateTimeFormat("ro-RO", { dateStyle: "short", timeStyle: "short" }).format(timestamp));
        time.dateTime = timestamp.toISOString();
        row.append(time);
      }
      dom["notes-list"].append(row);
    }
  }

  function renderScope() {
    dom.scope.replaceChildren();
    if (!Array.isArray(review.scope) || review.scope.length === 0) {
      dom.scope.append(addText("p", "secondary-text", "Aria acestei evaluări nu este specificată."));
      return;
    }
    for (const item of review.scope) {
      const section = addText("section", "scope-item", "");
      const list = document.createElement("dl");
      for (const version of ["before", "after"]) {
        const row = document.createElement("div");
        row.append(addText("dt", "", displayVersion(version)), addText("dd", "", item[version]));
        list.append(row);
      }
      section.append(addText("h3", "", item.title), list);
      dom.scope.append(section);
    }
  }

  function renderCapabilities() {
    dom.capabilities.replaceChildren();
    const capabilities = review.capabilities;
    if (!capabilities || typeof capabilities !== "object") return;
    for (const [key, value] of Object.entries(capabilities)) {
      if (value === null || value === undefined) continue;
      const label = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ");
      const description = typeof value === "boolean" ? (value ? "disponibil" : "indisponibil")
        : typeof value === "string" || typeof value === "number" ? value
          : Array.isArray(value) ? value.join(", ") : JSON.stringify(value);
      dom.capabilities.append(addText("li", "", `${label}: ${description}`));
    }
  }

  function renderReview() {
    if (Array.isArray(review.availableLots)) {
      const lots = review.availableLots.filter((lot) => LOTS.has(lot.id));
      if (lots.length) dom.lot.replaceChildren(...lots.map((lot) => {
        const status = lot.status === "approved" ? "aprobat" : lot.status === "changes_requested" ? "modificări cerute" : "de revizuit";
        const option = addText("option", "", `${lot.label || LOTS.get(lot.id)} (${status})`);
        option.value = lot.id;
        return option;
      }));
    }
    dom.lot.value = activeLot;
    dom["lot-context"].textContent = lotLabel();
    const baseline = review.baseline || {};
    const candidate = review.candidate || {};
    const baselineSha = String(baseline.sha || "a3f0b082c");
    dom["baseline-sha"].textContent = baselineSha.slice(0, 10);
    dom["baseline-sha"].title = baselineSha;
    dom["candidate-id"].textContent = candidate.id || "Neidentificat";
    dom["before-label"].textContent = `Baseline fix · ${baselineSha.slice(0, 10)}`;
    dom["after-label"].textContent = candidate.label || "Candidatul propus";
    dom["baseline-label"].textContent = baseline.label || "Baseline fix";
    dom["baseline-full-sha"].textContent = baselineSha;
    dom["candidate-label"].textContent = candidate.label || candidate.id || "Neidentificat";
    dom["candidate-source"].textContent = candidate.sourceHash || "Nespecificată";
    const decision = candidateMatches() && DECISIONS[review.state.decision] ? review.state.decision : "pending";
    dom["decision-badge"].textContent = DECISIONS[decision].label;
    dom["decision-badge"].dataset.decision = decision;
    dom["decision-description"].textContent = candidateMatches()
      ? DECISIONS[decision].description
      : "Decizia salvată nu corespunde candidatului. Reîncarcă evaluarea.";
    if (Array.isArray(review.fixtures) && review.fixtures.length) {
      const fixtures = review.fixtures.filter((fixture) => typeof fixture.id === "string" && fixture.id);
      if (fixtures.length) {
        populateScenarios(fixtures);
        if (!settingsInitialized) {
          settings.scenario = SCENARIOS.has(savedPreferences.scenario) ? savedPreferences.scenario
            : SCENARIOS.has(review.defaultScenario) ? review.defaultScenario : fixtures[0].id;
          if (![360, 640, 900, 1200].includes(savedPreferences.viewport) && [360, 640, 900, 1200].includes(review.defaultViewport)) settings.viewport = review.defaultViewport;
          settingsInitialized = true;
        }
        if (!SCENARIOS.has(settings.scenario)) settings.scenario = SCENARIOS.has(review.defaultScenario) ? review.defaultScenario : fixtures[0].id;
      }
    }
    syncReviewAssets();
    renderNotes();
    renderScope();
    renderCapabilities();
    applySettings();
    renderReadiness();
  }

  async function requestReview(payload) {
    const response = await fetch(`/api/review?lot=${encodeURIComponent(activeLot)}`, payload ? {
      method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    } : { credentials: "same-origin", cache: "no-store" });
    let data;
    try { data = await response.json(); } catch { throw new Error("Răspunsul evaluării nu poate fi citit."); }
    if (!response.ok) throw new Error(data?.error || data?.message || `Evaluarea nu s-a salvat (${response.status}).`);
    if (!data || typeof data !== "object" || !data.candidate || !data.state) throw new Error("Datele evaluării sunt incomplete.");
    return data;
  }

  async function loadReview() {
    if (busy) return;
    busy = true;
    updateControls();
    try {
      review = await requestReview();
      renderReview();
      if (!candidateMatches()) showNotice("Candidatul și decizia salvată nu corespund. Reîncearcă încărcarea evaluării.", "error", true);
      else if (dom.notice.dataset.tone === "error") dom.notice.hidden = true;
    } catch (error) {
      showNotice(error.message || "Evaluarea nu poate fi încărcată. Reîncearcă.", "error", true);
    } finally { busy = false; updateControls(); }
  }

  function notePayload() {
    const version = selection?.version || dom["note-version"].value;
    // A selected element carries the conditions observed when it was chosen;
    // a general note reads its frame now, at create. Never later settings.
    const context = selection ? selection.context : captureNoteContext(version, "create", settings.scenario).context || null;
    return {
      candidateId: review.candidate.id, action: "note", text: dom["note-text"].value.trim(),
      element: selection?.element || null, scenario: context?.scenario || selection?.scenario || settings.scenario,
      version, context,
    };
  }

  async function saveNote() {
    if (busy || !candidateMatches() || !dom["note-text"].value.trim()) return;
    const payload = notePayload();
    const withoutConditions = !payload.context;
    busy = true;
    updateControls();
    try {
      review = await requestReview(payload);
      dom["note-text"].value = "";
      clearSelection();
      renderReview();
      showNotice(withoutConditions
        ? "Observația a fost salvată, dar vederea nu a confirmat condițiile afișate; ele rămân necunoscute."
        : "Observația a fost salvată pentru acest candidat.");
    } catch (error) { showNotice(error.message || "Observația nu s-a salvat. Reîncearcă.", "error"); }
    finally { busy = false; updateControls(); }
  }

  async function setDecision(decision, event) {
    if (busy || !candidateMatches() || !event?.isTrusted) return;
    if (decision === "approved" && (!frameMatchesCandidate("before") || !frameMatchesCandidate("after") || dom["note-text"].value.trim())) return;
    const candidateId = review.candidate.id;
    busy = true;
    updateControls();
    let noteSaved = false;
    try {
      if (decision === "changes_requested" && dom["note-text"].value.trim()) {
        review = await requestReview(notePayload());
        noteSaved = true;
        dom["note-text"].value = "";
        clearSelection();
        renderReview();
      }
      review = await requestReview({ candidateId, action: "decision", decision });
      renderReview();
      showNotice(decision === "approved" ? "Aprobarea a fost salvată pentru acest candidat."
        : decision === "changes_requested" ? "Cererea de modificări a fost salvată."
          : "Evaluarea a fost redeschisă.");
    } catch (error) {
      showNotice(`${noteSaved ? "Observația s-a salvat, dar decizia nu s-a salvat. " : ""}${error.message || "Reîncearcă salvarea deciziei."}`, "error");
    } finally { busy = false; updateControls(); }
  }

  async function deleteNote(id) {
    if (busy || !candidateMatches()) return;
    busy = true;
    updateControls();
    try {
      review = await requestReview({ candidateId: review.candidate.id, action: "delete_note", id });
      renderReview();
      showNotice("Observația a fost ștearsă.");
    } catch (error) { showNotice(error.message || "Observația nu poate fi ștearsă. Reîncearcă.", "error"); }
    finally { busy = false; updateControls(); }
  }

  function exportNotes() {
    if (!candidateMatches()) return;
    const output = {
      exportedAt: new Date().toISOString(), lot: activeLot, lotLabel: lotLabel(), baseline: review.baseline, candidate: review.candidate,
      decision: review.state.decision, exportSchemaVersion: 2,
      // The viewer's settings at export time only; each note keeps its own conditions.
      settings: { ...settings }, settingsScope: "viewer-at-export",
      notes: currentNotes().map((note) => ({
        ...note, provenance: { candidateId: note.candidateId ?? null, historical: noteIsHistorical(note) },
        contextStatus: noteContextStatus(note), context: noteContextStatus(note) === "known" ? note.context : null,
      })),
      scope: review.scope,
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(output, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `codevalanche-review-${activeLot}-${String(review.candidate.id).replace(/[^a-zA-Z0-9_-]/g, "-")}.json`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  window.addEventListener("message", (event) => {
    if (event.origin !== location.origin || !event.data || typeof event.data !== "object") return;
    const version = Object.keys(frames).find((key) => event.source === frames[key].contentWindow);
    if (!version || event.data.version !== version) return;
    if (event.data.type === "review-ready") {
      ready[version] = true;
      renderedCandidateId[version] = typeof event.data.candidateId === "string" ? event.data.candidateId : null;
      sendSettings();
      renderReadiness();
    } else if (event.data.type === "review-response-delivery" && activeLot === "response") {
      const action = event.data.action;
      if (!frameMatchesCandidate(version) || event.data.candidateId !== review.candidate.id || !["next", "finish", "restart"].includes(action)) return;
      const otherVersion = version === "before" ? "after" : "before";
      frames[otherVersion].contentWindow?.postMessage({
        type: "review-response-sync", candidateId: review.candidate.id, action,
      }, location.origin);
    } else if (event.data.type === "review-selection-cancel" && annotating) {
      annotating = false;
      applySettings();
      dom.annotate.focus();
    } else if (event.data.type === "review-element" && annotating && !busy) {
      if (!frameMatchesCandidate(version) || event.data.candidateId !== review.candidate.id) {
        showNotice("Această vedere nu corespunde candidatului identificat. Reîncarcă vederile înainte de a selecta un element.", "error");
        return;
      }
      const target = event.data.element;
      if (!target || typeof target.selector !== "string" || typeof target.label !== "string") return;
      const captured = captureNoteContext(version, "selection", typeof event.data.scenario === "string" ? event.data.scenario : null);
      if (!captured.context) {
        showNotice("Vederea nu a confirmat încă scenariul, tema și mișcarea cerute. Așteaptă sau reîncarcă vederile, apoi selectează din nou.", "error");
        return;
      }
      selection = { element: { selector: target.selector, label: target.label }, version, scenario: captured.context.scenario, context: captured.context };
      dom["selection-label"].textContent = target.label;
      dom["selection-selector"].textContent = target.selector;
      dom.selection.hidden = false;
      dom["note-version"].value = version;
      annotating = false;
      applySettings();
      setInspectorVisible(true);
      dom["note-text"].focus();
    }
  });

  for (const [version, frame] of Object.entries(frames)) {
    frame.addEventListener("load", () => { sendSettings(); });
    frame.addEventListener("error", () => {
      ready[version] = false;
      renderedCandidateId[version] = null;
      renderReadiness();
      showNotice(`${displayVersion(version)} nu poate fi încărcat. Reîncarcă vederile.`, "error");
    });
  }
  document.querySelectorAll("button[data-mode]").forEach((button) => button.addEventListener("click", () => {
    settings.mode = button.dataset.mode;
    applySettings();
  }));
  document.querySelectorAll("button[data-version]").forEach((button) => button.addEventListener("click", () => {
    settings.visibleVersion = button.dataset.version;
    applySettings();
  }));
  dom.lot.addEventListener("change", () => {
    const nextLot = dom.lot.value;
    if (busy || !LOTS.has(nextLot) || nextLot === activeLot) { dom.lot.value = activeLot; return; }
    if (dom["note-text"].value.trim()) {
      dom.lot.value = activeLot;
      showNotice("Textul observației este păstrat în lotul curent. Salvează-l sau golește câmpul înainte de a schimba lotul.", "error");
      dom["note-text"].focus();
      return;
    }
    activeLot = nextLot;
    review = null;
    annotating = false;
    clearSelection();
    dom["note-text"].value = "";
    dom["note-version"].value = "after";
    dom["candidate-id"].textContent = "Se identifică…";
    dom["baseline-sha"].textContent = "Se identifică…";
    dom["before-label"].textContent = "Se încarcă baseline…";
    dom["after-label"].textContent = "Se încarcă candidatul…";
    dom["decision-badge"].textContent = DECISIONS.pending.label;
    dom["decision-badge"].dataset.decision = "pending";
    dom["decision-description"].textContent = "Se încarcă evaluarea lotului…";
    dom.scope.replaceChildren(addText("p", "secondary-text", "Se încarcă aria evaluării…"));
    renderNotes();
    resetFrames();
    for (const version of ["before", "after"]) { frameSources[version] = null; frames[version].src = "about:blank"; }
    restoreLotSettings();
    applySettings();
    const url = new URL(location.href);
    url.searchParams.set("lot", activeLot);
    history.replaceState(null, "", url);
    dom.notice.hidden = true;
    loadReview();
  });
  dom.scenario.addEventListener("change", () => {
    settings.scenario = dom.scenario.value;
    clearSelection();
    applySettings();
  });
  dom.viewport.addEventListener("change", () => { settings.viewport = Number(dom.viewport.value); applySettings(); });
  dom.theme.addEventListener("change", () => { settings.theme = dom.theme.value; applySettings(); });
  dom.motion.addEventListener("change", () => { settings.motion = dom.motion.value; applySettings(); });
  systemMotion.addEventListener("change", sendSettings);
  dom.annotate.addEventListener("click", () => { annotating = !annotating; applySettings(); });
  dom["toggle-inspector"].addEventListener("click", () => setInspectorVisible(!inspectorVisible, true));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && annotating) { annotating = false; applySettings(); dom.annotate.focus(); }
  });
  dom["clear-selection"].addEventListener("click", () => { clearSelection(); dom["note-text"].focus(); });
  dom["note-version"].addEventListener("change", () => { clearSelection(); syncNoteContext(); });
  dom["note-text"].addEventListener("input", () => { syncNoteContext(); updateControls(); });
  dom["note-form"].addEventListener("submit", (event) => { event.preventDefault(); saveNote(); });
  dom.approve.addEventListener("click", (event) => setDecision("approved", event));
  dom["request-changes"].addEventListener("click", (event) => setDecision("changes_requested", event));
  dom["reopen-review"].addEventListener("click", (event) => setDecision("pending", event));
  dom["export-notes"].addEventListener("click", exportNotes);
  dom["capture-opacity"].addEventListener("input", () => {
    const opacity = Number(dom["capture-opacity"].value);
    dom["capture-canvas"].style.setProperty("--after-opacity", String(opacity / 100));
    dom["capture-opacity-value"].textContent = `${opacity}%`;
  });
  dom["retry-review"].addEventListener("click", loadReview);
  dom["reload-frames"].addEventListener("click", () => {
    clearSelection();
    if (review) syncReviewAssets(true);
    else resetFrames();
    renderReadiness();
    startReadinessTimer();
    loadReview();
  });

  setInspectorVisible(inspectorVisible);
  restoreLotSettings();
  applySettings();
  renderReadiness();
  startReadinessTimer();
  loadReview();
})();
