use codevalanche_download_protocol::{
    DownloadRequest, DownloadSha512Request, FatalCode, DOWNLOAD_PROTOCOL_VERSION,
};
use codevalanche_downloader::DownloadJob;

fn sha256_request(staging_dir: &str, destination_path: &str) -> DownloadRequest {
    DownloadRequest {
        protocol_version: DOWNLOAD_PROTOCOL_VERSION,
        url: "http://127.0.0.1:1/artifact".to_string(),
        expected_sha256: "0".repeat(64),
        expected_size_bytes: 1,
        staging_dir: staging_dir.to_string(),
        destination_path: destination_path.to_string(),
    }
}

fn sha512_request(staging_dir: &str, destination_path: &str) -> DownloadSha512Request {
    DownloadSha512Request {
        protocol_version: DOWNLOAD_PROTOCOL_VERSION,
        url: "http://127.0.0.1:1/artifact".to_string(),
        expected_sha512: format!("{}==", "A".repeat(86)),
        if_range: None,
        expected_size_bytes: 1,
        staging_dir: staging_dir.to_string(),
        destination_path: destination_path.to_string(),
    }
}

#[test]
fn sha256_download_refuses_an_empty_staging_directory() {
    let refusal = DownloadJob::from_request(&sha256_request("", "artifact.bin"))
        .expect_err("an empty staging directory must not select the process working directory");
    assert_eq!(refusal.code, FatalCode::RequestMalformed);
}

#[test]
fn sha256_download_refuses_an_empty_destination() {
    let refusal = DownloadJob::from_request(&sha256_request("staging", ""))
        .expect_err("an unusable destination must refuse before transferring bytes");
    assert_eq!(refusal.code, FatalCode::RequestMalformed);
}

#[test]
fn sha512_download_refuses_an_empty_staging_directory() {
    let refusal = DownloadJob::from_sha512_request(&sha512_request("", "artifact.bin"))
        .expect_err("an empty staging directory must not select the process working directory");
    assert_eq!(refusal.code, FatalCode::RequestMalformed);
}

#[test]
fn sha512_download_refuses_an_empty_destination() {
    let refusal = DownloadJob::from_sha512_request(&sha512_request("staging", ""))
        .expect_err("an unusable destination must refuse before transferring bytes");
    assert_eq!(refusal.code, FatalCode::RequestMalformed);
}
