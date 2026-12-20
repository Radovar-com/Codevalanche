const cached = new Map<string, { at: number; value: unknown }>()
let epoch = 0

export function invalidateCodevalancheLocalAiStatusReadCache(): void {
  epoch += 1
  cached.clear()
}
