type Rect = Readonly<{left:number;right:number;top:number;bottom:number}>

/** Fixed viewport coordinates: prefers opening beside the Activity panel when room permits, otherwise aligns below/above. */
export function positionCodevalancheStudioDiffStatsPopover(input: {
  anchor: Rect
  contentSize: Readonly<{width:number;height:number}>
  viewport: Readonly<{width:number;height:number}>
  direction: 'ltr' | 'rtl'
  panelRect?: Rect | null
}): {left:number;top:number;width:number;maxHeight:number} {
  const margin=8, gap=8
  const width=Math.min(input.contentSize.width,Math.max(0,input.viewport.width-margin*2))
  const availableHeight=Math.max(0,input.viewport.height-margin*2)
  if(input.panelRect) {
    const sideLeft=input.direction==='rtl'?input.panelRect.right+gap:input.panelRect.left-gap-width
    const fitsSide=input.direction==='rtl'
      ? sideLeft+width<=input.viewport.width-margin
      : sideLeft>=margin
    if(fitsSide) {
      const height=Math.min(input.contentSize.height,availableHeight)
      return {
        left:Math.round(sideLeft),
        top:Math.max(margin,Math.min(Math.round(input.anchor.top),input.viewport.height-margin-height)),
        width,
        maxHeight:availableHeight,
      }
    }
  }
  const below=Math.max(0,Math.min(availableHeight,input.viewport.height-margin-input.anchor.bottom-gap))
  const above=Math.max(0,Math.min(availableHeight,input.anchor.top-gap-margin))
  const placeBelow=input.contentSize.height<=below || (input.contentSize.height>above && below>=above)
  const maxHeight=placeBelow?below:above
  const height=Math.min(input.contentSize.height,maxHeight)
  const preferredLeft=input.direction==='rtl'?input.anchor.left:input.anchor.right-width
  return {
    left:Math.max(margin,Math.min(preferredLeft,input.viewport.width-margin-width)),
    top:Math.max(margin,Math.min(placeBelow?input.anchor.bottom+gap:input.anchor.top-gap-height,input.viewport.height-margin-height)),
    width,maxHeight,
  }
}
