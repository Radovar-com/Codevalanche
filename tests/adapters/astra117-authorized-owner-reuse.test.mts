import assert from "node:assert/strict"
import test from "node:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { requestAgentTurnJournal, readAgentTurnJournalResult } from "../../lib/desktop/agentTurnJournal.ts"
import { currentAgentTurnOwnerBirth } from "../../lib/desktop/agentTurnJournalCustody.ts"
import { observeAgentTurnGuardianCustody } from "../../lib/desktop/agentTurnGuardianCustody.ts"
import { resolveCodevalancheKernelHostPath } from "../../lib/desktop/codevalancheKernelHostPath.ts"
import { disposeAllKernelHosts, requestFromKernelHost } from "../../lib/desktop/codevalancheNativeKernelHostPool.ts"
import { astra117SupervisorExecutable } from "../_helpers/astra117NativeTestPaths.mts"

for (const ownerBirthChanged of [false, true]) test(ownerBirthChanged
  ? "restart after durable authorization still recognizes a reused logical owner PID"
  : "an authorized closed writer does not retire its physically live logical owner",
{skip:process.platform !== "linux",timeout:20_000},async t=>{
  const executablePath=resolveCodevalancheKernelHostPath({env:process.env})
  assert.ok(executablePath,"Prepare the real native host first")
  const base=await mkdtemp(path.join(os.tmpdir(),"astra117-authorized-owner-"))
  const root=path.join(base,"workspace"),profile=path.join(base,"profile"),file=path.join(root,"sursă.bin")
  await mkdir(root);await writeFile(file,Buffer.from([0,255,17]))
  const env={...process.env,CODEVALANCHE_DESKTOP_USER_DATA_DIR:profile,
    CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH:executablePath,
    CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE:astra117SupervisorExecutable()}
  t.after(async()=>{await disposeAllKernelHosts();await rm(base,{recursive:true,force:true})})
  const id="authorization-before-restart"
  const begun=await requestAgentTurnJournal({workspaceRoot:root,id,action:"begin",acquireCustody:true,custodyKind:"guardian",recoveryRequiresContainment:true,env})
  const reference=begun.turn!.custodyRefs![0]!
  const custody=path.join(profile,"agent-turns",createHash("sha256").update(root).digest("hex"),"custody",reference.turnId+".json")
  if(ownerBirthChanged) {
    // Reproduce real PID reuse deterministically: the PID exists now but the
    // durable physical birth belongs to its previous owner, not this process.
    const record=JSON.parse(await readFile(custody,"utf8"))
    const lastColon=record.owner.birth.lastIndexOf(":")
    record.owner.birth=record.owner.birth.slice(0,lastColon+1)+(BigInt(record.owner.birth.slice(lastColon+1))-1n).toString()
    await writeFile(custody,JSON.stringify(record),{mode:0o600})
  }
  await writeFile(file,Buffer.from([255,0,88]))
  const observed=await observeAgentTurnGuardianCustody({workspaceRoot:root,custody:reference,env,sealCurrent:true})
  assert.equal(observed.closed,true,"Actual shipped guardian must seal the exact scope")
  assert.equal(observed.ownerDead,ownerBirthChanged)
  // Stop precisely between durable authorization and outer recovery. Calling
  // the real host directly avoids the bridge combining those two operations.
  const frame=await requestFromKernelHost({executablePath,capabilities:["workspace_write"],request:{
    type:"workspaceTurn",root,stateBase:profile,action:"authorizeCustody",turnId:id,
    ownerPid:process.pid,ownerBirth:await currentAgentTurnOwnerBirth(env),
    custodyProofs:[{turnId:reference.turnId,proofToken:reference.ticket}],nowMs:Date.now(),
  }})
  assert.equal(readAgentTurnJournalResult(frame,"authorizeCustody",id).turn?.recoveryRequiresContainment,false)
  await disposeAllKernelHosts()
  const restarted=await requestAgentTurnJournal({workspaceRoot:root,action:"recover",env})
  if(ownerBirthChanged) {
    assert.deepEqual(restarted.recovery?.interrupted,[id])
    assert.deepEqual(await readFile(file),Buffer.from([0,255,17]))
  } else {
    assert.deepEqual(restarted.recovery?.active,[id])
    assert.deepEqual(await readFile(file),Buffer.from([255,0,88]))
  }
})
