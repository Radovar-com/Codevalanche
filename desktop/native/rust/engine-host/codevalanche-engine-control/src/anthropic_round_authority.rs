//! Source-owned Messages adapter; included by I22's minimal facade hunk.
use super::*;
use crate::{catalog::CatalogEntry,runtime::{RequestLease,RuntimeRefusal}};
use std::sync::atomic::AtomicBool;

pub(crate) fn supports_path(path:&str)->bool {matches!(path,"/v1/messages"|"/v1/messages/count_tokens")}
pub(super) fn target(request:&tiny_http::Request,state:&Arc<AppState>,entry:&CatalogEntry,flag:Arc<AtomicBool>)
    ->Result<Option<(u16,String,RequestLease)>,RuntimeRefusal>{
    let Some(headers)=crate::round_rpc::request_authority::read_headers(request)? else{return Ok(None)};
    let lease=crate::round_rpc::request_authority::claim(state,entry,&headers.binding,&headers.acquisition,&headers.token,flag)?;
    state.runtime.chat_target().filter(|(_,_,tag)|tag==&entry.tag).map(|(port,token,_)|Some((port,token,lease)))
        .ok_or_else(||RuntimeRefusal{http_status:409,code:"round_request_instance_unavailable",message:"The acquired round instance is no longer ready.".into()})
}
pub(super) fn cancel_error(client:&mut dyn std::io::Write,code:&str){
    let _=write_sse_event_chunk(client,"error",&json!({"type":"error","error":{"type":"api_error","code":code,
        "message":"The round was released before message publication."}}));
    let _=write_flushed(client,b"0\r\n\r\n");
}

/// Once a tool appears, preserve subsequent wire ordering until authority commits.
/// Text before the first tool and protocol heartbeats continue streaming.
pub(super) struct ToolOutput {enabled:bool,held:bool,bytes:Vec<u8>,exceeded:bool}
impl ToolOutput {
    pub(super) fn new(enabled:bool)->Self{Self{enabled,held:false,bytes:Vec::new(),exceeded:false}}
    pub(super) fn writer<'a>(&'a mut self,client:&'a mut dyn std::io::Write,has_tool:bool)->&'a mut dyn std::io::Write{
        self.held|=self.enabled&&has_tool;
        if self.held{self}else{client}
    }
    pub(super) fn exceeded(&self)->bool{self.exceeded}
    pub(super) fn publish(&mut self,client:&mut dyn std::io::Write)->std::io::Result<()>{
        client.write_all(&self.bytes)?;client.flush()?;self.bytes.clear();Ok(())
    }
}
impl std::io::Write for ToolOutput {
    fn write(&mut self,bytes:&[u8])->std::io::Result<usize>{
        if self.bytes.len().saturating_add(bytes.len())>8*1024*1024{
            self.exceeded=true;return Err(std::io::Error::other("Round tool output exceeds 8 MiB"));
        }
        self.bytes.extend_from_slice(bytes);Ok(bytes.len())
    }
    fn flush(&mut self)->std::io::Result<()>{Ok(())}
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn round_holds_tool_and_following_content_until_publication(){
        let mut wire=Vec::new();let mut output=ToolOutput::new(true);
        output.writer(&mut wire,false).write_all(b"text").unwrap();
        output.writer(&mut wire,true).write_all(b"tool").unwrap();
        output.writer(&mut wire,false).write_all(b"following text").unwrap();
        assert_eq!(wire,b"text");output.publish(&mut wire).unwrap();
        assert_eq!(wire,b"texttoolfollowing text");output.publish(&mut wire).unwrap();
        assert_eq!(wire,b"texttoolfollowing text","publication cannot duplicate buffered bytes");
    }
    #[test]
    fn legacy_tool_output_streams_without_buffering(){
        let mut wire=Vec::new();let mut output=ToolOutput::new(false);
        output.writer(&mut wire,true).write_all(b"tool").unwrap();assert_eq!(wire,b"tool");
    }
    #[test]
    fn uncommitted_tool_output_is_discarded_and_bounded(){
        let mut wire=Vec::new();let mut output=ToolOutput::new(true);
        let bytes=vec![b'x';8*1024*1024];output.writer(&mut wire,true).write_all(&bytes).unwrap();
        assert!(output.writer(&mut wire,false).write_all(b"overflow").is_err());assert!(output.exceeded());
        assert_eq!(output.bytes.len(),8*1024*1024);drop(output);assert!(wire.is_empty());
    }
}
