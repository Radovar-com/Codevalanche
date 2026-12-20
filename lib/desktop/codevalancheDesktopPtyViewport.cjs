/**
 * Codevalanche Desktop - canonical PTY viewport bounds and clamp.
 *
 * CommonJS and dependency-free on purpose. This is the single implementation
 * of the clamp, required by both the Electron main-process authority leaf and
 * the renderer-safe TypeScript session model, so a viewport can never be
 * bounded one way in the host and another way in the UI.
 *
 * It deliberately imports nothing - not even a Node builtin - so it is safe
 * for the browser bundle.
 */

const CODEVALANCHE_DESKTOP_PTY_DEFAULT_COLS = 80;
const CODEVALANCHE_DESKTOP_PTY_DEFAULT_ROWS = 24;
const CODEVALANCHE_DESKTOP_PTY_MIN_COLS = 2;
const CODEVALANCHE_DESKTOP_PTY_MAX_COLS = 1000;
const CODEVALANCHE_DESKTOP_PTY_MIN_ROWS = 1;
const CODEVALANCHE_DESKTOP_PTY_MAX_ROWS = 1000;

function clampAxis(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.trunc(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

/**
 * Clamps a requested viewport into the supported range.
 *
 * A resize request is never rejected outright - a renderer mid-layout can
 * legitimately report 0 - but it can never drive the PTY outside the bounds.
 */
function clampCodevalancheDesktopPtyViewport(input) {
  const source = input && typeof input === 'object' ? input : {};
  return {
    cols: clampAxis(
      source.cols,
      CODEVALANCHE_DESKTOP_PTY_MIN_COLS,
      CODEVALANCHE_DESKTOP_PTY_MAX_COLS,
      CODEVALANCHE_DESKTOP_PTY_DEFAULT_COLS,
    ),
    rows: clampAxis(
      source.rows,
      CODEVALANCHE_DESKTOP_PTY_MIN_ROWS,
      CODEVALANCHE_DESKTOP_PTY_MAX_ROWS,
      CODEVALANCHE_DESKTOP_PTY_DEFAULT_ROWS,
    ),
  };
}

module.exports = {
  clampCodevalancheDesktopPtyViewport,
  CODEVALANCHE_DESKTOP_PTY_DEFAULT_COLS,
  CODEVALANCHE_DESKTOP_PTY_DEFAULT_ROWS,
  CODEVALANCHE_DESKTOP_PTY_MIN_COLS,
  CODEVALANCHE_DESKTOP_PTY_MAX_COLS,
  CODEVALANCHE_DESKTOP_PTY_MIN_ROWS,
  CODEVALANCHE_DESKTOP_PTY_MAX_ROWS,
};
