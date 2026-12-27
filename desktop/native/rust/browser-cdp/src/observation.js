(() => {
  const elements=[];
  function visit(root){for(const el of root.querySelectorAll('*')){elements.push(el);if(el.shadowRoot)visit(el.shadowRoot);}}
  visit(document.body);
  const controls=elements.filter(el=>{
    const style=getComputedStyle(el),parentPointer=el.parentElement&&getComputedStyle(el.parentElement).cursor==='pointer';
    return el.getClientRects().length>0&&style.display!=='none'&&style.visibility!=='hidden'&&style.opacity!=='0'&&
      (el.matches("button,a,input,textarea,select,[role='button'],[contenteditable='true'],[onclick],[tabindex]:not([tabindex='-1'])")||(style.cursor==='pointer'&&!parentPointer));
  }).slice(0,40).map((el,index)=>{
    const id=el.id?`#${CSS.escape(el.id)}`:'',testId=el.getAttribute('data-testid'),ariaLabel=el.getAttribute('aria-label'),placeholder=el.getAttribute('placeholder');
    function cssPath(target){const parts=[];let current=target;while(current&&current!==document.body){const name=current.tagName.toLowerCase(),siblings=current.parentElement?[...current.parentElement.children].filter(e=>e.tagName===current.tagName):[current];parts.unshift(`${name}:nth-of-type(${siblings.indexOf(current)+1})`);current=current.parentElement;}return `body > ${parts.join(' > ')}`;}
    return {index,tagName:el.tagName.toLowerCase(),role:el.getAttribute('role'),text:(el.innerText||el.textContent||ariaLabel||placeholder||'').replace(/\s+/g,' ').trim().slice(0,120),selector:testId?`[data-testid="${testId.replace(/["\\]/g,'\\$&')}"]`:id||cssPath(el),ariaLabel,placeholder};
  });
  return {url:location.href,title:document.title,visibleText:document.body.innerText,interactiveElements:controls};
})()
