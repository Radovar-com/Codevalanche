import type { GameSpec } from "../contracts/v1.ts"
import type { CraftedCampaign } from "../contracts/v2.ts"

type Style = Pick<GameSpec,"avatar"|"theme"|"colors">

// All shapes are local. Only validated hex colors can become SVG attributes.
// Imported strings are never treated as image sources, markup or path data.
const svg = (body:string, view = "0 0 64 64") => "data:image/svg+xml;charset=utf-8," +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="' + view + '" preserveAspectRatio="xMidYMid slice">' + body + '</svg>')

const inks = ["#08172d","#fff","#ff677c"] as const
const [ink, paper, danger] = inks
function portrait(g:Style) {
  const cat = g.avatar === "cat", bot = g.avatar === "robot"
  const coat = bot ? g.colors[1] : cat ? "#ffe9ca" : "#ff9153"
  const head = bot
    ? '<path d="M32 17V8M8 28v13m48-13v13" stroke-width="5"/><circle cx="32" cy="7" r="4" fill="' + g.colors[2] + '"/><rect x="7" y="13" width="50" height="41" rx="14"/>'
    : '<path d="M8 31Q6 16 11 6L25 16Q32 14 39 16L53 6Q58 16 56 31Q62 54 32 57Q2 54 8 31Z"/>'
  const details = bot
    ? '<rect x="13" y="21" width="38" height="25" rx="9" fill="' + ink + '"/>'
    : '<path d="M12 14L21 20L13 23ZM52 14L43 20L51 23Z" fill="#ec7484"/><path d="M10 37Q22 35 32 44Q42 35 54 37Q51 54 32 54Q13 54 10 37" fill="#fff"/>' +
      (cat ? '<path d="M27 17l2 8 3-9 3 8 2-7" fill="#e69f6b"/><path d="M14 40L3 38m11 5L4 46m46-6 11-2m-11 5 10 3" stroke="' + ink + '" stroke-width="2"/>' : "")
  const eyes = [22,42].map(x => '<ellipse cx="' + x + '" cy="32" rx="3.6" ry="5.6" fill="' + (bot ? g.colors[1] : ink) + '"/><circle cx="' + (x-1) + '" cy="30" r="1.4" fill="white"/>').join("")
  return `<ellipse cx="32" cy="57" rx="19" ry="4" opacity=".34"/><g stroke="${ink}" stroke-width="3" stroke-linejoin="round" fill="${coat}">${head}</g>${details}${eyes}
    <path d="M28 40q4 5 8 0" fill="none" stroke="${bot ? paper : ink}" stroke-width="2.7" stroke-linecap="round"/>`
}

const gem = (color:string) => `<path d="M32 3L40 21L60 24L45 38L49 58L32 48L15 58L19 38L4 24L24 21Z" stroke="${ink}" stroke-width="5" stroke-linejoin="round" fill="${color}"/>
  <path d="M32 10L32 34L14 26L26 25Z" fill="#fff" opacity=".63"/>
  <path d="M33 35L51 27L42 37L44 50Z" opacity=".16"/>`

function landscape(g:Style) {
  const [base,a,b] = g.colors
  const sky = Array.from({length:44}, (_,i) => `<circle cx="${i*97%403}" cy="${(i*i*31+29)%351}" r="${i%3+1}" opacity="${.1+(i%5)*.11}" fill="${paper}"/>`).join("")
  const scenery = g.theme === "space"
    ? `<g transform="translate(316 102) rotate(-23)"><circle r="50" fill="${a}"/><path d="M-47 -15Q-149 9 0 12T47 -15" fill="none" stroke="${b}" stroke-width="7"/><path d="M-32 37Q25 23 25 -43A50 50 0 0 1 -32 37" fill="${ink}" opacity=".28"/></g>`
    : g.theme === "forest"
      ? `<circle cx="303" cy="95" r="47" fill="${b}"/><path d="M0 245L97 118L168 209L215 143L400 234V400H0Z" fill="${a}" opacity=".45"/>
        ${Array.from({length:16}, (_,i)=>`<path d="M0 0L-26 71L-14 66L-39 121L-8 113V168H8V113L39 121L14 66L26 71Z" transform="translate(${i*28} ${151+i*49%92})" fill="${ink}" opacity=".75"/>`).join("")}`
      : `<path d="M40 0L-65 325L123 0M220 0L42 400L315 0" fill="${a}" opacity=".32"/>${[55,95,156,217,261,321].map((x,i)=>`<circle fill="none" cx="${x}" cy="${72+(i*71)%217}" r="${i*3+5}" stroke="${a}" stroke-width="3"/>`).join("")}
        <path d="M0 213Q118 330 239 274T400 237V400H0" fill="${a}" opacity=".48"/>`
  return `<defs><linearGradient id="sky" x2="0" y2="1"><stop stop-color="${a}"/><stop offset="1" stop-color="${base}"/></linearGradient></defs>
    <path d="M0 0H400V400H0Z" fill="${base}"/><path d="M0 0H400V400H0Z" fill="url(#sky)" opacity=".34"/>${sky}${scenery}
    <path d="M0 294Q97 231 204 294T400 248V400H0Z" fill="${ink}" opacity=".65"/>`
}

export function paint(g:Style) {
  const [,a,b] = g.colors
  const backdrop = landscape(g)
  const avatar = portrait(g)
  return {
    version:1 as const,
    cover:svg(backdrop + `<g transform="translate(112 69) scale(2.9)">${avatar}</g><g transform="translate(61 114) scale(.8)">${gem(b)}</g><g transform="translate(292 192) scale(.9)">${gem(b)}</g>`, "0 50 400 225"),
    background:svg(backdrop + '<rect width="400" height="400" fill="#050c21" opacity=".42"/>',"0 0 400 400"),
    avatar:svg(avatar),
    wall:svg(`<path d="M3 19L13 8H51L61 19V48L52 58H12L3 48Z" fill="${ink}" stroke="${a}" stroke-width="2"/><path d="M5 19L15 9H49L59 19V44L48 51H16L5 44Z" opacity=".42" fill="${a}"/><path d="M9 19L20 12H48L44 18H21L9 25Z" fill="#fff" opacity=".42"/>`),
    star:svg(gem(b)),
    door:svg(`<path d="M10 56V28A22 22 0 0 1 54 28V56Z" fill="${ink}" stroke="${b}" stroke-width="5"/><path d="M20 53V28A12 12 0 0 1 44 28V53" fill="${a}" opacity=".8"/><path d="M26 35L33 28L40 35M33 28V44" fill="none" stroke="${ink}" stroke-width="4"/>`),
    spike:svg(`<path d="M7 56L13 17L22 33L32 6L43 33L53 17L57 56Z" stroke="${ink}" stroke-width="4" fill="${danger}"/><path d="M30 28H35V41H30ZM30 45H35V50H30Z" fill="${paper}"/>`),
    sentry:svg(`<path d="M32 3L49 8L59 24L56 44L42 58H22L8 44L5 24L15 8Z" fill="${danger}" stroke="${ink}" stroke-width="4"/><path d="M10 31Q32 7 54 31Q32 55 10 31" fill="${ink}"/><circle cx="32" cy="31" r="8" fill="white"/>`),
  }
}

export function paintV2(game:CraftedCampaign) {
  const [,accent,star]=game.colors
  const halo=(fill:string)=>`<circle cx="32" cy="32" r="26" fill="${ink}" stroke="${fill}" stroke-width="4"/>`
  const plate=(on:boolean)=>svg(`<rect x="4" y="29" width="56" height="27" rx="8" fill="${ink}"/><rect x="8" y="${on?32:17}" width="48" height="${on?12:25}" rx="7" stroke="${ink}" stroke-width="4" fill="${on?accent:star}"/><path d="M17 49h30" fill="none" stroke="${on?accent:paper}" stroke-width="3"/>`)
  const gate=(on:boolean)=>svg(`<path d="M7 59V9H57V59" fill="none" stroke="${ink}" stroke-width="11"/><path d="M7 59V9H57V59" fill="none" stroke="${on?accent:star}" stroke-width="5"/>${on?'<path d="M18 33l10 10 18-21" fill="none" stroke="'+accent+'" stroke-width="5"/>':'<rect x="11" y="12" width="42" height="47" fill="'+ink+'"/><path d="M21 13v46M32 13v46M43 13v46" stroke="'+star+'" stroke-width="5"/>'}`)
  return {
    ...paint(game),
    version:2 as const,
    box:svg(`<rect x="3" y="3" width="58" height="58" rx="9" fill="#ca7451" stroke="${ink}" stroke-width="5"/><path d="M12 12L52 52M12 52L52 12" stroke="${ink}" stroke-width="11"/><path d="M12 12L52 52M12 52L52 12" stroke="#ffe0a2" stroke-width="5"/><rect x="10" y="10" width="44" height="44" rx="3" fill="none" stroke="#ffe0a2" stroke-width="4"/>`),
    portal:svg(halo(accent)+`<path d="M40 14C20 6 8 35 23 47S56 44 49 29 24 20 27 33Q29 40 36 34" fill="none" stroke="${accent}" stroke-width="5" stroke-linecap="round"/>`),
    switchOff:plate(false),switchOn:plate(true),barrier:gate(false),barrierOpen:gate(true),
  }
}
