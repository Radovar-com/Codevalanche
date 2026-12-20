//! Cooperative cancellation for buffered facade calls over the canonical executor.
use super::*;
use std::sync::atomic::{AtomicBool,Ordering};

fn cancelled()->UpstreamFailure {
    UpstreamFailure{status:Some(409),body:String::new(),detail:"round_request_cancelled".into()}
}
fn read(port:u16,token:&str,body:Value,native:bool)->Result<Value,UpstreamFailure>{
    (if native{chat_upstream(port,token,body)}else{openai_chat_upstream(port,token,body)})
        .and_then(|response|response.into_string().map_err(|error|UpstreamFailure::transport(format!("upstream read: {error}"))))
        .and_then(|text|serde_json::from_str(&text).map_err(|error|UpstreamFailure::transport(format!("upstream body invalid: {error}"))))
}

pub(crate) fn request(port:u16,token:&str,body:Value,id:&str,lease:RequestLease,flag:Arc<AtomicBool>)
    ->Result<(Value,RequestLease),UpstreamFailure>{
    request_with_dialect(port,token,body,id,lease,flag,false)
}
pub(crate) fn request_native(port:u16,token:&str,body:Value,id:&str,lease:RequestLease,flag:Arc<AtomicBool>)
    ->Result<(Value,RequestLease),UpstreamFailure>{
    request_with_dialect(port,token,body,id,lease,flag,true)
}
fn request_with_dialect(port:u16,token:&str,body:Value,id:&str,lease:RequestLease,flag:Arc<AtomicBool>,native:bool)
    ->Result<(Value,RequestLease),UpstreamFailure>{
    if !lease.has_round_authority(){return read(port,token,body,native).map(|value|(value,lease));}
    if flag.load(Ordering::Acquire){return Err(cancelled());}
    let (sender,receiver)=std::sync::mpsc::sync_channel(1);
    let worker_token=token.to_owned();let worker_flag=Arc::clone(&flag);
    std::thread::spawn(move||{
        // The worker retains the request lease until the actual blocking read
        // retires. Returning cancellation to the client cannot permit a model
        // switch underneath a still-running upstream request.
        let result=if worker_flag.load(Ordering::Acquire){Err(cancelled())}else{read(port,&worker_token,body,native)};
        let _=sender.send((result,lease));
    });
    loop {
        if flag.load(Ordering::Acquire){
            cancel_upstream_request(port,token,id);
            return Err(cancelled());
        }
        match receiver.recv_timeout(Duration::from_millis(250)){
            Ok((result,lease))=>return result.map(|value|(value,lease)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)=>{},
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected)=>return Err(UpstreamFailure::transport("upstream worker disconnected".into())),
        }
    }
}
