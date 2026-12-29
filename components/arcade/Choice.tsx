import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

/** The app's dropdown inside Arcade. Keys and presses in the open list never reach the game under it. */
export function Choice<Value extends string | number>({ label, value, options, onChange, className }: {
  label: string
  value: Value
  options: readonly { value: Value; label: string }[]
  onChange: (value: Value) => void
  className?: string
}) {
  return <Select value={String(value)} onValueChange={raw => {
    const picked = options.find(option => String(option.value) === raw)
    if (picked) onChange(picked.value)
  }}>
    <SelectTrigger aria-label={label} className={className}><SelectValue/></SelectTrigger>
    <SelectContent data-arcade-list="" onKeyDown={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()}>
      {options.map(option => <SelectItem key={option.value} value={String(option.value)}>{option.label}</SelectItem>)}
    </SelectContent>
  </Select>
}
