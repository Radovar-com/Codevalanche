/**
 * Studio's reading style for HTML fragments without an authored stylesheet.
 * Never edit the saved HTML, attach listeners to it, or put dynamic content
 * into this stylesheet. The frame accepts only plain CSS without angle brackets.
 * Inline styles and styles attached by the page keep normal cascade priority.
 */
const DOCUMENT_STYLE = `
@layer cv-page-defaults {
  :where(*) { box-sizing:border-box }
  :where(body:not([style])) {
    margin:0 auto; max-width:860px; padding:clamp(16px,5vw,36px);
    background:var(--page-bg); color:var(--page-text);
    font:normal 15px/1.55 var(--page-font,system-ui);
    overflow-wrap:anywhere; accent-color:var(--page-accent)
  }
  :where(h1,h2,h3) { line-height:1.2; text-wrap:balance; margin:1.4em 0 .55em; font-weight:620; letter-spacing:-.025em }
  :where(h1) { margin-top:0; font-size:clamp(21px,4.7vw,32px) }
  :where(h2) { font-size:1.15em }
  :where(h3) { font-size:1em }
  :where(p,li) { max-width:70ch }
  :where(table) {
    width:100%; margin:1.15em 0 1.35em; border-spacing:0; font-size:.94em;
    border:1px solid var(--page-border); border-radius:var(--page-radius-lg,12px);
    font-variant-numeric:tabular-nums; background:var(--page-surface)
  }
  :where(th,td) { text-align:start; padding:.75em 1em }
  :where(th) { background:var(--page-muted-bg); font-size:.9em; font-weight:550; color:var(--page-text-2) }
  :where(tr:first-child th:first-child) { border-start-start-radius:var(--page-radius-lg,12px) }
  :where(tr:first-child th:last-child) { border-start-end-radius:var(--page-radius-lg,12px) }
  :where(tr + tr td,thead + tbody td) { border-top:1px solid var(--page-border) }
  :where(th:last-child:not(:only-child),td:last-child:not(:only-child)) { text-align:end }
  :where(tr:hover td) { background:color-mix(in srgb,var(--page-accent) 5%,transparent) }
  :where(button,select,input,textarea) { font:inherit; max-width:100%; color:inherit }
  :where(button,select,textarea,input:not([type=checkbox],[type=radio],[type=range],[type=color],[type=file],[type=image])) {
    border:1px solid var(--page-border-strong); border-radius:var(--page-radius,8px);
    background:var(--page-surface); padding:.48em .85em
  }
  :where(button,input[type=submit],input[type=button]) {
    background:var(--page-accent); border-color:transparent; color:var(--page-on-accent);
    font-size:.95em; font-weight:600; padding:.6em 1.1em; cursor:pointer
  }
  :where(button:enabled:hover) { filter:brightness(1.08) }
  :where(button:disabled) { opacity:.55; cursor:default }
  :where(output) { font-variant-numeric:tabular-nums; font-weight:600; margin-inline-start:.6em }
  :where(input[type=range],img,video,canvas,svg) { max-width:100% }
  :where(a) { color:var(--page-accent); text-underline-offset:.18em }
  :where(code,pre) { font: .9em/1.6 var(--page-font-mono,monospace) }
  :where(pre) { padding:1em; background:var(--page-code-bg); color:var(--page-code-text); overflow:auto; border-radius:var(--page-radius) }
  :where(summary) { cursor:pointer; font-weight:550 }
  :where(:focus-visible) { outline:2px solid var(--page-accent); outline-offset:3px }
}
`

export function pageDocumentDefaults(source: string): string {
  return /<(?:style|link)\b/iu.test(source) ? "" : DOCUMENT_STYLE
}
