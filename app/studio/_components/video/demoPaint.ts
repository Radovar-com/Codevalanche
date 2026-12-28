import { filmColors } from "../../../../lib/desktop/video/demoMotion.ts"
import { demoBackdrops, demoGeometry, demoMotion, focusPoint, titleOpacity, type DemoStyle } from "../../../../lib/desktop/video/demoMotion.ts"
import type { MixVariant } from "../../../../lib/desktop/video/model.ts"

export function paintDemo(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, video: HTMLVideoElement | VideoFrame, variant: MixVariant,
  style: DemoStyle & { captionsVisible?:boolean }, sourceMs: number, outputMs: number): void {
  const { width, height } = ctx.canvas
  const sw = "videoWidth" in video ? video.videoWidth : video.displayWidth
  const sh = "videoHeight" in video ? video.videoHeight : video.displayHeight
  if (!width || !height || !sw || !sh || ("readyState" in video && video.readyState < 2)) return
  const unit = Math.min(width, height) / 1080
  const motion = demoMotion(style, sourceMs)
  // A wide screen in portrait leaves room to show a readable detail below it.
  const portrait = height > width && sw / sh > 1.3
  const stacked = portrait && variant.mode === "fit"
  const focused = stacked && style.zoom && style.clicks.length > 0
  const title = stacked || outputMs < 2600 ? style.title.replace(/\s+/gu, " ").trim() : ""
  const intro = title && !stacked ? titleOpacity(Math.max(320, outputMs)) : 0
  const { frame, image } = demoGeometry(width, height, sw, sh, variant, motion, intro)
  if (stacked) {
    if (focused) {
      // The top strip is for orientation. The larger detail below makes
      // controls legible on a phone. Keep y >= 65% free for speech captions.
      const fit = Math.min(1, height * (style.captionsVisible ? .23 : .28) / frame.h)
      frame.w *= fit
      frame.h *= fit
      frame.x = (width-frame.w)/2
      frame.y = height*(style.captionsVisible ? .095 : .12)
      Object.assign(image,frame)
    } else {
      frame.y = (height-frame.h)/2
      Object.assign(image,frame)
    }
  }
  const radius = Math.min(16 * unit, frame.w * .03, frame.h * .03)
  ctx.save()
  try {
    ctx.resetTransform()
    ctx.globalAlpha = 1
    ctx.globalCompositeOperation = "source-over"
    const bg = ctx.createLinearGradient(0, 0, width * .8, height)
    const palette=demoBackdrops[style.background??"Slate"]
    bg.addColorStop(0, palette[0])
    bg.addColorStop(.52, palette[1])
    bg.addColorStop(1, palette[2])
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, width, height)

    if (title) {
      const opacity = stacked ? 1 : titleOpacity(Math.max(240, outputMs))
      const anchor = stacked ? frame.y * .56 : Math.min(frame.y / 2, height * .32)
      ctx.globalAlpha = opacity
      ctx.fillStyle = filmColors.title
      ctx.textAlign = "center"
      ctx.textBaseline = "middle"
      ctx.direction = /^[^\p{L}]*[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(title) ? "rtl" : "ltr"
      ctx.font = '600 ' + 53 * unit + 'px "Segoe UI", sans-serif'
      const limit = width * .86
      const ratio = Math.min(1, limit / Math.max(1, ctx.measureText(title).width))
      if (ratio < 1) ctx.font = '600 ' + Math.max(28, 53 * ratio) * unit + 'px "Segoe UI", sans-serif'
      ctx.fillText(title, width / 2, anchor + 12 * unit * (1 - opacity), limit)
      ctx.globalAlpha = 1
    }

    const border = new Path2D()
    border.roundRect(frame.x, frame.y, frame.w, frame.h, radius)
    ctx.save()
    try {
      ctx.clip(border)
      ctx.drawImage(video, image.x, image.y, image.w, image.h)
      const cx = image.x + motion.x * image.w, cy = image.y + motion.y * image.h
      let lens = 0
      if (!stacked && variant.mode === "fit" && motion.zoom > 1) {
        const strength = (motion.zoom - 1) / .45
        lens = Math.min(unit * 168, frame.w * .29, frame.h * .29) * (.8 + .2 * strength)
        const aperture = new Path2D()
        aperture.arc(cx, cy, lens, 0, Math.PI * 2)
        ctx.save()
        try {
          ctx.clip(aperture)
          const r = lens / motion.zoom
          ctx.drawImage(video, (cx - image.x - r) * sw / image.w, (cy - image.y - r) * sh / image.h,
            2 * r * sw / image.w, 2 * r * sh / image.h, cx - lens, cy - lens, 2 * lens, 2 * lens)
        } finally { ctx.restore() }
        ctx.globalAlpha = .65 * strength
        ctx.strokeStyle = filmColors.halo
        ctx.lineWidth = 2 * unit
        ctx.stroke(aperture)
      }

      for (const { x, y, progress } of motion.waves) {
        let px = image.x + x * image.w, py = image.y + y * image.h
        if (lens && Math.hypot(px - cx, py - cy) * motion.zoom < lens) {
          px = cx + (px - cx) * motion.zoom
          py = cy + (py - cy) * motion.zoom
        }
        const ripple = new Path2D()
        ripple.arc(px, py, unit * (9 + 45 * (1 - (1 - progress) ** 2)), 0, Math.PI * 2)
        ctx.globalAlpha = (1 - progress) ** 2
        ctx.lineWidth = unit * 7
        ctx.strokeStyle = "rgba(4,39,45,.75)"
        ctx.stroke(ripple)
        ctx.lineWidth = unit * 3.5
        ctx.strokeStyle = filmColors.accent
        ctx.stroke(ripple)
      }
    } finally { ctx.restore() }
    ctx.lineWidth = 1.5 * unit
    ctx.strokeStyle = "rgba(232,246,255,.36)"
    ctx.stroke(border)
    if (focused) {
      const cursor = focusPoint(style,sourceMs)
      const w = width - unit * 64, x = (width-w)/2
      const y = frame.y+frame.h+unit*38, h = height*(style.captionsVisible ? .636 : .838)-y
      const cropW = Math.min(sh*w/h,sw/(2.35 + (motion.zoom-1)*1.25)), cropH = cropW*h/w
      const left = Math.max(0, Math.min(sw-cropW,cursor.x*sw-cropW/2))
      const top = Math.max(0, Math.min(sh-cropH,cursor.y*sh-cropH/2))
      const detail = new Path2D()
      detail.roundRect(x, y, w, h, radius)
      ctx.save()
      ctx.clip(detail)
      ctx.drawImage(video,left,top,cropW,cropH,x,y,w,h)
      for (const wave of motion.waves) {
        const px=x+(wave.x*sw-left)*w/cropW, py=y+(wave.y*sh-top)*h/cropH
        ctx.globalAlpha=1-wave.progress
        ctx.strokeStyle=filmColors.pointer
        ctx.lineWidth=5*unit
        ctx.beginPath()
        ctx.arc(px,py,unit*(10+38*wave.progress),0,Math.PI*2)
        ctx.stroke()
      }
      ctx.restore()
      ctx.lineWidth=unit*2.5
      ctx.strokeStyle=filmColors.accent
      ctx.stroke(detail)
      ctx.strokeRect(frame.x+left*frame.w/sw,frame.y+top*frame.h/sh,cropW*frame.w/sw,cropH*frame.h/sh)
    }
  } finally { ctx.restore() }
}
