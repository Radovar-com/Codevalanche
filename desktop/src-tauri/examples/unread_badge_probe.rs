//! Run with `cargo run --example unread_badge_probe -- <preview-directory>`.
//! The optional directory receives the exact badge PNGs used by the native icon.
fn main() {
    #[cfg(target_os = "windows")]
    if let Some(directory) = std::env::args().nth(1) {
        write_previews(std::path::Path::new(&directory)).expect("badge previews");
    }
    tauri::Builder::default()
        .setup(|app| {
            tauri::WebviewWindowBuilder::new(
                app,
                "badge-probe",
                tauri::WebviewUrl::External("about:blank".parse().unwrap()),
            )
            .title("Codevalanche unread badge check")
            .inner_size(480.0, 200.0)
            .build()?;
            let handle = app.handle().clone();
            let apply = codevalanche_desktop_shell::window::app_badge::window_badge_applier(
                handle.clone(),
                "badge-probe",
            );
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(500));
                if apply(2).is_err() {
                    eprintln!("badge_two_failed");
                    handle.exit(1);
                    return;
                }
                println!("badge_two_applied");
                std::thread::sleep(std::time::Duration::from_secs(2));
                if apply(0).is_err() {
                    eprintln!("badge_clear_failed");
                    handle.exit(1);
                    return;
                }
                println!("badge_zero_applied");
                handle.exit(0);
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("native badge probe");
}

#[cfg(target_os = "windows")]
fn write_previews(directory: &std::path::Path) -> Result<(), Box<dyn std::error::Error>> {
    for count in [2, 12, 100] {
        let pixels = codevalanche_desktop_shell::window::app_badge::badge_pixels(count)
            .map_err(|_| std::io::Error::other("badge text rendering failed"))?
            .expect("nonzero badge");
        let file = codevalanche_fs_journal::atomic::open_scratch_file(&directory.join(format!("icon-only-badge-{count}.png")))?;
        let mut encoder = png::Encoder::new(file, 32, 32);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.write_header()?.write_image_data(&pixels)?;
    }
    Ok(())
}
