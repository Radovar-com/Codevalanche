// Run the production terminal/session core without requiring a desktop GTK SDK.
import {mkdtemp,readFile,writeFile,mkdir,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawnSync} from 'node:child_process'
import {rustEnvironment} from './rust-toolchain.mjs'
const root=fileURLToPath(new URL('..',import.meta.url))
if(process.platform==='win32') {
  const result=spawnSync('cargo',['test','--locked','--manifest-path',path.join(root,'desktop/src-tauri/Cargo.toml'),'proxy::terminal'],{env:rustEnvironment(),stdio:'inherit'})
  if(result.error)throw result.error
  process.exit(result.status??1)
}
const temporary=await mkdtemp(path.join(tmpdir(),'codevalanche-terminal-native-'))
try {
  await mkdir(path.join(temporary,'src'))
  const module=await readFile(path.join(root,'desktop/src-tauri/src/proxy/mod.rs'),'utf8')
  const start=module.indexOf('fn secure_eq(')
  const compare=module.slice(start,module.indexOf('\n}',start)+2)
  const source=file=>JSON.stringify(path.join(root,'desktop/src-tauri/src',file))
  const acl=await readFile(path.join(root,'desktop/native/rust/codevalanche-native-secret-store/src/private_acl.rs'),'utf8')
  // The existing ACL module omits its POSIX Path import; supply it only in this harness.
  await writeFile(path.join(temporary,'private_acl.rs'),acl.split('\n').filter(line=>!line.startsWith('//!')).join('\n'))
  await writeFile(path.join(temporary,'src/lib.rs'),`use hmac::{Hmac,Mac};use sha2::Sha256;\n${compare}\n#[path=${source('proxy/terminal.rs')}]pub mod terminal;\n#[path=${source('proxy/terminal_session.rs')}]pub mod terminal_session;\n#[path=${source('proxy/cookies.rs')}]pub mod cookies;\npub mod policy{pub const SESSION_COOKIE_NAME:&str="codevalanche_session";}\npub mod commands{pub mod authorities{pub mod private_acl{#[cfg(unix)]use std::path::Path;include!(concat!(env!("CARGO_MANIFEST_DIR"),"/private_acl.rs"));}}}`)
  await writeFile(path.join(temporary,'Cargo.toml'),'[package]\nname="codevalanche-terminal-core-tests"\nversion="0.0.0"\nedition="2021"\n[dependencies]\nhttp="1"\nserde_json="1"\nlibc="0.2"\nhmac="0.12"\nsha2="0.10"\ntempfile="3"\nbase64="0.22"\nuuid={version="1",features=["v4"]}\nthiserror="2"\ntime={version="0.3",features=["formatting"]}\n')
  const result=spawnSync('cargo',['test','--offline','--manifest-path',path.join(temporary,'Cargo.toml')],{env:rustEnvironment(),stdio:'inherit'})
  if(result.error)throw result.error
  process.exitCode=result.status??1
}finally{await rm(temporary,{recursive:true,force:true})}
