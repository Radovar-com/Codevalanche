import type { ComponentProps } from 'react'

function Checkbox(props: Omit<ComponentProps<'input'>, 'type'>) {
  return <input {...props} type="checkbox" data-slot="checkbox" />
}

/** The same face for composite controls where the entire row owns selection. */
function CheckboxIndicator({ checked, className }: { checked: boolean; className?: string }) {
  return <span aria-hidden="true" data-slot="checkbox-indicator" data-checked={checked ? "" : undefined} className={className} />
}

export { Checkbox, CheckboxIndicator }
