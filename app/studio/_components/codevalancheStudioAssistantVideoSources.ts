import {
  CODEVALANCHE_STUDIO_ASSISTANT_IMAGE_MAX_URL_CHARACTERS,
  buildCodevalancheStudioYouTubeThumbnailProxyUrl,
  resolveCodevalancheStudioYouTubeVideoId,
} from "./codevalancheStudioAssistantMarkdownImage.ts"

/**
 * WHICH LINKS IN AN ANSWER ARE A VIDEO, AND WHERE THEY PLAY (owner, 14 Oct 2026).
 *
 * Assistant Markdown is untrusted model output, so a link is only ever drawn
 * as a player when it matches one of two doors EXACTLY, and the address the
 * browser is later handed is built here from the parts that matched -- never
 * the model's own string:
 *
 *  - a PLATFORM EMBED: nine providers, each through the one embed address the
 *    platform publishes for the purpose (a frame on the platform's own origin,
 *    which the Studio's `frame-src` lists and nothing broader). No raw video
 *    file is ever taken from a platform. A host must be one of the provider's
 *    own, spelled exactly: `youtube.com.evil.example` is nobody's video.
 *  - a DIRECT FILE: an http(s) address whose path ends in a video extension,
 *    played by the Studio's own `<video>` player. Addresses on this machine or
 *    its private network are not offered, so a click on "play" can never be
 *    made to talk to the local engine or a dev server.
 *
 * Nothing here touches the network. The card built from a result asks for
 * nothing until the person presses play (the only remote picture, YouTube's
 * still, goes through the image proxy like every other remote image).
 *
 * Everything else stays an ordinary link.
 */

export type CodevalancheStudioVideoEmbedProviderId =
  | "youtube"
  | "vimeo"
  | "x"
  | "facebook"
  | "instagram"
  | "tiktok"
  | "dailymotion"
  | "loom"
  | "streamable"

/**
 * The box a player gets in the conversation. `landscape` is 16:9; `portrait`
 * (TikTok, Instagram, a reel) and `post` (an X post, which has no fixed ratio)
 * are capped to a column about 400px wide so a tall embed does not take over
 * the answer.
 */
export type CodevalancheStudioVideoEmbedLayout = "landscape" | "portrait" | "post"

export type CodevalancheStudioVideoEmbed = {
  readonly provider: CodevalancheStudioVideoEmbedProviderId
  /** The platform's name as its own brand: never translated. */
  readonly providerName: string
  /** One value per video, stable across renders (the id, or the address the platform embeds). */
  readonly key: string
  /** The frame's `src`, on the provider's embed origin. */
  readonly embedUrl: string
  /** The video's page on the platform: what "Open on <platform>" opens. */
  readonly openUrl: string
  /** The still, as an image-proxy address; null where the platform has no stable address for one. */
  readonly thumbnailUrl: string | null
  readonly layout: CodevalancheStudioVideoEmbedLayout
}

export type CodevalancheStudioVideoFile = {
  /** The file's address, without a fragment. */
  readonly url: string
  /** The host, without `www.`: what the card says the video is on. */
  readonly host: string
  readonly fileName: string
}

export type CodevalancheStudioVideoLink =
  | { readonly kind: "embed"; readonly embed: CodevalancheStudioVideoEmbed }
  | { readonly kind: "file"; readonly file: CodevalancheStudioVideoFile }

type ProviderReading = {
  readonly key: string
  readonly embedUrl: string
  readonly openUrl: string
  readonly layout: CodevalancheStudioVideoEmbedLayout
  readonly thumbnailUrl?: string | null
}

type VideoEmbedProvider = {
  readonly id: CodevalancheStudioVideoEmbedProviderId
  readonly name: string
  /** Where its embeds are served: the origin `frame-src` must list. */
  readonly embedOrigin: string
  /** Every host a link to one of its videos may have, exactly. */
  readonly hosts: ReadonlySet<string>
  readonly read: (url: URL) => ProviderReading | null
}

const MAX_START_SECONDS = 359_999

function parseHttpUrl(href: unknown, options: { allowPort?: boolean } = {}): URL | null {
  if (typeof href !== "string" || href.length > CODEVALANCHE_STUDIO_ASSISTANT_IMAGE_MAX_URL_CHARACTERS) return null
  let url: URL
  try {
    url = new URL(href.trim())
  } catch {
    return null
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null
  if (url.username || url.password || !url.hostname) return null
  if (url.port && options.allowPort !== true) return null
  return url
}

/** `90`, `90s`, `1m30s`, `1h2m3s`: the ways a link says where a video starts. */
function parseTimestamp(value: string | null): number | null {
  if (!value) return null
  const text = value.trim().toLowerCase()
  let seconds: number
  if (/^\d{1,6}$/u.test(text)) {
    seconds = Number.parseInt(text, 10)
  } else {
    const parts = /^(?:(\d{1,3})h)?(?:(\d{1,4})m)?(?:(\d{1,6})s)?$/u.exec(text)
    if (!parts || (parts[1] === undefined && parts[2] === undefined && parts[3] === undefined)) return null
    seconds = Number(parts[1] ?? 0) * 3600 + Number(parts[2] ?? 0) * 60 + Number(parts[3] ?? 0)
  }
  return seconds > 0 && seconds <= MAX_START_SECONDS ? seconds : null
}

function readYouTubeStartSeconds(url: URL): number | null {
  const fromQuery = parseTimestamp(url.searchParams.get("start")) ?? parseTimestamp(url.searchParams.get("t"))
  if (fromQuery !== null) return fromQuery
  return url.hash.length > 1 ? parseTimestamp(new URLSearchParams(url.hash.slice(1)).get("t")) : null
}

const YOUTUBE_EMBED_ORIGIN = "https://www.youtube-nocookie.com"

const YOUTUBE: VideoEmbedProvider = {
  id: "youtube",
  name: "YouTube",
  embedOrigin: YOUTUBE_EMBED_ORIGIN,
  hosts: new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be", "youtube-nocookie.com", "www.youtube-nocookie.com"]),
  read(url) {
    // The id is read by the one YouTube reader (four link shapes, 11 characters).
    const id = resolveCodevalancheStudioYouTubeVideoId(url.href)
    if (!id) return null
    const start = readYouTubeStartSeconds(url)
    const parameters = ["autoplay=1", "rel=0", "playsinline=1", "modestbranding=1", ...(start ? [`start=${start}`] : [])]
    return {
      key: id,
      embedUrl: `${YOUTUBE_EMBED_ORIGIN}/embed/${id}?${parameters.join("&")}`,
      openUrl: `https://www.youtube.com/watch?v=${id}${start ? `&t=${start}s` : ""}`,
      layout: "landscape",
      thumbnailUrl: buildCodevalancheStudioYouTubeThumbnailProxyUrl(id),
    }
  },
}

const VIMEO_ID = "(\\d{5,12})"
const VIMEO_HASH = /^[A-Fa-f0-9]{8,12}$/u

const VIMEO: VideoEmbedProvider = {
  id: "vimeo",
  name: "Vimeo",
  embedOrigin: "https://player.vimeo.com",
  hosts: new Set(["vimeo.com", "www.vimeo.com", "player.vimeo.com"]),
  read(url) {
    let id: string | undefined
    let hash: string | undefined
    if (url.hostname === "player.vimeo.com") {
      id = new RegExp(`^/video/${VIMEO_ID}/?$`, "u").exec(url.pathname)?.[1]
      const fromQuery = url.searchParams.get("h")
      if (fromQuery && VIMEO_HASH.test(fromQuery)) hash = fromQuery
    } else {
      // vimeo.com/<id>, an unlisted video's vimeo.com/<id>/<hash>, a channel, group or album's own path.
      const own = new RegExp(`^/${VIMEO_ID}(?:/([A-Fa-f0-9]{8,12}))?/?$`, "u").exec(url.pathname)
      if (own) {
        id = own[1]
        hash = own[2]
      } else {
        id = new RegExp(`^/channels/[A-Za-z0-9_-]{1,60}/${VIMEO_ID}/?$`, "u").exec(url.pathname)?.[1]
          ?? new RegExp(`^/groups/[A-Za-z0-9_-]{1,60}/videos/${VIMEO_ID}/?$`, "u").exec(url.pathname)?.[1]
          ?? new RegExp(`^/album/\\d{1,12}/video/${VIMEO_ID}/?$`, "u").exec(url.pathname)?.[1]
      }
    }
    if (!id) return null
    return {
      key: hash ? `${id}/${hash}` : id,
      embedUrl: `https://player.vimeo.com/video/${id}?${hash ? `h=${hash}&` : ""}autoplay=1`,
      openUrl: `https://vimeo.com/${id}${hash ? `/${hash}` : ""}`,
      layout: "landscape",
    }
  },
}

const X: VideoEmbedProvider = {
  id: "x",
  name: "X",
  embedOrigin: "https://platform.twitter.com",
  hosts: new Set(["x.com", "www.x.com", "mobile.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"]),
  read(url) {
    // /<user>/status/<id>, the app's /i/web/status/<id>, and a post's own /video/1 or /photo/1.
    const match = /^\/(?:([A-Za-z0-9_]{1,15})|i\/web)\/status(?:es)?\/(\d{1,25})(?:\/(?:video|photo)\/\d{1,2})?\/?$/u.exec(url.pathname)
    if (!match) return null
    const id = match[2]!
    return {
      key: id,
      embedUrl: `https://platform.twitter.com/embed/Tweet.html?id=${id}&dnt=true`,
      openUrl: `https://x.com/${match[1] ?? "i"}/status/${id}`,
      layout: "post",
    }
  },
}

function withTrailingSlash(path: string): string {
  return path.endsWith("/") ? path : `${path}/`
}

const FACEBOOK: VideoEmbedProvider = {
  id: "facebook",
  name: "Facebook",
  embedOrigin: "https://www.facebook.com",
  hosts: new Set(["facebook.com", "www.facebook.com", "m.facebook.com", "web.facebook.com", "fb.watch"]),
  read(url) {
    let page: string
    let layout: CodevalancheStudioVideoEmbedLayout = "landscape"
    if (url.hostname === "fb.watch") {
      const code = /^\/([A-Za-z0-9_-]{4,40})\/?$/u.exec(url.pathname)?.[1]
      if (!code) return null
      page = `https://fb.watch/${code}/`
    } else {
      const v = url.searchParams.get("v")
      const videoId = v && /^\d{5,25}$/u.test(v) ? v : null
      if (/^\/watch(?:\/live)?\/?$/u.test(url.pathname) && videoId) {
        page = `https://www.facebook.com/watch/?v=${videoId}`
      } else if (url.pathname === "/video.php" && videoId) {
        page = `https://www.facebook.com/video.php?v=${videoId}`
      } else if (/^\/reel\/\d{5,25}\/?$/u.test(url.pathname)) {
        page = `https://www.facebook.com${withTrailingSlash(url.pathname)}`
        layout = "portrait"
      } else if (/^\/(?:[A-Za-z0-9.-]{1,100}\/)?videos\/(?:[^/]+\/)?\d{5,25}\/?$/u.test(url.pathname)) {
        page = `https://www.facebook.com${withTrailingSlash(url.pathname)}`
      } else if (/^\/share\/[vr]\/[A-Za-z0-9]{5,40}\/?$/u.test(url.pathname)) {
        page = `https://www.facebook.com${withTrailingSlash(url.pathname)}`
        if (url.pathname.startsWith("/share/r/")) layout = "portrait"
      } else {
        return null
      }
    }
    return {
      key: page,
      embedUrl: `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(page)}&show_text=false`,
      openUrl: page,
      layout,
    }
  },
}

const INSTAGRAM: VideoEmbedProvider = {
  id: "instagram",
  name: "Instagram",
  embedOrigin: "https://www.instagram.com",
  hosts: new Set(["instagram.com", "www.instagram.com"]),
  read(url) {
    // /p/<code>/, /reel/<code>/, optionally behind the author's name.
    const match = /^\/(?:[A-Za-z0-9._]{1,30}\/)?(p|reel|reels)\/([A-Za-z0-9_-]{5,30})\/?$/u.exec(url.pathname)
    if (!match) return null
    const kind = match[1] === "p" ? "p" : "reel"
    const code = match[2]!
    return {
      key: `${kind}/${code}`,
      embedUrl: `https://www.instagram.com/${kind}/${code}/embed`,
      openUrl: `https://www.instagram.com/${kind}/${code}/`,
      layout: "portrait",
    }
  },
}

const TIKTOK: VideoEmbedProvider = {
  id: "tiktok",
  name: "TikTok",
  embedOrigin: "https://www.tiktok.com",
  hosts: new Set(["tiktok.com", "www.tiktok.com", "m.tiktok.com"]),
  read(url) {
    const match = /^\/@([A-Za-z0-9._]{1,64})\/video\/(\d{15,25})\/?$/u.exec(url.pathname)
    if (!match) return null
    return {
      key: match[2]!,
      embedUrl: `https://www.tiktok.com/embed/v2/${match[2]}`,
      openUrl: `https://www.tiktok.com/@${match[1]}/video/${match[2]}`,
      layout: "portrait",
    }
  },
}

const DAILYMOTION: VideoEmbedProvider = {
  id: "dailymotion",
  name: "Dailymotion",
  embedOrigin: "https://www.dailymotion.com",
  hosts: new Set(["dailymotion.com", "www.dailymotion.com", "dai.ly"]),
  read(url) {
    const id = url.hostname === "dai.ly"
      ? /^\/([A-Za-z0-9]{5,12})\/?$/u.exec(url.pathname)?.[1]
      : /^\/(?:embed\/)?video\/([A-Za-z0-9]{5,12})(?:_[A-Za-z0-9_-]{1,120})?\/?$/u.exec(url.pathname)?.[1]
    if (!id) return null
    return {
      key: id,
      embedUrl: `https://www.dailymotion.com/embed/video/${id}?autoplay=1`,
      openUrl: `https://www.dailymotion.com/video/${id}`,
      layout: "landscape",
    }
  },
}

const LOOM: VideoEmbedProvider = {
  id: "loom",
  name: "Loom",
  embedOrigin: "https://www.loom.com",
  hosts: new Set(["loom.com", "www.loom.com"]),
  read(url) {
    const id = /^\/(?:share|embed)\/([A-Fa-f0-9]{32})\/?$/u.exec(url.pathname)?.[1]
    if (!id) return null
    return {
      key: id,
      embedUrl: `https://www.loom.com/embed/${id}?autoplay=1`,
      openUrl: `https://www.loom.com/share/${id}`,
      layout: "landscape",
    }
  },
}

/** Pages of streamable.com that look like a clip's five-letter code and are not one. */
const STREAMABLE_PAGES = new Set([
  "about", "login", "signup", "terms", "privacy", "pricing", "help", "faq", "upload", "tools", "abuse", "home", "contact", "careers", "blog",
])

const STREAMABLE: VideoEmbedProvider = {
  id: "streamable",
  name: "Streamable",
  embedOrigin: "https://streamable.com",
  hosts: new Set(["streamable.com", "www.streamable.com"]),
  read(url) {
    const match = /^\/(?:([eo])\/)?([a-z0-9]{4,10})\/?$/u.exec(url.pathname)
    if (!match) return null
    const code = match[2]!
    if (match[1] === undefined && STREAMABLE_PAGES.has(code)) return null
    return {
      key: code,
      embedUrl: `https://streamable.com/e/${code}?autoplay=1`,
      openUrl: `https://streamable.com/${code}`,
      layout: "landscape",
    }
  },
}

const VIDEO_EMBED_PROVIDERS: readonly VideoEmbedProvider[] = Object.freeze([
  YOUTUBE, VIMEO, X, FACEBOOK, INSTAGRAM, TIKTOK, DAILYMOTION, LOOM, STREAMABLE,
])

/**
 * The origins the Studio's `frame-src`/`child-src` list for players, in the
 * order `proxy.ts` writes them. A test holds the two together: a provider
 * cannot be added here without the policy naming its origin, nor the policy
 * widened without a provider that needs it.
 */
export const CODEVALANCHE_STUDIO_VIDEO_EMBED_ORIGINS: readonly string[] = Object.freeze(
  VIDEO_EMBED_PROVIDERS.map((provider) => provider.embedOrigin),
)

export function listCodevalancheStudioVideoEmbedProviders(): readonly { readonly id: CodevalancheStudioVideoEmbedProviderId; readonly name: string; readonly embedOrigin: string }[] {
  return VIDEO_EMBED_PROVIDERS.map(({ id, name, embedOrigin }) => ({ id, name, embedOrigin }))
}

/** The platform video a link names, or null when it names none exactly. */
export function resolveCodevalancheStudioVideoEmbed(href: unknown): CodevalancheStudioVideoEmbed | null {
  const url = parseHttpUrl(href)
  if (!url) return null
  const provider = VIDEO_EMBED_PROVIDERS.find((candidate) => candidate.hosts.has(url.hostname))
  if (!provider) return null
  const reading = provider.read(url)
  if (!reading) return null
  return {
    provider: provider.id,
    providerName: provider.name,
    key: reading.key,
    embedUrl: reading.embedUrl,
    openUrl: reading.openUrl,
    thumbnailUrl: reading.thumbnailUrl ?? null,
    layout: reading.layout,
  }
}

const VIDEO_FILE_EXTENSION = /\.(?:mp4|webm|ogv|ogg|mov|m4v)$/iu

/** `localhost`, a loopback or private-range IPv4 literal, or any IPv6 literal: this machine or its network. */
function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  if (host.startsWith("[") || host.includes(":")) return true
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host)
  if (!octets) return false
  const [a, b] = [Number(octets[1]), Number(octets[2])]
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

/** A video file at a public http(s) address, whose path (not its query) ends in a video extension. */
export function resolveCodevalancheStudioVideoFile(href: unknown): CodevalancheStudioVideoFile | null {
  const url = parseHttpUrl(href, { allowPort: true })
  if (!url || isLocalOrPrivateHost(url.hostname) || !VIDEO_FILE_EXTENSION.test(url.pathname)) return null
  url.hash = ""
  let fileName = url.pathname.split("/").filter(Boolean).pop() ?? ""
  try {
    fileName = decodeURIComponent(fileName)
  } catch {
    // An address that does not decode keeps its raw name.
  }
  const host = url.hostname.replace(/^www\./u, "")
  return { url: url.href, host, fileName: fileName || host }
}

/** What a link in an answer plays as, if anything: a platform's embed first, then a plain video file. */
export function resolveCodevalancheStudioVideoLink(href: unknown): CodevalancheStudioVideoLink | null {
  const embed = resolveCodevalancheStudioVideoEmbed(href)
  if (embed) return { kind: "embed", embed }
  const file = resolveCodevalancheStudioVideoFile(href)
  return file ? { kind: "file", file } : null
}
