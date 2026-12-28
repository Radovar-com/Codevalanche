import { PAINTED_COLORS } from "@/lib/ui/painted-colors"
import type { Point } from "./studioBoard.ts"

export type Tool = "point" | "arrow" | "box" | "text"
export type MediaMark = { tool: Tool; start: Point; end: Point; text: string }

export function draw(ctx: CanvasRenderingContext2D, image: HTMLImageElement, marks: MediaMark[]) {
  const { width, height } = ctx.canvas
  ctx.clearRect(0, 0, width, height)
  ctx.drawImage(image, 0, 0, width, height)
  const weight = Math.max(2, Math.min(width, height) / 140)
  const style = getComputedStyle(ctx.canvas)
  ctx.strokeStyle = ctx.fillStyle = style.getPropertyValue("--cv-color-browser-danger-fallback").trim() || "crimson"
  ctx.lineWidth = weight
  ctx.lineCap = ctx.lineJoin = "round"
  ctx.font = "bold " + Math.round(7 * weight) + "px sans-serif"
  ctx.textAlign = "left"
  ctx.textBaseline = "top"
  let number = 0
  for (const { tool, start, end, text } of marks) {
    const dx = end.x - start.x, dy = end.y - start.y
    if (tool === "point") {
      const radius = 5 * weight
      const x = Math.max(radius, Math.min(end.x, width - radius))
      const y = Math.max(radius, Math.min(end.y, height - radius))
      ctx.save()
      ctx.beginPath()
      ctx.arc(x, y, radius, 0, Math.PI * 2)
      ctx.fillStyle = PAINTED_COLORS.inspectorPinWorking
      ctx.fill()
      ctx.fillStyle = PAINTED_COLORS.inspectorPinWorkingInk
      ctx.textAlign = "center"
      ctx.textBaseline = "middle"
      ctx.fillText(String(++number), x, y, radius * 1.65)
      ctx.restore()
    } else if (tool === "text") {
      const x = Math.max(0, Math.min(width - ctx.measureText(text).width - 2 * weight, end.x))
      const y = Math.max(0, Math.min(height - 9 * weight, end.y))
      ctx.save()
      ctx.fillStyle = "white"
      ctx.fillRect(x, y, ctx.measureText(text).width + 2 * weight, 9 * weight)
      ctx.restore()
      ctx.fillText(text, x + weight, y + weight, width - 2 * weight)
    } else if (tool === "box") {
      ctx.strokeRect(start.x, start.y, dx, dy)
    } else {
      const angle = Math.atan2(dy, dx)
      const size = Math.min(7 * weight, Math.hypot(dx, dy) * 0.5)
      ctx.beginPath()
      ctx.moveTo(start.x, start.y)
      ctx.lineTo(end.x, end.y)
      for (const offset of [-0.48, 0.48]) {
        ctx.moveTo(end.x, end.y)
        ctx.lineTo(end.x - size * Math.cos(angle + offset), end.y - size * Math.sin(angle + offset))
      }
      ctx.stroke()
    }
  }
}

export function pointNotes(marks: MediaMark[]) {
  return marks.filter(mark => mark.tool === "point")
    .map(({ text }, i) => text.trim() ? (i + 1) + ". " + text.trim() : "")
    .filter(Boolean)
}

// Photos travel as a single file. Keep the notes below the image, away from its pixels.
export function withPhotoNotes(canvas: HTMLCanvasElement, marks: MediaMark[]) {
  const notes = pointNotes(marks)
  if (!notes.length) return canvas
  const output = document.createElement("canvas")
  output.width = Math.max(320, canvas.width)
  const ctx = output.getContext("2d")
  if (!ctx) throw new Error()
  const size = Math.max(16, Math.round(output.width / 46))
  const font = size + "px sans-serif"
  ctx.font = font
  const lines: string[] = []
  for (const note of notes) {
    let line = ""
    for (const char of note) {
      if (ctx.measureText(line + char).width > output.width - 2 * size) {
        lines.push(line)
        line = ""
      }
      line += char
    }
    lines.push(line)
  }
  output.height = canvas.height + Math.ceil(size * (1 + lines.length * 1.5))
  ctx.drawImage(canvas, 0, 0)
  ctx.fillStyle = PAINTED_COLORS.pageBackgroundFallback
  ctx.fillRect(0, canvas.height, output.width, output.height - canvas.height)
  ctx.font = font
  ctx.textAlign = "left"
  ctx.fillStyle = PAINTED_COLORS.pageTextFallback
  lines.forEach((line, i) => ctx.fillText(line, size, canvas.height + size * (1.5 + i * 1.5)))
  return output
}
