/** Round selection indicator for a row that owns the radio role and interaction. */
export function RadioIndicator({ checked, className }: { checked: boolean; className?: string }) {
  return <span aria-hidden="true" data-slot="radio-indicator" data-checked={checked ? "" : undefined} className={className} />
}
