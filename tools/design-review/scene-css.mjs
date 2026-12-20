export const sceneCss=`
html,body{margin:0;min-height:100%;font-family:var(--brand-font-family);background:var(--ui-bg-page);color:var(--ui-text-primary)}
.review-product-stage{min-height:580px;display:flex;flex-direction:column;padding:0 0 18px;background:var(--codevalanche-studio-panel-bg,var(--ui-bg-surface));}
.review-context{height:52px;padding:0 24px;display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--ui-border-subtle);font-size:12px;color:var(--ui-text-muted)}
.review-context span:first-child{font-weight:600;color:var(--ui-text-primary)}
.review-transcript{max-width:680px;width:calc(100% - 48px);margin:34px auto 30px;flex:1;font-size:14px;line-height:1.6}
.review-user-prompt{margin:0 0 26px auto;max-width:85%;padding:12px 16px;background:var(--ui-bg-surface-2);border-radius:14px;font-size:13px}
.review-agent-context strong{font-size:14px;font-weight:600}.review-agent-context p{margin:8px 0;color:var(--ui-text-secondary);font-size:13px;max-width:60ch}
.review-composer-host{min-width:0}.review-receipt{min-height:32px;font-size:11px;color:var(--ui-text-muted);max-width:680px;margin:10px auto 0;padding:0 12px}
[data-review-selected]{outline:2px solid #138278!important;outline-offset:3px}
html[data-review-reduce=true] *,html[data-review-reduce=true] *::before,html[data-review-reduce=true] *::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}
@media(max-width:650px){.review-context{padding:0 16px}.review-transcript{width:calc(100% - 32px);margin-top:24px}}
`;