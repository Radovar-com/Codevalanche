//! Hide a window and confirm that it disappeared before the close goes on.
//!
//! Windows: `hide()` is `ShowWindow(SW_HIDE)`, synchronous on the main thread,
//! so `is_visible()` right after it is already false.
//!
//! Linux (tao 0.37, `platform_impl/linux/window.rs`): `hide()` only queues a
//! `WindowRequest::Visible(false)` for the GTK main loop. The close handler
//! runs ON that loop, so the request cannot be served before the handler
//! returns, and `is_visible()` (the GTK flag) still answers true. The close
//! was then refused as `studio_close_hide_unconfirmed` and the window X did
//! nothing (Linux check of 1.1.85.2). Here the GTK window is hidden directly,
//! on the main thread, which clears the flag at once.

/// Hides `window` and returns `Ok` only once it is observed not visible.
pub fn hide_and_confirm<R: tauri::Runtime>(window: &tauri::Window<R>) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let target = window.clone();
        // On the main thread this runs inline (tauri-runtime-wry
        // `send_user_message`); from a command thread it waits for the loop.
        window
            .run_on_main_thread(move || {
                let result = target
                    .gtk_window()
                    .map_err(|error| error.to_string())
                    .and_then(|gtk| if gtk_hide_confirmed(&gtk) { Ok(()) } else { Err("studio_close_hide_unconfirmed".to_owned()) });
                let _ = sender.send(result);
            })
            .map_err(|error| error.to_string())?;
        receiver
            .recv_timeout(std::time::Duration::from_secs(2))
            .map_err(|_| "studio_close_hide_unconfirmed".to_owned())?
    }
    #[cfg(not(target_os = "linux"))]
    {
        window.hide().map_err(|error| error.to_string())?;
        if window.is_visible().unwrap_or(true) {
            return Err("studio_close_hide_unconfirmed".into());
        }
        Ok(())
    }
}

/// GTK's own synchronous hide; true when the widget is no longer visible.
#[cfg(target_os = "linux")]
fn gtk_hide_confirmed(window: &impl gtk::prelude::IsA<gtk::Widget>) -> bool {
    use gtk::prelude::WidgetExt;
    window.hide();
    !window.is_visible()
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use gtk::prelude::*;

    /// Needs a display (WSLg or X/Wayland); skipped without one.
    #[test]
    fn a_hide_queued_for_the_loop_is_unconfirmed_and_the_direct_gtk_hide_is_immediate() {
        if std::env::var_os("DISPLAY").is_none() && std::env::var_os("WAYLAND_DISPLAY").is_none() {
            eprintln!("skipped: no display for GTK");
            return;
        }
        if gtk::init().is_err() {
            eprintln!("skipped: GTK could not start");
            return;
        }
        let window = gtk::Window::new(gtk::WindowType::Toplevel);
        window.show_all();
        assert!(window.is_visible());
        // tao's hide(): a request served by the loop the close handler blocks.
        let queued = window.clone();
        gtk::glib::idle_add_local_once(move || queued.hide());
        assert!(window.is_visible(), "the root cause: a queued hide is not yet visible to the close handler");
        assert!(gtk_hide_confirmed(&window), "the direct GTK hide is confirmed at once");
        while gtk::events_pending() { gtk::main_iteration_do(false); }
        assert!(!window.is_visible());
        window.show_all();
        assert!(gtk_hide_confirmed(&window), "a second close after a reopen hides as well");
    }
}
