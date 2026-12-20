"use client"
import type {ReactNode} from "react"
import {CardButton} from "./card"
import {handleSegmentKeyDown} from "./segmented-control"
import {cn} from "@/lib/utils"

/** A single-choice card group. Preview content is decorative, never interactive. */
export function RadioCards<T extends string>({value,onValueChange,options,ariaLabel,className}:{value:T;onValueChange:(value:T)=>void;options:readonly{value:T;label:ReactNode;preview?:ReactNode}[];ariaLabel:string;className?:string}){
  const focusValue=options.some(option=>option.value===value)?value:options[0]?.value
  return <div role="radiogroup" aria-label={ariaLabel} onKeyDown={handleSegmentKeyDown} data-slot="radio-cards" className={cn("grid gap-3",className)}>{options.map(option=><CardButton key={option.value} role="radio" aria-label={typeof option.label==='string'?option.label:undefined} aria-checked={option.value===value} tabIndex={option.value===focusValue?0:-1} data-segment="" onClick={()=>onValueChange(option.value)} className={option.value===value?"ring-2 ring-[var(--cv-accent)]":""}>
    {option.preview?<span aria-hidden="true" className="block">{option.preview}</span>:null}<span className="block text-platform-label">{option.label}</span>
  </CardButton>)}</div>
}
