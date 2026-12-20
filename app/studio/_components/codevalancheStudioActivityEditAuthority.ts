const cancellations = new WeakMap<object, () => void>()

/** A focused editor registers its own cancel before overlay focus-return blur. */
export function registerCodevalancheActivityEditCancel(target: object, cancel: () => void): () => void {
  cancellations.set(target, cancel)
  return () => { if (cancellations.get(target) === cancel) cancellations.delete(target) }
}

export function cancelCodevalancheActivityEdit(target: unknown): void {
  if (target && typeof target === 'object') cancellations.get(target)?.()
}
