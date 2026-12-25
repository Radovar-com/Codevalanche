/// `folder` spelled as the app receives its profile and home folders: real, and
/// without the `\\?\` that `canonicalize` puts in front on Windows. The app gets
/// them from APPDATA and USERPROFILE, which never carry it, and refuses a profile
/// whose spelling is not its real one.
/// Not for a project's folder, which the app itself keeps as `canonicalize` gives it.
fn app_folder(folder: impl AsRef<std::path::Path>) -> std::path::PathBuf {
    let real = std::fs::canonicalize(folder).unwrap();
    match real.to_str().and_then(|text| text.strip_prefix(r"\\?\")) {
        Some(plain) if !plain.starts_with(r"UNC\") => plain.into(),
        _ => real,
    }
}
