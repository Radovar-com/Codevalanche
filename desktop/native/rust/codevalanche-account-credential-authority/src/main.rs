use codevalanche_account_credential_authority::{execute, Request, Response};
use std::io::Read;

fn main() {
    let mut bytes = Vec::new();
    if std::io::stdin()
        .take(4 * 1024 * 1024)
        .read_to_end(&mut bytes)
        .is_err()
    {
        emit(Response::refusal("request_read_failed"), 2);
        return;
    }
    let request: Request = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(_) => {
            emit(Response::refusal("request_invalid"), 2);
            return;
        }
    };
    match execute(request) {
        Ok(response) => emit(response, 0),
        Err(code) => emit(Response::refusal(code), 2),
    }
}

fn emit(response: Response, status: i32) {
    println!(
        "{}",
        serde_json::to_string(&response).expect("response JSON")
    );
    if status != 0 {
        std::process::exit(status);
    }
}
