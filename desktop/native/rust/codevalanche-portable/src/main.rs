fn main() -> std::process::ExitCode {
    codevalanche_portable::dispatch().unwrap_or(std::process::ExitCode::FAILURE)
}
