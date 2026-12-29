import { Button } from "@/components/ui/button"
import { useState, useEffect, useRef } from "react"
import type { ArcadeTranslator } from "../i18n.ts"
import { order, cover } from "../catalog"
import type { ArcadeTitleId } from "../api.ts"
import type { ArcadePack } from "./index.ts"
import { Icon } from "../Icon"
import s from "../Arcade.module.css"

export function Packs({t,names,play,pack,available,changed}:{t:ArcadeTranslator;names:Record<ArcadeTitleId,string>;play:(id:ArcadeTitleId)=>void;pack:ArcadePack;available:boolean;changed:()=>void}){
  const [installed,setInstalled]=useState<boolean|null>(null)
  const [task,setTask]=useState<"idle"|"working"|"failed"|"offline">("idle")
  const busy=task==="working"
  const ctl=useRef<AbortController|null>(null)
  useEffect(()=>{
    let live=true
    void pack.installed().then(ok=>{if(live)setInstalled(ok)}).catch(()=>{if(live)setTask("failed")})
    return ()=>{live=false;ctl.current?.abort()}
  },[pack])
  async function toggle(){
    if(busy||installed===null)return
    const request=new AbortController()
    ctl.current=request;setTask("working")
    try{
      if(installed)await pack.remove()
      else await pack.install(request.signal)
      if(!request.signal.aborted){setInstalled(await pack.installed());changed()}
      setTask("idle")
    }catch{setTask(request.signal.aborted?"idle":!installed&&!navigator.onLine?"offline":"failed")}
  }
  return <div className={s.packPage}>
    <h2>{t("arcade.pack.device")}</h2>
    <p>{t("arcade.pack.summary")}</p>
    <div className={s.onDevice}>
      {order.map(id=><Button variant="native" size="unstyled" type="button" key={id} onClick={()=>play(id)} aria-label={t("arcade.play")+" · "+names[id]}>
        <img src={cover(id)} alt=""/><span>{names[id]}</span><Icon name="play"/>
      </Button>)}
    </div>
    <h2 className={s.optionalTitle}>{t("arcade.pack.optional")}</h2>
    <div className={s.packCard}>
      <img src={cover("poles")} alt=""/>
      <div><h3>{t("arcade.pack.title")}</h3>
        <p>{t("arcade.pack.all")} · {new Intl.NumberFormat(t.formattingLocale,{style:"unit",unit:"kilobyte",maximumFractionDigits:0}).format(pack.bytes/1000)}</p>
        <p>{installed?t("arcade.pack.installed"):available?t("arcade.pack.available"):t("arcade.pack.noSource")}</p>
      </div>
      {(installed||available)&&<Button variant="native" size="unstyled" type="button" className={s.secondary} disabled={installed===null||(busy&&installed)} onClick={()=>busy?ctl.current?.abort():void toggle()}>
        <Icon name={installed?"x":"download"}/>{busy?(installed?t("arcade.pack.removing"):t("arcade.cancel")):installed?t("arcade.pack.remove"):t("arcade.pack.download")}
      </Button>}
    </div>
    {(task==="failed"||task==="offline")&&<p role="alert">{task==="offline"?t("arcade.pack.offline"):t("arcade.pack.error")}</p>}
  </div>
}
