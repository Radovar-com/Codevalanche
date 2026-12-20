//! Display defaults for Linux under WSL (WSLg), set before GTK or WebKitGTK
//! reads the environment.
//!
//! Measured on WSLg (Windows 11, two 3840x2160 monitors at 200 %), 17 Dec 2026:
//!
//! - **Renderer.** WebKitGTK's default DMABUF renderer has no usable GPU path
//!   there. The web process took 4.5-4.9 cores on the first-start screen. With
//!   `WEBKIT_DISABLE_DMABUF_RENDERER=1` it took about one core, and memory
//!   dropped from about 1 GB to 0.4 GB.
//! - **Display path.** When GTK cannot reach the Wayland socket, it falls back
//!   to X11 (XWayland). At 200 % that window is drawn twice: once enlarged, and
//!   once at 1x in its top-left quarter. The Studio looks cut and off-centre.
//!   WSLg always has the compositor's socket in `/mnt/wslg/runtime-dir`. A
//!   launcher that moves `XDG_RUNTIME_DIR` (for example to `/run/user/<uid>`
//!   before that directory exists) loses it, so GTK is pointed at it directly.
//!
//! A value the user already set always wins. Real Linux desktops (no WSL) are
//! left alone: their GPU path is the default WebKitGTK was tuned for.

use std::path::{Path, PathBuf};

/// The compositor socket WSLg always provides.
pub const WSLG_WAYLAND_SOCKET: &str = "/mnt/wslg/runtime-dir/wayland-0";

/// What the plan needs to know about the process and the machine.
pub struct Facts<'a> {
    pub var: &'a dyn Fn(&str) -> Option<String>,
    pub exists: &'a dyn Fn(&Path) -> bool,
}

fn is_wsl(facts: &Facts) -> bool {
    (facts.var)("WSL_DISTRO_NAME").is_some_and(|value| !value.is_empty())
        || (facts.exists)(Path::new("/proc/sys/fs/binfmt_misc/WSLInterop"))
}

/// The Wayland socket GTK would open with the current environment, if any.
fn current_wayland_socket(facts: &Facts) -> Option<PathBuf> {
    let display = (facts.var)("WAYLAND_DISPLAY").unwrap_or_else(|| "wayland-0".to_owned());
    if display.starts_with('/') {
        return Some(PathBuf::from(display));
    }
    (facts.var)("XDG_RUNTIME_DIR").map(|dir| Path::new(&dir).join(display))
}

/// The variables to set, as (name, value), given the facts.
pub fn plan(facts: &Facts) -> Vec<(&'static str, String)> {
    let mut set = Vec::new();
    if !is_wsl(facts) {
        return set;
    }
    if (facts.var)("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        set.push(("WEBKIT_DISABLE_DMABUF_RENDERER", "1".to_owned()));
    }
    let backend_chosen = (facts.var)("GDK_BACKEND").is_some_and(|value| !value.is_empty());
    let reachable = current_wayland_socket(facts).is_some_and(|socket| (facts.exists)(&socket));
    if !backend_chosen && !reachable && (facts.exists)(Path::new(WSLG_WAYLAND_SOCKET)) {
        set.push(("WAYLAND_DISPLAY", WSLG_WAYLAND_SOCKET.to_owned()));
    }
    set
}

/// Called once at startup, before any thread starts and before GTK initialises.
pub fn apply() -> Vec<&'static str> {
    if !cfg!(target_os = "linux") {
        return Vec::new();
    }
    let var = |name: &str| std::env::var(name).ok();
    let exists = |path: &Path| path.exists();
    let set = plan(&Facts { var: &var, exists: &exists });
    for (name, value) in &set {
        std::env::set_var(name, value);
    }
    set.into_iter().map(|(name, _)| name).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn run(vars: &[(&str, &str)], paths: &[&str]) -> Vec<(&'static str, String)> {
        let vars: HashMap<String, String> = vars.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        let paths: Vec<PathBuf> = paths.iter().map(PathBuf::from).collect();
        let var = |name: &str| vars.get(name).cloned();
        let exists = |path: &Path| paths.iter().any(|known| known == path);
        plan(&Facts { var: &var, exists: &exists })
    }

    #[test]
    fn a_real_linux_desktop_is_left_alone() {
        assert!(run(&[("XDG_RUNTIME_DIR", "/run/user/1000")], &["/run/user/1000/wayland-0"]).is_empty());
        assert!(run(&[], &[]).is_empty());
    }

    #[test]
    fn wsl_turns_off_the_dmabuf_renderer_unless_the_user_chose() {
        let set = run(&[("WSL_DISTRO_NAME", "Ubuntu"), ("XDG_RUNTIME_DIR", "/run/user/1000")], &["/run/user/1000/wayland-0", WSLG_WAYLAND_SOCKET]);
        assert_eq!(set, vec![("WEBKIT_DISABLE_DMABUF_RENDERER", "1".to_owned())]);
        let kept = run(&[("WSL_DISTRO_NAME", "Ubuntu"), ("WEBKIT_DISABLE_DMABUF_RENDERER", "0"), ("XDG_RUNTIME_DIR", "/r")], &["/r/wayland-0"]);
        assert!(kept.is_empty());
    }

    #[test]
    fn wsl_is_also_recognised_by_its_interop_entry() {
        let set = run(&[], &["/proc/sys/fs/binfmt_misc/WSLInterop"]);
        assert_eq!(set, vec![("WEBKIT_DISABLE_DMABUF_RENDERER", "1".to_owned())]);
    }

    #[test]
    fn an_unreachable_socket_is_replaced_by_the_wslg_one() {
        let set = run(&[("WSL_DISTRO_NAME", "cv"), ("XDG_RUNTIME_DIR", "/run/user/1000"), ("WAYLAND_DISPLAY", "wayland-0")], &[WSLG_WAYLAND_SOCKET]);
        assert!(set.contains(&("WAYLAND_DISPLAY", WSLG_WAYLAND_SOCKET.to_owned())));
        let no_runtime_dir = run(&[("WSL_DISTRO_NAME", "cv")], &[WSLG_WAYLAND_SOCKET]);
        assert!(no_runtime_dir.contains(&("WAYLAND_DISPLAY", WSLG_WAYLAND_SOCKET.to_owned())));
    }

    #[test]
    fn a_chosen_backend_or_a_working_socket_is_never_overridden() {
        let x11 = run(&[("WSL_DISTRO_NAME", "cv"), ("GDK_BACKEND", "x11")], &[WSLG_WAYLAND_SOCKET]);
        assert!(!x11.iter().any(|(name, _)| *name == "WAYLAND_DISPLAY"));
        let absolute = run(&[("WSL_DISTRO_NAME", "cv"), ("WAYLAND_DISPLAY", "/tmp/w")], &["/tmp/w", WSLG_WAYLAND_SOCKET]);
        assert!(!absolute.iter().any(|(name, _)| *name == "WAYLAND_DISPLAY"));
        let without_wslg = run(&[("WSL_DISTRO_NAME", "cv")], &[]);
        assert!(!without_wslg.iter().any(|(name, _)| *name == "WAYLAND_DISPLAY"));
    }
}
