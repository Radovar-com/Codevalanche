use super::*;

#[test]
fn a_rehearsal_second_window_opens_only_the_studio_of_the_bound_origin() {
    let url = |u: &str| tauri::Url::parse(u).unwrap();
    assert!(second_window_allowed(true, &url("http://127.0.0.1:5123/studio?workspaceId=w&conversationId=c")));
    assert!(!second_window_allowed(false, &url("http://127.0.0.1:5123/studio?workspaceId=w")));
    assert!(!second_window_allowed(true, &url("http://127.0.0.1:5123/api/codevalanche/workspaces")));
    assert!(!second_window_allowed(true, &url("http://u:p@127.0.0.1:5123/studio")));
}

#[test]
fn material_is_only_translucent_where_a_native_material_backs_it() {
    assert_eq!(
        normalize_window_material(Some("translucent"), "macos"),
        "translucent"
    );
    assert_eq!(
        normalize_window_material(Some("translucent"), "windows"),
        "opaque"
    );
    assert_eq!(
        normalize_window_material(Some("nonsense"), "macos"),
        "opaque"
    );
    assert_eq!(normalize_window_material(None, "macos"), "opaque");
}

#[test]
fn a_renderer_colour_is_accepted_only_as_a_six_digit_hex() {
    assert_eq!(normalize_background_color(Some("#F7F9FA")), "#f7f9fa");
    assert_eq!(normalize_background_color(Some("red")), CHROME_BACKGROUND);
    assert_eq!(normalize_background_color(Some("#fff")), CHROME_BACKGROUND);
    assert_eq!(
        normalize_background_color(Some("#zzzzzz")),
        CHROME_BACKGROUND
    );
    assert_eq!(normalize_background_color(None), CHROME_BACKGROUND);
}

#[test]
fn caption_symbols_follow_the_background_luminance() {
    let dark = title_bar_overlay_for_color(Some(CHROME_BACKGROUND));
    assert_eq!(dark.symbol_color, "#dbe7ff");
    assert_eq!(dark.height, TITLE_BAR_HEIGHT);

    let light = title_bar_overlay_for_color(Some("#f7f9fa"));
    assert_eq!(light.symbol_color, "#101424");

    assert_eq!(title_bar_overlay_for_theme(Some("light")).color, "#f7f9fa");
    assert_eq!(title_bar_overlay_for_theme(Some("dark")).color, "#07090b");
    assert_eq!(title_bar_overlay_for_theme(None).color, "#07090b");
}

/// THE OWNER'S "BLACK, THEN LOADING" REPORT, ONE CAUSE OF IT.
///
/// The window used to be painted `CHROME_BACKGROUND` (the dark value)
/// unconditionally, before the skeleton document — whose own
/// `prefers-color-scheme: light` branch paints `#f7f9fa` — ever got a
/// chance to say what theme it actually resolved to. On a light-theme
/// desktop that is a dark rectangle for however long the compositor takes
/// to hand the skeleton's own first frame to the screen, then a hard cut
/// to a light one — worse than the near-black-on-near-black gap the dark
/// theme had. This pins the mapping so the two ends of the swap are
/// always the same colour, in both themes, independent of a live window.
#[test]
fn the_native_background_follows_the_resolved_theme() {
    assert_eq!(chrome_background_for_theme(Some(tauri::Theme::Light)), "#f7f9fa");
    assert_eq!(chrome_background_for_theme(Some(tauri::Theme::Dark)), CHROME_BACKGROUND);
    // Unreadable theme (the query failed) falls back to the dark chrome,
    // which is also the skeleton's own `:root` default with no media
    // query matched — the two ends still agree.
    assert_eq!(chrome_background_for_theme(None), CHROME_BACKGROUND);
}

/// A document swap before the runtime exists (the skeleton's own load) has
/// nothing to run and must not fail; once the hook is installed every swap
/// runs it exactly once; a re-install replaces rather than stacks.
#[test]
fn the_document_replaced_hook_is_a_no_op_until_installed_and_runs_per_swap() {
    use std::sync::atomic::AtomicUsize;

    let handoff = StudioHandoff::default();
    handoff.notify_document_replaced();

    let runs = Arc::new(AtomicUsize::new(0));
    let counted = runs.clone();
    handoff.on_document_replaced(Arc::new(move || {
        counted.fetch_add(1, Ordering::SeqCst);
    }));
    handoff.notify_document_replaced();
    handoff.notify_document_replaced();
    assert_eq!(runs.load(Ordering::SeqCst), 2);

    let replaced = Arc::new(AtomicUsize::new(0));
    let counted = replaced.clone();
    handoff.on_document_replaced(Arc::new(move || {
        counted.fetch_add(1, Ordering::SeqCst);
    }));
    handoff.notify_document_replaced();
    assert_eq!(runs.load(Ordering::SeqCst), 2, "the first hook was replaced, not stacked");
    assert_eq!(replaced.load(Ordering::SeqCst), 1);
}

/// THE OTHER END OF THE SAME SWAP: the skeleton document's own CSS has to
/// declare the identical two colours, or the mapping above is testing a
/// promise the shipped asset does not keep. Read from the real file
/// rather than a copy, so an edit to one side that forgets the other
/// fails here instead of on the owner's screen.
#[test]
fn the_skeletons_background_matches_the_native_chrome_in_both_themes() {
    let skeleton = include_str!("../../shell-assets/studio-skeleton.html");
    let dark_declaration = format!("--skeleton-bg: {CHROME_BACKGROUND};");
    assert!(
        skeleton.contains(&dark_declaration),
        "expected the skeleton's default (:root) background to be exactly \
         CHROME_BACKGROUND ({CHROME_BACKGROUND}) — looked for {dark_declaration:?}"
    );
    let light_background = chrome_background_for_theme(Some(tauri::Theme::Light));
    let light_declaration = format!("--skeleton-bg: {light_background};");
    assert!(
        skeleton.contains(&light_declaration),
        "expected the skeleton's light-theme background to match \
         chrome_background_for_theme(Light) ({light_background}) — looked \
         for {light_declaration:?}"
    );
}

#[test]
fn browser_state_lives_under_its_own_directory_and_not_beside_codevalanches() {
    let user_data = Path::new(r"C:\Users\owner\AppData\Roaming\creator-desktop");
    let studio = webview_data_directory(user_data, "main-studio");
    assert!(studio.ends_with(Path::new("webview2").join("main-studio")));
    assert!(studio.starts_with(user_data));
    assert_ne!(
        studio,
        webview_data_directory(user_data, "user-browser"),
        "two labels must not name one browser store"
    );
}

#[test]
fn colours_reach_the_runtime_as_opaque_rgb() {
    assert_eq!(
        parse_color("#07090b"),
        Some(tauri::window::Color(0x07, 0x09, 0x0b, 255))
    );
}

// -----------------------------------------------------------------
// The window the owner actually looks at
// -----------------------------------------------------------------

/// THE FLAGS, PINNED BY NAME, ON THE WINDOW THAT SURVIVED.
///
/// The splash's equivalent test went with the splash, and the ghost it was
/// about cannot happen to a window that is never created. What outlives it
/// is the reason the ghost happened twice: compositor-visible decisions
/// living as builder literals that nobody re-reads. Each of these four
/// would be a defect the owner would see in one look:
/// transparency shows the desktop through the application, always-on-top
/// makes it impossible to put behind anything, `visible(true)` puts a blank
/// rectangle on screen before the first document commits — the same flash,
/// moved from 4.9 s to 0.25 s rather than removed — and an extension would
/// sit inside the one origin that holds the desktop authority.
#[test]
fn the_studio_window_asks_for_exactly_the_chrome_that_was_reviewed() {
    assert_eq!(
        studio_window_chrome(std::env::consts::OS),
        StudioWindowChrome {
            decorations: cfg!(target_os = "macos"),
            transparent: false,
            always_on_top: false,
            visible_before_first_paint: false,
            browser_extensions: false,
        }
    );
    // The builder reads the const; the const cannot call `titlebar_plan`.
    // If those two ever disagreed the window would be built with one shape
    // and tested against another, which is the failure mode this whole
    // pattern exists to remove.
    assert_eq!(STUDIO_CHROME, studio_window_chrome(std::env::consts::OS));
    // And the platform split itself, so a plan that stopped distinguishing
    // macOS is caught here rather than as a missing caption bar.
    assert!(studio_window_chrome("macos").decorations);
    assert!(!studio_window_chrome("windows").decorations);
    assert!(!studio_window_chrome("linux").decorations);
}

// -----------------------------------------------------------------
// Window first: the handoff
// -----------------------------------------------------------------

const PROXY_ORIGIN: &str = "http://127.42.43.44:43121";

fn studio_url() -> tauri::Url {
    tauri::Url::parse(&format!("{PROXY_ORIGIN}/studio")).expect("studio url")
}

/// THE PROPERTY WINDOW-FIRST TURNS ON.
///
/// The window now exists for seconds before there is a proxy, and its
/// navigation policy is the only thing standing between that window and
/// anywhere else. Unbound, it must admit nothing at all — not the origin it
/// will eventually be bound to, not a loopback address, not a file.
#[test]
fn an_unbound_window_admits_no_origin_whatsoever() {
    let handoff = StudioHandoff::default();
    for candidate in [
        "http://127.42.43.44:43121/studio",
        "http://127.0.0.1:3000/studio",
        "http://localhost/studio",
        "https://example.invalid/",
        "file:///C:/Windows/System32/",
    ] {
        let url = tauri::Url::parse(candidate).expect("candidate");
        assert!(
            !handoff.allows_proxy_origin(&url),
            "{candidate} was admitted before the runtime bound an origin"
        );
    }
}

#[test]
fn a_bound_window_admits_exactly_its_own_origin() {
    let handoff = StudioHandoff::default();
    handoff.bind(PROXY_ORIGIN, studio_url());
    assert!(handoff.allows_proxy_origin(&studio_url()));
    assert!(handoff.allows_proxy_origin(
        &tauri::Url::parse(&format!("{PROXY_ORIGIN}/studio/settings")).expect("path")
    ));
    for candidate in [
        // One port off, one scheme off, one host off, and the loopback the
        // proxy is NOT on. The origin comparison is exact.
        "http://127.42.43.44:43122/studio",
        "https://127.42.43.44:43121/studio",
        "http://127.0.0.1:43121/studio",
        "http://evil.example/studio",
    ] {
        let url = tauri::Url::parse(candidate).expect("candidate");
        assert!(
            !handoff.allows_proxy_origin(&url),
            "{candidate} was admitted by a window bound to {PROXY_ORIGIN}"
        );
    }
}

/// THE RACE, IN BOTH DIRECTIONS.
///
/// Two clocks decide when the Studio document is asked for: the skeleton
/// painting, and the bootstrap finishing. Cold, the skeleton wins by about
/// four seconds — but "about" is not a guarantee, and a shell that only
/// works in one order is a shell that hangs on the machine where the other
/// one happens. Whichever arrives SECOND issues the navigation, and it is
/// issued exactly once either way.
#[test]
fn the_studio_navigation_is_issued_once_whichever_clock_arrives_second() {
    // Skeleton first, then the runtime — the cold-boot order.
    let paint_first = StudioHandoff::default();
    paint_first.mark_painted();
    assert!(
        paint_first.pending_navigation().is_none(),
        "a painted window navigated before there was an origin to navigate to"
    );
    assert_eq!(
        paint_first.bind(PROXY_ORIGIN, studio_url()),
        Some(studio_url()),
        "binding the runtime behind a painted skeleton must issue the navigation"
    );
    assert!(
        paint_first.pending_navigation().is_none(),
        "the navigation was handed out twice"
    );

    // The runtime first, then the paint — the order a warm boot on a slow
    // WebView2 could produce.
    let bind_first = StudioHandoff::default();
    assert!(
        bind_first.bind(PROXY_ORIGIN, studio_url()).is_none(),
        "the window was navigated before its first frame was on screen"
    );
    bind_first.mark_painted();
    assert_eq!(
        bind_first.pending_navigation(),
        Some(studio_url()),
        "the first paint must issue a navigation the bind already parked"
    );
    assert!(bind_first.pending_navigation().is_none());
}

/// The window may not be walked to the Studio over a blank frame.
///
/// WebView2 keeps painting the current document until the next one commits,
/// which is the whole reason the skeleton exists — but only if there IS a
/// current document. Navigating before the first frame commits would leave
/// the window showing nothing for the length of the `/studio` load, which
/// is the 3.4 s the owner was complaining about wearing a different hat.
#[test]
fn nothing_is_navigated_until_the_first_frame_is_on_screen() {
    let handoff = StudioHandoff::default();
    handoff.bind(PROXY_ORIGIN, studio_url());
    for _ in 0..5 {
        assert!(handoff.pending_navigation().is_none());
    }
    handoff.mark_painted();
    assert!(handoff.pending_navigation().is_some());
}

/// The watchdog flag belongs to the window, not to the watchdog.
///
/// Under window-first the watchdog is armed in `attach_runtime`, seconds
/// after the callback that disarms it was built. If they stopped sharing a
/// flag, a Studio that loaded normally would still be torn down at the
/// deadline — a working application killed two minutes in.
#[test]
fn the_load_flag_is_shared_between_the_window_and_a_watchdog_armed_later() {
    let handoff = StudioHandoff::default();
    let armed_later = handoff.load_flag();
    assert!(!armed_later.load(Ordering::Acquire));
    handoff.loaded.store(true, Ordering::Release);
    assert!(
        armed_later.load(Ordering::Acquire),
        "the watchdog armed after the window would never see the page load"
    );
}

// -----------------------------------------------------------------
// The fatal document
// -----------------------------------------------------------------

fn fatal_url() -> tauri::Url {
    shell_document_url(STUDIO_FATAL_DOCUMENT).expect("fatal url")
}

/// THE BOUND ON THE WAIT, WHICH A REAL RUN PUT THERE.
///
/// Running a boot that fails immediately — a payload with no `server.js` —
/// on the built shell produced `main.fatal` at 4 ms, `window.created` at
/// 228 ms and the process gone at 4,375 ms, with the message in the log and
/// a skeleton on screen for the whole four seconds. The fatal path now waits
/// for a surface, and the two ends of that wait are what this pins:
///
/// - long enough to cover the window actually appearing (~250 ms measured,
///   with room for a machine that takes four times as long), or the wait
///   does nothing and the message is lost again;
/// - shorter than the hold, or the wait becomes the reason a failed launch
///   sits there, which is the same defect wearing a stopwatch.
#[test]
fn the_fatal_path_waits_for_a_surface_but_never_longer_than_it_shows_one() {
    const {
        assert!(FATAL_SURFACE_WAIT.as_millis() >= 1_000);
        assert!(FATAL_SURFACE_WAIT.as_millis() < teardown::FATAL_MESSAGE_HOLD.as_millis());
    }
}

#[test]
fn a_failed_boot_never_reveals_a_late_skeleton_beside_the_error() {
    assert!(show_after_load(false, false));
    assert!(!show_after_load(true, false));
    assert!(show_after_load(true, true));
}

/// The flag the wait reads is the one the first paint sets.
///
/// If these came apart, the fatal path would spend its whole bound waiting
/// for a paint that had already happened and then navigate anyway — which
/// works, but adds a second and a half to every late failure.
#[test]
fn the_fatal_path_reads_the_flag_the_first_paint_sets() {
    let handoff = StudioHandoff::default();
    assert!(!handoff.has_painted());
    handoff.mark_painted();
    assert!(handoff.has_painted());
}

#[test]
fn the_fatal_document_is_admitted_exactly_once() {
    let gate = StudioFatalGate::default();
    assert!(gate.allows_fatal_document(&fatal_url()));
    assert!(
        !gate.allows_fatal_document(&fatal_url()),
        "a window that has been told the boot failed may not navigate itself anywhere"
    );
}

/// The two local allowances are SEPARATE, and that is deliberate.
///
/// The skeleton's gate is spent on the first frame at ~263 ms. A late boot
/// failure happens after that, so a fatal teardown sharing the skeleton's
/// one allowance would find it already consumed and leave the skeleton
/// breathing over a dying process — the item-14 lie, in a new document.
#[test]
fn spending_the_first_frame_does_not_spend_the_fatal_allowance() {
    let skeleton = StudioSkeletonGate::default();
    let fatal = StudioFatalGate::default();
    assert!(skeleton.allows_first_paint(&skeleton_url()));
    assert!(
        fatal.allows_fatal_document(&fatal_url()),
        "the fatal document could not reach a window that had already painted"
    );
    // And neither gate ever admits the other's document.
    assert!(!skeleton.allows_first_paint(&fatal_url()));
    assert!(!fatal.allows_fatal_document(&skeleton_url()));
}

#[test]
fn nothing_but_that_exact_document_counts_as_the_fatal_document() {
    for candidate in [
        "http://tauri.localhost/studio-skeleton.html",
        "http://tauri.localhost/studio-fatal.html?code=x",
        "http://tauri.localhost/studio-fatal.html#x",
        "http://tauri.localhost:9/studio-fatal.html",
        "http://user@tauri.localhost/studio-fatal.html",
        "http://evil.example/studio-fatal.html",
        "https://tauri.localhost/studio-fatal.html",
    ] {
        let url = tauri::Url::parse(candidate).expect("candidate url");
        assert!(
            !StudioFatalGate::is_fatal(&url),
            "{candidate} must not be treated as the shell's fatal document"
        );
        assert!(!StudioFatalGate::default().allows_fatal_document(&url));
    }
}

/// Same constraint as the first frame, for a harder reason.
///
/// By the time this document is on screen the sidecar and the proxy are
/// already torn down and the process has four seconds left. A document that
/// waited on a font, a stylesheet or a script would spend some of those
/// four seconds failing to load and the user would watch a blank window
/// disappear.
#[test]
fn the_fatal_document_ships_in_the_bundle_and_fetches_nothing() {
    let asset = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("shell-assets")
        .join(STUDIO_FATAL_DOCUMENT);
    let body = std::fs::read_to_string(&asset)
        .unwrap_or_else(|error| panic!("{} unreadable: {error}", asset.display()));
    for offender in ["src=", "href=", "@import", "url(", "<script"] {
        assert!(
            !body.contains(offender),
            "the fatal document must fetch nothing and run nothing; found {offender}"
        );
    }
    // It has to SAY something. A bounded fatal teardown that shows a blank
    // window for four seconds is the same incident with better logging.
    assert!(body.contains("could not finish starting"));
    assert!(body.contains("main.log"));
}

// -----------------------------------------------------------------
// The Studio window's first frame
// -----------------------------------------------------------------

fn skeleton_url() -> tauri::Url {
    tauri::Url::parse(&format!(
        "{}://{}/{}",
        SHELL_DOCUMENT_ORIGIN.0, SHELL_DOCUMENT_ORIGIN.1, STUDIO_SKELETON_DOCUMENT
    ))
    .expect("skeleton url")
}

#[test]
fn the_first_frame_document_is_admitted_exactly_once() {
    let gate = StudioSkeletonGate::default();
    assert!(gate.allows_first_paint(&skeleton_url()));
    assert!(
        !gate.allows_first_paint(&skeleton_url()),
        "a window that has painted and moved to the proxy origin may never \
         be walked back to a local document"
    );
}

#[test]
fn nothing_but_that_exact_document_counts_as_the_first_frame() {
    for candidate in [
        "http://tauri.localhost/studio-fatal.html",
        "http://tauri.localhost/studio-skeleton.html?x=1",
        "http://tauri.localhost/studio-skeleton.html#x",
        "http://tauri.localhost:9/studio-skeleton.html",
        "http://user@tauri.localhost/studio-skeleton.html",
        "http://evil.example/studio-skeleton.html",
        "https://tauri.localhost/studio-skeleton.html",
    ] {
        let url = tauri::Url::parse(candidate).expect("candidate url");
        assert!(
            !StudioSkeletonGate::is_skeleton(&url),
            "{candidate} must not be treated as the Studio's own first frame"
        );
        assert!(!StudioSkeletonGate::default().allows_first_paint(&url));
    }
}

/// OWNER DECISION, 2026-09-21. The two clocks that reach this state share
/// one piece of it, so the EDGES are what it reports and a repeat of the
/// same edge is nothing.
#[test]
fn the_service_stopped_surface_reports_edges_and_never_an_ending() {
    let surface = ServiceStoppedSurface::default();
    assert!(!surface.is_showing());

    // Ordinary life: a boot, a crash, a recovery. Nothing on screen moves.
    for phase in ["starting", "healthy", "restarting", "healthy", "stopped"] {
        assert_eq!(
            surface.observe_phase(phase),
            ServiceStoppedAction::Nothing,
            "{phase} moved the window"
        );
    }
    assert!(!surface.is_showing());

    // The budget runs out. The terminal handler and the event sink both
    // see it; the first one to arrive shows the page.
    assert_eq!(
        surface.observe_phase("dead"),
        ServiceStoppedAction::ShowNotice
    );
    assert!(surface.is_showing());
    assert_eq!(surface.on_service_stopped(), ServiceStoppedAction::Nothing);
    assert_eq!(surface.observe_phase("dead"), ServiceStoppedAction::Nothing);

    // A restart that is on its way changes nothing: the page stays until
    // there is something behind it, so a failed attempt does not flash the
    // workspace at a runtime that is not there.
    assert_eq!(
        surface.observe_phase("restarting"),
        ServiceStoppedAction::Nothing
    );
    assert!(surface.is_showing());

    // It worked.
    assert_eq!(surface.observe_phase("healthy"), ServiceStoppedAction::Recover);
    assert!(!surface.is_showing());
    // And the next healthy frame is just a frame.
    assert_eq!(
        surface.observe_phase("healthy"),
        ServiceStoppedAction::Nothing
    );

    // Twice around, because a manual restart re-arms the ending.
    assert_eq!(surface.on_service_stopped(), ServiceStoppedAction::ShowNotice);
    assert_eq!(surface.observe_phase("healthy"), ServiceStoppedAction::Recover);
}

/// The whole vocabulary, exhaustively. This match is the guard: a variant
/// that ended the process would have to be added here, in a test whose
/// name says it must not exist.
#[test]
fn nothing_the_service_stopped_surface_can_ask_for_ends_the_application() {
    for action in [
        ServiceStoppedAction::Nothing,
        ServiceStoppedAction::ShowNotice,
        ServiceStoppedAction::Recover,
    ] {
        match action {
            // Each of these is a navigation, or nothing at all.
            ServiceStoppedAction::Nothing
            | ServiceStoppedAction::ShowNotice
            | ServiceStoppedAction::Recover => {}
        }
    }
}

/// The page the local server answers a navigation with while the service
/// is stopped ships in the bundle and reaches nothing, exactly like the
/// other two documents the shell can put on screen by itself.
///
/// WHAT CHANGED ON 2026-09-21, SECOND ROUND, AND WHAT DID NOT. The page now
/// carries one `href`, and this test used to forbid `href=` outright. The
/// rule it was written for — THIS PAGE FETCHES NOTHING — is unchanged and
/// is still the rule below: an `href` on an anchor is a destination a
/// person may choose to go to, not a subresource the engine goes and gets,
/// so the document still issues no request of its own. What replaced the
/// blanket ban is strictly more specific than the ban was: exactly one
/// `href`, its value pinned to the shell's own restart path, and that value
/// proven to be a relative same-origin path — no scheme, no host, not even
/// protocol-relative. `src=`, `@import` and `url(` are forbidden exactly as
/// before, because each of those IS a fetch.
#[test]
fn the_service_stopped_document_ships_in_the_bundle() {
    let asset = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("shell-assets")
        .join(crate::proxy::SERVICE_STOPPED_DOCUMENT);
    let body = std::fs::read_to_string(&asset)
        .unwrap_or_else(|error| panic!("{} unreadable: {error}", asset.display()));
    // The proxy serves this file through `proxy::stopped_page`, so the file on disk and the wire cannot drift.
    let served = crate::proxy::stopped_page::render(&body, crate::proxy::stopped_page::PageLanguage::English, false);
    assert_eq!(served, crate::proxy::service_stopped_page());
    for offender in ["src=", "@import", "url("] {
        assert!(
            !body.contains(offender),
            "the service-stopped page must fetch nothing; found {offender}"
        );
    }

    // Exactly one destination, and it is the one the shell answers itself.
    let hrefs: Vec<&str> = body
        .match_indices("href=\"")
        .map(|(offset, needle)| {
            let rest = &body[offset + needle.len()..];
            let end = rest.find('"').expect("the one href is quoted");
            &rest[..end]
        })
        .collect();
    assert_eq!(
        body.matches("href=").count(),
        1,
        "the page carries one control and no other destination"
    );
    assert_eq!(hrefs, vec![crate::proxy::SERVICE_RESTART_PATH]);
    let target = hrefs[0];
    assert!(
        target.starts_with('/') && !target.starts_with("//"),
        "{target:?} must be a relative same-origin path"
    );
    assert!(
        !target.contains(':'),
        "{target:?} must carry no scheme and no host"
    );
}

#[test]
fn the_first_frame_document_ships_in_the_bundle() {
    let asset = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("shell-assets")
        .join(STUDIO_SKELETON_DOCUMENT);
    let body = std::fs::read_to_string(&asset)
        .unwrap_or_else(|error| panic!("{} unreadable: {error}", asset.display()));
    // The whole point of a first frame is that it needs nothing else to
    // paint. A single external reference would put a round trip in front of
    // it, which is the defect this document exists to remove.
    for offender in ["src=", "href=", "@import", "url("] {
        assert!(
            !body.contains(offender),
            "the first frame must fetch nothing; found {offender}"
        );
    }
}
