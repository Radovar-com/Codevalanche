// Retry-After is an HTTP-date or non-negative integer seconds (RFC9110 10.2.3).
// This hint can delay an operation; it never grants identity or confirms delivery.
const MAX_DELAY = Number.MAX_SAFE_INTEGER
/** Longest server delay the activity queue honours; larger hints are capped (jitter still added). */
export const MAX_HONOURED_ACCOUNT_RETRY_AFTER_MS = 3_600_000
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
export function parseAccountRetryAfter(value: string | null, nowMs: number = Date.now()): number | undefined {
  if (typeof value !== 'string' || value.length > 128 || !Number.isFinite(nowMs)) return undefined
  const text = value.trim()
  if (!text) return undefined
  if (/^\d+$/.test(text)) return Math.min(MAX_DELAY, Number(text) * 1000)
  let day: number, month: number, year: number, hour: number, minute: number, second: number
  const standard = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) ([A-Za-z]{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(text)
  const obsolete = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Za-z]{3})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(text)
  const asctime = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([A-Za-z]{3}) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(text)
  if (standard || obsolete) {
    const match = (standard ?? obsolete)!
    day=Number(match[1]);month=MONTHS.indexOf(match[2]);year=Number(match[3]);hour=Number(match[4]);minute=Number(match[5]);second=Number(match[6])
    if (obsolete) { const currentYear=new Date(nowMs).getUTCFullYear(); if(!Number.isFinite(currentYear))return undefined; year=Math.floor(currentYear/100)*100+year;if(year>currentYear+50)year-=100 }
  } else if (asctime) {
    month=MONTHS.indexOf(asctime[1]);day=Number(asctime[2]);hour=Number(asctime[3]);minute=Number(asctime[4]);second=Number(asctime[5]);year=Number(asctime[6])
  } else return undefined
  if(month<0||day<1||day>31||hour>23||minute>59||second>60)return undefined
  const date=new Date(0);date.setUTCFullYear(year,month,day);date.setUTCHours(hour,minute,Math.min(second,59),0)
  if(date.getUTCFullYear()!==year||date.getUTCMonth()!==month||date.getUTCDate()!==day)return undefined
  const at=date.getTime()+(second===60?1000:0)
  return Number.isFinite(at)?Math.min(MAX_DELAY,Math.max(0,at-nowMs)):undefined
}

/** Only existing known operation errors with backpressure can publish a hint. */
export function withAccountRetryAfter(headers: Record<string,string>, error: unknown): Record<string,string> {
  try {
    const detail=error as {status?:unknown;retryAfterMs?:unknown}|null
    if(!detail||typeof detail.status!=='number'||![429,503].includes(detail.status)||typeof detail.retryAfterMs!=='number'||!Number.isFinite(detail.retryAfterMs)||detail.retryAfterMs<0)return headers
    return {...headers,'retry-after':String(Math.ceil(Math.min(MAX_DELAY,detail.retryAfterMs)/1000))}
  } catch { return headers }
}
