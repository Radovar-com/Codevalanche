use std::io::{self,BufRead,Write};
fn main(){
 let args:Vec<String>=std::env::args().collect();
 if args.iter().any(|arg|arg=="--help") {println!("--permission-mode <mode> (choices: \"manual\", \"plan\", \"futureMode\")");return;}
 let codex=args.iter().any(|arg|arg=="app-server");let stdin=io::stdin();let mut out=io::stdout().lock();
 for line in stdin.lock().lines().flatten(){
  if codex {
   if line.contains("\"method\":\"initialize\"") {writeln!(out,"{{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{{}}}}").unwrap();out.flush().unwrap();}
   else if line.contains("\"method\":\"permissionProfile/list\"") {writeln!(out,"{{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{{\"data\":[{{\"id\":\":opaque\",\"description\":null,\"allowed\":false}}],\"nextCursor\":null}}}}").unwrap();out.flush().unwrap();}
  } else if line.contains("codevalanche_initialize_metadata") {writeln!(out,"{{\"type\":\"control_response\",\"response\":{{\"request_id\":\"codevalanche_initialize_metadata\",\"subtype\":\"success\",\"response\":{{\"commands\":[{{\"name\":\"compact\",\"description\":\"Fixture command\"}}],\"current_permission_mode\":\"manual\",\"models\":[{{\"value\":\"opaque-model\",\"supportedEffortLevels\":[\"future-effort\"]}}]}}}}}}").unwrap();out.flush().unwrap();}
 }
}
