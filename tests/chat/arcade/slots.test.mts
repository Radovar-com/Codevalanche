import { test } from "node:test"
import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
import {arcadeIds} from "../../../components/arcade/api.ts"
import {createGameSlot, type ArcadeStorage} from "../../../components/arcade/storage.ts"

function memory(){
  const data = new Map<string,string>()
  const port: ArcadeStorage = {
    getItem:key=>data.get(key)??null,
    setItem:(key,raw)=>{data.set(key,raw)},
    removeItem:key=>{data.delete(key)}
  }
  return {port,data}
}
test("Slots · V1 storage keys and bytes across all twelve games and profiles",()=>{
  const {port,data}=memory()
  for (const id of arcadeIds) {
    const raw=readFileSync(new URL("./fixtures/arcade-v1/"+id+".json",import.meta.url),"utf8").trim()
    const slot=createGameSlot(port,"A / B",id)
    const legacy="cv.arcade.v1.A%20%2F%20B."+id+(id==="bloomfall"?".v1":"")
    assert.equal(slot.key,legacy)
    assert.deepEqual(Object.keys(slot.saves).sort(),["read","write"])
    assert.equal(slot.saves.read(),null)
    slot.saves.write(raw)
    assert.equal(data.get(legacy),raw)
    assert.equal(createGameSlot(port,"A / B",id).saves.read(),raw)
    assert.equal(createGameSlot(port,"A %2F B",id).saves.read(),null)
    assert.equal(slot.status(),null)
  }
  assert.equal(data.size,12)
})

test("Slots · a window with old data cannot replace a newer snapshot, even after deletion",async()=>{
  for (const fresh of ["{}",null]) {
    const {port,data}=memory()
    const old=createGameSlot(port,"demo","poles")
    old.saves.read()
    old.saves.write('{"level":1}')
    if (fresh === null) port.removeItem(old.key)
    else port.setItem(old.key,fresh)
    let changed=0
    const off=old.subscribe(()=>{changed++})
    assert.throws(()=>old.saves.write('{"level":2}'),/changed/)
    assert.equal(port.getItem(old.key),fresh)
    await Promise.resolve()
    off()
    assert.equal(changed,1)
    assert.equal(createGameSlot(port,"demo","poles").saves.read(),fresh)
    assert.equal(data.size,Number(fresh !== null))
  }
})

test("Slots · unreadable, malformed, oversized and future saves are never overwritten by fallback play",()=>{
  for(const id of arcadeIds){
    const {port}=memory()
    const key=createGameSlot(port,"abc",id).key
    for (const raw of ["bad","null","[]"," ".repeat(262145),'{"v":2}','{"version":2}','{"version":"post-2"}']){
      port.setItem(key,raw)
      const slot=createGameSlot(port,"abc",id)
      assert.throws(()=>slot.saves.read(),/version/)
      assert.throws(()=>slot.saves.write("{}"))
      assert.equal(port.getItem(key),raw)
    }
    const swamped=createGameSlot({...port,getItem(){throw Error("denied")}},"abc",id)
    assert.throws(()=>swamped.saves.read(),/unavailable/)
    assert.throws(()=>swamped.saves.write("{}"))
    assert.equal(port.getItem(key),'{"version":"post-2"}')
    assert.throws(()=>createGameSlot(port,"",id).saves.read(),/unavailable/)
    assert.throws(()=>createGameSlot(undefined,"abc",id).saves.read(),/unavailable/)
  }
})
test("Slots · failed writes and write-before-read fail closed",()=>{
  const {port,data}=memory()
  assert.throws(()=>createGameSlot(port,"guest","merge").saves.write("{}"))
  const slot = createGameSlot({...port,setItem(){throw Error("quota")}},"guest","merge")
  slot.saves.read()
  assert.throws(()=>slot.saves.write("{}"))
  assert.equal(slot.status(),"unavailable")
  assert.equal(data.size,0)
})
