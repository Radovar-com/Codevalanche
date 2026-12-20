// The closed lists an error report is made of. Kept equal to the desktop
// app's catalog (lib/codevalanche/errorReports/codevalancheErrorReportCatalog.ts)
// and to the table's CHECK constraints; tests/validation.test.mjs pins all three.
export const CODES = ['AGENT_START_FAILED','AGENT_RUN_FAILED','PROVIDER_CONNECTION_LOST','PROVIDER_SIGN_IN_REQUIRED','PROVIDER_USAGE_LIMIT','LOCAL_MODEL_UNREACHABLE','UPDATE_CHECK_FAILED','UPDATE_INSTALL_FAILED','UPDATE_ROLLED_BACK','MISSION_FAILED','SCREEN_CRASHED','APP_SCRIPT_ERROR','APP_UNHANDLED_REJECTION','UNKNOWN'];
export const SCREENS = ['home','new_task','conversation','projects','missions','tasks','settings','settings_ais','updates','sign_in','other'];
export const STEPS = ['start_app','load_screen','start_agent','send_message','receive_answer','connect_ai','sign_in','check_update','install_update','run_mission','other'];
export const AI_KINDS = ['codex','claude_code','gemini','local_model','api_key','none'];
export const MAX_BATCH = 20;
const FIELDS = ['os','code','screen','step','ai','hour'];
const VERSION = /^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,4}$/;
const OS = /^(windows|macos|linux)( [0-9]{1,2})?$/;
const HOUR = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/;
const DAY_MS = 86400000;

/** One report as a table row, or null. A report older than 8 days or in the future (beyond 1 h) is refused. */
export function reportRow(report, appVersion, nowMs = Date.now()) {
 if (!report || typeof report !== 'object' || Array.isArray(report)) return null;
 const keys = Object.keys(report);
 if (keys.length !== FIELDS.length || !FIELDS.every(key => keys.includes(key))) return null;
 const {os, code, screen, step, ai, hour} = report;
 if (typeof os !== 'string' || !OS.test(os)) return null;
 if (!CODES.includes(code) || !SCREENS.includes(screen) || !STEPS.includes(step) || !AI_KINDS.includes(ai)) return null;
 if (typeof hour !== 'string' || !HOUR.test(hour)) return null;
 const at = Date.parse(hour);
 if (!Number.isFinite(at) || at > nowMs + 3600000 || at < nowMs - 8 * DAY_MS) return null;
 return {app_version: appVersion, os, code, screen, step, ai, occurred_hour: hour};
}

/** The rows of a whole body `{appVersion, reports}`, or null when anything in it is off the lists. */
export function batchRows(body, nowMs = Date.now()) {
 if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
 const keys = Object.keys(body);
 if (keys.length !== 2 || !keys.includes('appVersion') || !keys.includes('reports')) return null;
 if (typeof body.appVersion !== 'string' || !VERSION.test(body.appVersion)) return null;
 if (!Array.isArray(body.reports) || body.reports.length === 0 || body.reports.length > MAX_BATCH) return null;
 const rows = body.reports.map(report => reportRow(report, body.appVersion, nowMs));
 return rows.every(Boolean) ? rows : null;
}

/** Days for the internal view: 1, 7 or 30. */
export function topDays(value) {
 return [1, 7, 30].includes(value) ? value : 7;
}
