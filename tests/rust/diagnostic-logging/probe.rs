use diagnostic_logging_tests::logging;
use std::io::Read;

fn main() {
    let root = std::env::args_os().nth(1).expect("fixture root");
    let mut input = String::new();
    std::io::stdin()
        .read_to_string(&mut input)
        .expect("fixture input");
    let fixture: serde_json::Value = serde_json::from_str(&input).expect("fixture JSON");
    logging::init_file_logging(std::path::Path::new(&root));
    for message in fixture["messages"].as_array().expect("fixture messages") {
        logging::error(
            message.as_str().expect("message"),
            Some(fixture["details"].clone()),
        );
    }
    logging::shutdown_file_logging();
}
