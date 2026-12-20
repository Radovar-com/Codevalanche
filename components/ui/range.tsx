import type { ComponentProps } from 'react'

function Range(props: Omit<ComponentProps<'input'>, 'type'>) {
  return <input {...props} type="range" data-slot="range" />
}

export { Range }
