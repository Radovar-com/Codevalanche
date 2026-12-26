//! A Studio menu over a Browser page shows ON it: real WebView2, read off the screen.
//! Run explicitly: cargo test --test native_user_browser_cutouts -- --ignored --nocapture
//! It opens a small window on top of everything for a few seconds.

#![cfg(target_os = "windows")]

use std::io::{Read, Write};
use std::sync::Arc;
use std::time::{Duration, Instant};

use codevalanche_desktop_shell::commands::authorities::user_browser::production_runtime;
use codevalanche_desktop_shell::commands::user_browser::{dispatch, UserBrowserAuthority};
use codevalanche_desktop_shell::host_bridge::{HostAuthorities, HostGroup, HostInvoke};
use serde_json::{json, Value};
use tauri::{WebviewUrl, WebviewWindowBuilder};
use windows_sys::Win32::Foundation::POINT;
use windows_sys::Win32::Graphics::Dwm::DwmFlush;
use windows_sys::Win32::Graphics::Gdi::{ClientToScreen, GetDC, GetPixel, ReleaseDC};

struct RegisteredAuthority(HostInvoke);
impl UserBrowserAuthority for RegisteredAuthority {
    fn invoke(&self, path: &str, request: &Value) -> Value {
        (self.0)(path, request)
    }
}

/// `COLORREF` is 0x00BBGGRR.
const STUDIO_RED: u32 = 0x0000_00FF;
const PAGE_GREEN: u32 = 0x0000_FF00;

fn page(color: &str) -> String {
    format!("<!doctype html><meta charset=\"utf-8\"><body style=\"margin:0;height:100vh;background:{color}\">")
}

/// The screen's own colour at a CSS pixel of the Studio's client area.
fn screen_color(window: isize, scale: f64, x: f64, y: f64) -> u32 {
    let mut point = POINT { x: (x * scale) as i32, y: (y * scale) as i32 };
    // SAFETY: plain queries; the screen's device context is released.
    unsafe {
        ClientToScreen(window as _, &mut point);
        let screen = GetDC(std::ptr::null_mut());
        let color = GetPixel(screen, point.x, point.y);
        ReleaseDC(std::ptr::null_mut(), screen);
        color
    }
}

#[test]
#[ignore = "shows a real WebView2 window on the desktop"]
fn a_studio_layer_shows_through_the_page_and_the_page_comes_back_whole() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { break };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut buffer = [0u8; 4096];
            let _ = stream.read(&mut buffer);
            let body = page(if buffer.starts_with(b"GET /studio ") { "#f00" } else { "#0f0" });
            let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
        }
    });
    let profile = tempfile::Builder::new().prefix("native-browser-cutouts-").tempdir().unwrap();
    let profile_path = profile.path().to_path_buf();
    let (completed_send, completed_receive) = std::sync::mpsc::sync_channel(1);
    let app = tauri::Builder::<tauri::Wry>::default().any_thread().setup(move |app| {
        let studio = WebviewWindowBuilder::new(app, codevalanche_desktop_shell::MAIN_STUDIO_LABEL,
            WebviewUrl::External(url::Url::parse(&format!("{origin}/studio")).unwrap()))
            .inner_size(600.0, 400.0).decorations(false).always_on_top(true)
            .data_directory(profile_path.join("studio")).build()?;
        let window = studio.hwnd()?.0 as isize;
        let scale = studio.scale_factor()?;
        let runtime = production_runtime(app.handle().clone(), profile_path.clone(), profile_path.join("settings.json"), Arc::new(|_| {}));
        let authorities = HostAuthorities::default();
        runtime.register(&authorities);
        let registered = RegisteredAuthority(authorities.get(HostGroup::UserBrowser).expect("native registration"));
        let handle = app.handle().clone();
        std::thread::spawn(move || {
            let result = (|| -> Result<(), String> {
                let call = |path: &str, request: Value| {
                    let answer = dispatch(&registered, path, &request);
                    if answer["ok"] == true { Ok(()) } else { Err(format!("{path}: {answer}")) }
                };
                // Colours settle within a frame or two; a page's first paint takes longer.
                let expect = |what: &str, x: f64, y: f64, wanted: u32| {
                    let deadline = Instant::now() + Duration::from_secs(10);
                    loop {
                        let seen = screen_color(window, scale, x, y);
                        if seen == wanted { return Ok(()); }
                        if Instant::now() >= deadline { return Err(format!("{what}: {seen:#08x}, not {wanted:#08x}")); }
                        // The compositor's next frame, the earliest a colour can change.
                        unsafe { DwmFlush() };
                    }
                };
                expect("the Studio's page", 50.0, 200.0, STUDIO_RED)?;
                call("userBrowser.createTab", json!({ "workspaceId": "cutouts", "tabId": "tab", "url": format!("{origin}/page"),
                    "bounds": { "x": 100, "y": 40, "width": 480, "height": 340 }, "visible": true }))?;
                expect("the page", 400.0, 150.0, PAGE_GREEN)?;
                let menu = json!([{ "x": 300, "y": 20, "width": 200, "height": 250, "radius": 12 }]);
                call("userBrowser.setTabCutouts", json!({ "tabId": "tab", "cutouts": menu }))?;
                expect("the menu's place", 400.0, 150.0, STUDIO_RED)?;
                expect("the page beside the menu", 200.0, 150.0, PAGE_GREEN)?;
                expect("the page under the menu's end", 400.0, 300.0, PAGE_GREEN)?;
                // The page moves; the opening stays where the menu is.
                call("userBrowser.setTabBounds", json!({ "tabId": "tab", "bounds": { "x": 180, "y": 60, "width": 400, "height": 320 } }))?;
                expect("the menu's place after a move", 310.0, 150.0, STUDIO_RED)?;
                expect("the page beside it after a move", 250.0, 150.0, PAGE_GREEN)?;
                call("userBrowser.setTabCutouts", json!({ "tabId": "tab", "cutouts": [] }))?;
                expect("the page made whole", 400.0, 150.0, PAGE_GREEN)
            })();
            runtime.shutdown();
            let _ = completed_send.send(result);
            handle.exit(0);
        });
        Ok(())
    }).build(tauri::test::mock_context(tauri::test::noop_assets())).expect("cutouts fixture app");
    app.run_return(|_, _| {});
    completed_receive.recv_timeout(Duration::from_secs(2)).expect("fixture completed").expect("cutouts on screen");
}
