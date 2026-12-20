use codevalanche_loopback_http::{authorize, GatePolicy, Header};
use std::hint::black_box;
use std::time::Instant;

const ITERATIONS: u64 = 10_000_000;

fn measure(label: &str, headers: &[Header<'_>], policy: GatePolicy<'_>) {
    let started = Instant::now();
    let mut accepted = 0u64;
    for _ in 0..ITERATIONS {
        accepted += u64::from(authorize(black_box(headers), black_box(policy)).is_ok());
    }
    let elapsed = started.elapsed();
    let nanoseconds_per_call = elapsed.as_nanos() as f64 / ITERATIONS as f64;
    println!(
        "{label}: iterations={ITERATIONS} accepted={accepted} elapsed_ms={:.3} ns_per_call={nanoseconds_per_call:.3}",
        elapsed.as_secs_f64() * 1_000.0,
    );
}

fn main() {
    let native = [
        Header {
            name: "Host",
            value: "127.0.0.1:11540",
        },
        Header {
            name: "x-codevalanche-engine-token",
            value: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        },
    ];
    measure(
        "native-success",
        &native,
        GatePolicy {
            expected_token: Some(
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            ),
            native_token_header: Some("x-codevalanche-engine-token"),
            extra_native_token_header: None,
            allow_bearer: true,
        },
    );

    let bearer = [
        Header {
            name: "Host",
            value: "[::1]:11540",
        },
        Header {
            name: "Authorization",
            value: "Bearer 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        },
    ];
    measure(
        "bearer-success",
        &bearer,
        GatePolicy {
            expected_token: Some(
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            ),
            native_token_header: None,
            extra_native_token_header: None,
            allow_bearer: true,
        },
    );

    let hostile = [
        Header {
            name: "Host",
            value: "evil.example",
        },
        Header {
            name: "Authorization",
            value: "Bearer wrong",
        },
    ];
    measure(
        "host-refusal",
        &hostile,
        GatePolicy {
            expected_token: Some("secret"),
            native_token_header: None,
            extra_native_token_header: None,
            allow_bearer: true,
        },
    );
}
