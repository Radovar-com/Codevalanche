import {
  CODEVALANCHE_CODE_THEME_OPTIONS,
  CODEVALANCHE_RENAMED_CODE_THEME_FINGERPRINTS,
  CODEVALANCHE_RETIRED_CODE_THEME_FINGERPRINTS,
  getCodevalancheCodeThemeSeeds,
  previousStudioSeedSignatures,
  studioSeedSignature,
  STUDIO_PALETTE_REVISION,
} from "./ui/theme-state.ts"
import { projectStudioTheme, STUDIO_FIRST_PAINT_SCHEMA_VERSION } from "./ui/studio-palette-projection.ts"

// Store the shared colour names once in the inline bootstrap. Fonts and layout
// come from CSS and user preferences. The warm cache carries the full projection.
const paintNames = Object.keys(projectStudioTheme(getCodevalancheCodeThemeSeeds("codevalanche", "dark"), "dark", "codevalanche"))
  .filter(name => /^(--ui-(bg-|text-|brand-|border-|code-|warning|info|ring)|--cv-palette-|--codevalanche-(studio-(frame-|titlebar-|sidebar-bg|app-bg|panel-bg)|composer-shelf-bg|brand-|blue$|green$|red$|amber$|teal$|magenta$|purple$))/.test(name))
const initialStudioPaint = Object.fromEntries(CODEVALANCHE_CODE_THEME_OPTIONS.flatMap(({ id, variants }) =>
  variants.map(mode => {
    const seeds = getCodevalancheCodeThemeSeeds(id, mode)
    const tokens = projectStudioTheme(seeds, mode, id)
    const contrasted = projectStudioTheme({ ...seeds, contrast: 100 }, mode, id)
    return [id + "/" + mode, {
      signature: studioSeedSignature(seeds),
      previous: previousStudioSeedSignatures(id, mode),
      contrast: seeds.contrast,
      colors: paintNames.map(name => /^#[0-9a-f]{6}$/i.test(tokens[name] ?? "") ? tokens[name] : ""),
      contrastColors: Object.fromEntries(paintNames.filter(name => contrasted[name]?.startsWith("color-mix("))
        .map(name => [name, contrasted[name]])),
    }]
  }),
))

/**
 * The inline first-paint bootstrap, as source text.
 *
 * Split out of `theme-script.tsx` so it can be EXECUTED by a test rather than
 * only pattern-matched. This script is the only reader of the first-paint
 * projection cache and the first reader of the appearance state, so its
 * pre-rename fallback decides what an upgraded profile paints before any
 * client module exists; a regex over a template literal cannot prove that.
 *
 * It runs before React hydration and before any module system, so it may not
 * import anything — it is a string on purpose.
 */
export const CODEVALANCHE_THEME_BOOT_SCRIPT = `
    (function() {
      try {
        var appearanceKey = 'codevalanche-appearance-v1';
        var firstPaintKey = 'codevalanche-appearance-first-paint-v1';
        var legacyKey = 'theme';
        // The pre-'ea39fa1a9' spelling of the two keys above. This script runs
        // BEFORE any client module, so it cannot use
        // codevalancheRenamedWebStorage; the fallback is repeated here, read
        // only, because the alternative on an upgraded profile is a first paint
        // in the wrong theme followed by a jump once the runtime migrates the
        // value. Promotion is the runtime's job, not this script's.
        var renamedGet = function(key) {
          var value = localStorage.getItem(key);
          if (value !== null) return value;
          if (key.indexOf('codevalanche-') !== 0) return null;
          return localStorage.getItem('creator-' + key.slice('codevalanche-'.length));
        };
        var fullRaw = renamedGet(appearanceKey);
        var parsed = null;
        if (typeof fullRaw === 'string' && fullRaw.length > 0) {
          try { parsed = JSON.parse(fullRaw); } catch (ignore) {}
        }
        var legacy = localStorage.getItem(legacyKey);
        var preference = parsed && (parsed.preference === 'light' || parsed.preference === 'dark' || parsed.preference === 'system')
          ? parsed.preference
          : (fullRaw === 'light' || fullRaw === 'dark' || fullRaw === 'system')
            ? fullRaw
            : (legacy === 'light' || legacy === 'dark' || legacy === 'system') ? legacy : 'system';
        var systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
        var variant = preference === 'system' ? (systemDark ? 'dark' : 'light') : preference;
        var ids = parsed && parsed.codeThemeIds && typeof parsed.codeThemeIds === 'object'
          ? parsed.codeThemeIds
          : null;
        // Same fingerprint as codevalancheLegacyFingerprint in lib/ui/theme-state.ts.
        var fingerprint = function(text) {
          var value = String(text).trim().toLowerCase();
          var hash = 0x811c9dc5;
          for (var i = 0; i < value.length; i += 1) { hash ^= value.charCodeAt(i); hash = Math.imul(hash, 0x01000193); }
          return ('0000000' + (hash >>> 0).toString(16)).slice(-8);
        };
        var codeTheme = ids && typeof ids[variant] === 'string' ? ids[variant].trim().toLowerCase()
          // Nothing saved: the theme this installation starts on (codevalancheInstallDefaultTheme.ts).
          : !parsed && window.codevalancheDefaultTheme === 'onyx' ? 'onyx' : 'codevalanche';
        var renamedThemes = ${JSON.stringify(CODEVALANCHE_RENAMED_CODE_THEME_FINGERPRINTS)};
        var retiredTheme = ${JSON.stringify(CODEVALANCHE_RETIRED_CODE_THEME_FINGERPRINTS)}.includes(fingerprint(codeTheme));
        if (retiredTheme) codeTheme = 'codevalanche';
        else if (renamedThemes[fingerprint(codeTheme)]) codeTheme = renamedThemes[fingerprint(codeTheme)];
        var uiFont = parsed && parsed.seeds && parsed.seeds[variant] && parsed.seeds[variant].fonts && parsed.seeds[variant].fonts.ui;
        var retiredInterfaceFont = typeof uiFont === 'string' && !['inter', 'segoe ui', 'system-ui'].includes(uiFont.trim().toLowerCase());
        var density = parsed && (parsed.uiDensity === 'compact' || parsed.uiDensity === 'comfortable' || parsed.uiDensity === 'spacious')
          ? parsed.uiDensity
          : 'comfortable';
        var terminalFontSize = parsed && typeof parsed.terminalFontSizePx === 'number'
          && Number.isFinite(parsed.terminalFontSizePx)
          && parsed.terminalFontSizePx >= 9 && parsed.terminalFontSizePx <= 24
          ? parsed.terminalFontSizePx
          : 12;
        var codeFont = parsed && parsed.seeds && parsed.seeds[variant] && parsed.seeds[variant].fonts
          && typeof parsed.seeds[variant].fonts.code === 'string' ? parsed.seeds[variant].fonts.code : '';
        var terminalFontFamily = codeFont || (parsed && typeof parsed.terminalFontFamily === 'string' ? parsed.terminalFontFamily : '');
        terminalFontFamily = terminalFontFamily.replace(/[;{}<>\\n\\r]/g, '').slice(0, 256).replace(/\\s+/g, ' ').trim();
        if (terminalFontFamily) {
          var hasGenericTerminalFallback = /\\b(?:monospace|serif|sans-serif|system-ui|ui-monospace)\\b/.test(terminalFontFamily);
          if (!terminalFontFamily.includes(',')) {
            var isQuotedTerminalFamily = /^("|').*\\1$/.test(terminalFontFamily);
            if (!isQuotedTerminalFamily && /\\s/.test(terminalFontFamily)) {
              terminalFontFamily = '"' + terminalFontFamily + '"';
            }
          }
          if (!hasGenericTerminalFallback) terminalFontFamily += ', monospace';
        }
        var requestedTranslucency = parsed && parsed.seeds && parsed.seeds[variant]
          && parsed.seeds[variant].opaqueWindows === false;
        var firstPaint = null;
        var firstPaintRaw = renamedGet(firstPaintKey);
        if (typeof firstPaintRaw === 'string' && firstPaintRaw.length > 0) {
          try { firstPaint = JSON.parse(firstPaintRaw); } catch (ignore) {}
        }
        // A legacy high-contrast projection contains retired palette tokens.
        var retiredContrast = parsed && parsed.highContrast === true;
        var projectedVariant = !retiredTheme && !retiredInterfaceFont && !retiredContrast && firstPaint && firstPaint.schemaVersion === ${STUDIO_FIRST_PAINT_SCHEMA_VERSION} && firstPaint.state === fullRaw
          && firstPaint.variants && typeof firstPaint.variants === 'object'
          && firstPaint.variants[variant] && typeof firstPaint.variants[variant] === 'object'
          ? firstPaint.variants[variant]
          : null;
        if (projectedVariant && projectedVariant.wantsTranslucency === true) {
          requestedTranslucency = true;
        }
        var isMac = /mac/i.test(navigator.platform || '');
        var isElectron = window.codevalancheDesktop && window.codevalancheDesktop.enabled === true;
        var root = document.documentElement;
        root.classList.toggle('dark', variant === 'dark');
        root.setAttribute('data-theme-mode', preference);
        root.setAttribute('data-theme-variant', variant);
        root.setAttribute('data-codevalanche-code-theme', codeTheme);
        root.setAttribute('data-ui-density', density);
        root.style.setProperty('--terminal-font-size-px', terminalFontSize + 'px');
        if (terminalFontFamily) root.style.setProperty('--terminal-font-family', terminalFontFamily);
        if (terminalFontFamily) root.style.setProperty('--codevalanche-code-font-family', terminalFontFamily);
        // The runtime writes this validated projection beside the rich state.
        // Never use a cache from another state, and never let local storage
        // define a CSS property name or escape into a second declaration.
        var projectedCss = projectedVariant && projectedVariant.css;
        if (!projectedCss) {
          var catalog = ${JSON.stringify(initialStudioPaint)};
          var entry = catalog[codeTheme + '/' + variant];
          var saved = !retiredTheme && parsed && parsed.seeds && parsed.seeds[variant];
          var semantic = saved && saved.semantic || {};
          var signature = saved && [saved.accent, saved.surface, saved.ink, semantic.diffAdded, semantic.diffRemoved, semantic.skill].join(' ').toLowerCase();
          var knownColors = entry && (!saved || entry.signature === signature ||
            (parsed.paletteRevision !== ${STUDIO_PALETTE_REVISION} && entry.previous.includes(fingerprint(signature))));
          if (knownColors) {
            projectedCss = {};
            var names = ${JSON.stringify(paintNames)};
            entry.colors.forEach(function(value, index) { if (value) projectedCss[names[index]] = value; });
            var contrast = saved && typeof saved.contrast === 'number' && Number.isFinite(saved.contrast)
              ? Math.min(100, Math.max(0, Math.round(saved.contrast)))
              : entry.contrast;
            projectedCss['--cv-palette-contrast'] = contrast + '%';
            if (contrast) Object.assign(projectedCss, entry.contrastColors);
          }
        }
        root.setAttribute('data-studio-palette', projectedCss && projectedCss['--cv-palette-card'] ? 'preset' : 'custom');
        if (projectedCss && typeof projectedCss === 'object') {
          Object.keys(projectedCss).forEach(function(name) {
            var cssValue = projectedCss[name];
            if (
              /^--[a-z0-9-]+$/.test(name)
              && typeof cssValue === 'string'
              && cssValue.length <= 512
              && !/[;{}<>]/.test(cssValue)
            ) {
              root.style.setProperty(name, cssValue);
            }
          });
          if (typeof projectedCss['--codevalanche-code-font-family'] === 'string') {
            root.style.setProperty('--terminal-font-family', projectedCss['--codevalanche-code-font-family']);
          }
          if (projectedVariant && typeof projectedVariant.codeThemeId === 'string') {
            root.setAttribute('data-codevalanche-code-theme', renamedThemes[fingerprint(projectedVariant.codeThemeId)] || projectedVariant.codeThemeId);
          }
        } else {
          // One-time migration fallback for rich states written before the
          // projection cache existed. The client runtime replaces these with
          // the complete canonical token map and writes the cache immediately.
          var seeds = !retiredTheme && parsed && parsed.seeds && parsed.seeds[variant];
          if (seeds && typeof seeds === 'object') {
            if (typeof seeds.surface === 'string') root.style.setProperty('--ui-bg-surface', seeds.surface);
            if (typeof seeds.ink === 'string') root.style.setProperty('--ui-text-primary', seeds.ink);
            if (typeof seeds.accent === 'string') {
              root.style.setProperty('--ui-brand-accent', seeds.accent);
              root.style.setProperty('--codevalanche-primary', seeds.accent);
            }
          }
        }
        root.setAttribute('data-reduce-motion', String(!!(parsed && parsed.reduceMotion === true)));
        var scale = parsed && typeof parsed.textScalePercent === 'number' && Number.isFinite(parsed.textScalePercent)
          ? Math.max(90, Math.min(200, Math.round(parsed.textScalePercent))) : 100;
        root.style.setProperty('--ui-text-scale', String(scale / 100));
        root.setAttribute('data-window-material', isElectron && isMac && requestedTranslucency ? 'translucent' : 'opaque');
        if (isMac && parsed && parsed.nativeFontSmoothing === true) {
          root.style.setProperty('-webkit-font-smoothing', 'antialiased');
          root.style.setProperty('-moz-osx-font-smoothing', 'grayscale');
        }
      } catch (ignore) {}
    })();
  `
