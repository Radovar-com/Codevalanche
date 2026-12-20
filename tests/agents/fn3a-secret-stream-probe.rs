use codevalanche_agent_process::secret_stream::{SecretStreamSource, SecretTextStream};
use std::{
    io::{self, Read},
    rc::Rc,
};
fn main() {
    let mut wire = String::new();
    io::stdin().read_to_string(&mut wire).unwrap();
    let input: serde_json::Value = serde_json::from_str(&wire).unwrap();
    let source = SecretStreamSource::default();
    let known = serde_json::from_value(input["known"].clone()).unwrap();
    let mut stream = SecretTextStream::new(Rc::new(source.clone()), known);
    let mut outputs = Vec::new();
    for chunk in input["chunks"].as_array().unwrap() {
        let chunk: Vec<u16> = serde_json::from_value(chunk.clone()).unwrap();
        let start = source.append(&chunk);
        outputs.push(stream.push(start, &chunk));
    }
    let finish = stream.finish();
    let edits = stream.edits();
    stream.release();
    println!(
        "{}",
        serde_json::json!({"outputs":outputs,"finish":finish,"edits":edits})
    );
}
