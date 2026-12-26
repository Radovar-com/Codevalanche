//! Windows Core Audio, on a private MTA. Only per-application session
//! controls are opened. No endpoint volume, mute changes or captured audio.
use std::{
    collections::{HashMap, HashSet},
    sync::mpsc::{Receiver, RecvTimeoutError},
    time::{Duration, Instant},
};
use windows::{
    core::{Interface, Result, PWSTR},
    Media::{
        Control::{
            GlobalSystemMediaTransportControlsSessionManager as MediaManager,
            GlobalSystemMediaTransportControlsSessionPlaybackStatus as Status,
        },
        MediaPlaybackType,
    },
    Win32::{
        Foundation::{CloseHandle, S_FALSE},
        Media::Audio::*,
        System::{
            Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_ALL},
            Threading::{
                OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
                PROCESS_QUERY_LIMITED_INFORMATION,
            },
            WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
        },
    },
};

use super::EXPIRE;
const SCAN: Duration = Duration::from_millis(1000);
const FRAME: Duration = Duration::from_millis(20);

fn player(name: &str) -> bool {
    matches!(
        name,
        "spotify.exe"
            | "musicbee.exe"
            | "foobar2000.exe"
            | "aimp.exe"
            | "winamp.exe"
            | "vlc.exe"
            | "wmplayer.exe"
            | "microsoft.media.player.exe"
            | "music.ui.exe"
            | "applemusic.exe"
            | "itunes.exe"
            | "tidal.exe"
            | "deezer.exe"
            | "amazon music.exe"
            | "qobuz.exe"
            | "dopamine.exe"
    )
}

fn browser(name: &str) -> bool {
    matches!(
        name,
        "chrome.exe" | "msedge.exe" | "firefox.exe" | "brave.exe" | "vivaldi.exe"
    )
}

// Browser audio can be shared with a call. Require an unambiguous music
// session in Windows media controls, one render stream group and no mic use.
fn music_browsers(manager: &MediaManager) -> HashSet<String> {
    let mut names = HashSet::new();
    if let Ok(sessions) = manager.GetSessions() {
        for session in sessions {
            let Ok(info) = session.GetPlaybackInfo() else {
                continue;
            };
            if info.PlaybackStatus() != Ok(Status::Playing)
                || info.PlaybackType().and_then(|kind| kind.Value()) != Ok(MediaPlaybackType::Music)
            {
                continue;
            }
            let Ok(source) = session.SourceAppUserModelId() else {
                continue;
            };
            let source = source.to_string().to_ascii_lowercase();
            let name = match source.split('.').next().unwrap_or("") {
                "chrome" => "chrome.exe",
                "msedge" => "msedge.exe",
                "firefox" => "firefox.exe",
                "brave" => "brave.exe",
                "vivaldi" => "vivaldi.exe",
                _ => continue,
            };
            names.insert(name.into());
        }
    }
    names
}

fn process_name(pid: u32) -> Option<String> {
    if pid == 0 || pid == std::process::id() {
        return None;
    }
    let mut path = [0u16; 1024];
    let mut len = path.len() as u32;
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let read = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(path.as_mut_ptr()),
            &mut len,
        );
        let _ = CloseHandle(handle);
        read.ok()?;
    }
    let path = String::from_utf16(&path[..len as usize]).ok()?;
    Some(path.rsplit('\\').next()?.to_ascii_lowercase())
}

fn active(device: &IMMDevice) -> Result<Vec<IAudioSessionControl2>> {
    unsafe {
        let manager: IAudioSessionManager2 = device.Activate(CLSCTX_ALL, None)?;
        let sessions = manager.GetSessionEnumerator()?;
        let mut result = Vec::new();
        for index in 0..sessions.GetCount()? {
            let Ok(session) = sessions
                .GetSession(index)
                .and_then(|s| s.cast::<IAudioSessionControl2>())
            else {
                continue;
            };
            if session.GetState() == Ok(AudioSessionStateActive)
                && session.IsSystemSoundsSession() == S_FALSE
            {
                result.push(session);
            }
        }
        Ok(result)
    }
}

fn instance(session: &IAudioSessionControl2) -> Option<String> {
    unsafe {
        let id = session.GetSessionInstanceIdentifier().ok()?;
        if id.is_null() {
            return None;
        }
        let name = id.to_string().ok();
        CoTaskMemFree(Some(id.as_ptr().cast()));
        name.filter(|id| !id.is_empty())
    }
}

fn capturing(devices: &IMMDeviceEnumerator) -> Result<HashSet<String>> {
    let mut names = HashSet::new();
    unsafe {
        let mics = devices.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE)?;
        for i in 0..mics.GetCount()? {
            for s in active(&mics.Item(i)?)? {
                if let Some(name) = process_name(s.GetProcessId()?) {
                    names.insert(name);
                }
            }
        }
    }
    Ok(names)
}

type Sessions = HashMap<String, ISimpleAudioVolume>;
fn music(devices: &IMMDeviceEnumerator, manager: Option<&MediaManager>) -> Result<Sessions> {
    let device = unsafe { devices.GetDefaultAudioEndpoint(eRender, eMultimedia)? };
    let mut players = HashMap::new();
    let mut tabs = HashMap::<String, Vec<_>>::new();
    for session in active(&device)? {
        let Some(name) = unsafe { session.GetProcessId() }
            .ok()
            .and_then(process_name)
        else {
            continue;
        };
        if player(&name) {
            if let (Some(id), Ok(volume)) = (instance(&session), session.cast()) {
                players.insert(id, volume);
            }
        } else if browser(&name) {
            tabs.entry(name).or_default().push(session);
        }
    }
    if !tabs.is_empty() {
        if let Some(media) = manager {
            let playing = music_browsers(media);
            if !playing.is_empty() {
                if let Ok(mics) = capturing(devices) {
                    for (name, sessions) in tabs {
                        if sessions.len() == 1 && playing.contains(&name) && !mics.contains(&name) {
                            if let (Some(id), Ok(volume)) =
                                (instance(&sessions[0]), sessions[0].cast())
                            {
                                players.insert(id, volume);
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(players)
}

struct Level {
    volume: ISimpleAudioVolume,
    original: f32,
    last: f32,
    from: f32,
    since: Instant,
    lowering: bool,
    done: bool,
}

impl Level {
    fn new(volume: ISimpleAudioVolume, now: Instant) -> Option<Self> {
        let original = unsafe {
            if volume.GetMute().ok()?.as_bool() {
                return None;
            }
            volume.GetMasterVolume().ok()?
        };
        if !(0.0..=1.0).contains(&original) || original == 0.0 {
            return None;
        }
        Some(Self {
            volume,
            original,
            last: original,
            from: original,
            since: now,
            lowering: true,
            done: false,
        })
    }

    fn set(&mut self, value: f32) -> bool {
        unsafe {
            // The mixer's current setting belongs to the person if it changed.
            if self.volume.GetMasterVolume().ok() != Some(self.last) {
                return false;
            }
            if self
                .volume
                .SetMasterVolume(value, std::ptr::null())
                .is_err()
            {
                return false;
            }
            self.last = value;
        }
        true
    }

    fn fade(&mut self, now: Instant, lower: bool) -> bool {
        if lower != self.lowering {
            self.lowering = lower;
            self.from = self.last;
            self.since = now;
            self.done = false;
        }
        if self.done {
            return true;
        }
        let (target, seconds) = if lower {
            (self.original * 0.3, 0.18)
        } else {
            (self.original, 0.72)
        };
        let t = (now.duration_since(self.since).as_secs_f32() / seconds).min(1.0);
        self.done = t >= 1.0;
        self.set(if self.done {
            target
        } else {
            self.from + (target - self.from) * t * t * (3.0 - 2.0 * t)
        })
    }
}
impl Drop for Level {
    fn drop(&mut self) {
        if self.last != self.original {
            self.set(self.original);
        }
    }
}

#[derive(Default)]
struct Mix {
    levels: HashMap<String, Level>,
    manual: HashSet<String>,
    wanted: HashSet<String>,
}
impl Mix {
    fn select(&mut self, sessions: Sessions, now: Instant) {
        self.wanted = sessions.keys().cloned().collect();
        for (id, volume) in sessions {
            if !self.manual.contains(&id) && !self.levels.contains_key(&id) {
                if let Some(level) = Level::new(volume, now) {
                    self.levels.insert(id, level);
                }
            }
        }
    }
    fn tick(&mut self, now: Instant) -> bool {
        let mut moving = false;
        self.levels.retain(|id, level| {
            let lower = self.wanted.contains(id);
            if !level.fade(now, lower) {
                self.manual.insert(id.clone());
                return false;
            }
            moving |= !level.done;
            lower || !level.done
        });
        moving
    }
}

// Piped lifetime plus a watchdog for a suspended or crashed renderer. Once
// released, keep the same controller around briefly for a quick pause/resume.
fn follow(rx: Receiver<bool>, mut scan: impl FnMut() -> Sessions) {
    let mut mix = Mix::default();
    let mut until = Instant::now() + EXPIRE;
    let mut next = Instant::now();
    let mut on = true;
    let mut closed = false;
    loop {
        let now = Instant::now();
        if on && now >= until {
            on = false;
            closed = true;
        }
        if on && now >= next {
            mix.select(scan(), now);
            next = now + SCAN;
        }
        if !on {
            mix.wanted.clear();
        }
        let moving = mix.tick(now);
        if !on && !moving {
            mix.manual.clear();
            if closed || now >= until {
                break;
            }
        }
        let wait = if moving {
            FRAME
        } else if on {
            next.min(until).saturating_duration_since(now)
        } else {
            until.saturating_duration_since(now)
        };
        if closed {
            std::thread::sleep(wait);
            continue;
        }
        match rx.recv_timeout(wait) {
            Ok(active) => {
                if active && !on {
                    next = Instant::now()
                }
                on = active;
                until = Instant::now() + EXPIRE;
            }
            Err(RecvTimeoutError::Disconnected) => {
                closed = true;
                on = false;
            }
            Err(RecvTimeoutError::Timeout) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::Read,
        process::{Command, Stdio},
        sync::mpsc,
        thread,
    };
    use windows::core::GUID;

    #[test]
    fn only_dedicated_players_or_separately_verified_browsers() {
        for name in ["spotify.exe", "vlc.exe", "musicbee.exe", "applemusic.exe"] {
            assert!(player(name));
        }
        for name in [
            "msedgewebview2.exe",
            "teams.exe",
            "discord.exe",
            "zoom.exe",
            "codevalanche.exe",
            "spotify.exe.bak",
            "system",
        ] {
            assert!(!player(name) && !browser(name));
        }
        assert!(browser("chrome.exe") && !player("chrome.exe"));
    }

    // Only the child of the explicitly requested probe: a copy of
    // `silent_other_process` started with `CV_SILENT_FIXTURE`. No sound
    // samples, a random private session and no persistent mixer settings.
    fn silent_player() -> Result<()> {
        unsafe {
            RoInitialize(RO_INIT_MULTITHREADED)?;
            let devices: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let device = devices.GetDefaultAudioEndpoint(eRender, eMultimedia)?;
            let client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
            let format = client.GetMixFormat()?;
            let group = GUID::new()?;
            let result = client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_NOPERSIST,
                1_000_000,
                0,
                format,
                Some(&group),
            );
            CoTaskMemFree(Some(format.cast()));
            result?;
            let volume: ISimpleAudioVolume = client.GetService()?;
            volume.SetMasterVolume(0.8, std::ptr::null())?;
            client.Start()?;
            let mut end = [0];
            let _ = std::io::stdin().read(&mut end);
            client.Stop()?;
        }
        Ok(())
    }

    fn fixture_only(devices: &IMMDeviceEnumerator, pid: u32) -> Sessions {
        let device = unsafe { devices.GetDefaultAudioEndpoint(eRender, eMultimedia) }.unwrap();
        active(&device)
            .unwrap()
            .into_iter()
            .filter(|s| unsafe { s.GetProcessId() } == Ok(pid))
            .filter_map(|s| Some((instance(&s)?, s.cast().ok()?)))
            .collect()
    }

    #[test]
    #[ignore = "requires a Windows playback endpoint; touches only the explicit silent child"]
    fn silent_other_process() -> Result<()> {
        if std::env::var_os("CV_SILENT_FIXTURE").is_some() {
            return silent_player();
        }
        unsafe { RoInitialize(RO_INIT_MULTITHREADED)? };
        let devices: IMMDeviceEnumerator =
            unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)? };
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--ignored",
                "--exact",
                "voice::media_focus::mixer::tests::silent_other_process",
                "--nocapture",
            ])
            .env("CV_SILENT_FIXTURE", "1")
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let pid = child.id();
        let start = Instant::now();
        let volume = loop {
            if let Some((_, volume)) = fixture_only(&devices, pid).into_iter().next() {
                break volume;
            }
            assert!(
                start.elapsed() < Duration::from_secs(5),
                "missing test session"
            );
            thread::sleep(FRAME);
        };
        let read = || unsafe { volume.GetMasterVolume().unwrap() };
        let wait = |target: f32| {
            let now = Instant::now();
            let mut samples = vec![read()];
            while (read() - target).abs() > 0.0001 && now.elapsed() < Duration::from_secs(3) {
                thread::sleep(FRAME);
                samples.push(read());
            }
            println!(
                "elapsed_ms={} samples={samples:?}",
                now.elapsed().as_millis()
            );
            assert!((read() - target).abs() < 0.0001);
        };
        assert_eq!(read(), 0.8);
        let (tx, rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            unsafe { RoInitialize(RO_INIT_MULTITHREADED).unwrap() };
            let devices: IMMDeviceEnumerator =
                unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).unwrap() };
            follow(rx, || fixture_only(&devices, pid));
        });
        wait(0.24);
        tx.send(false).unwrap();
        wait(0.8);
        tx.send(true).unwrap();
        wait(0.24);
        drop(tx); // the owner exited without a release
        wait(0.8);
        worker.join().unwrap();

        let mut mix = Mix::default();
        let now = Instant::now();
        mix.select(fixture_only(&devices, pid), now);
        mix.tick(now + SCAN);
        wait(0.24);
        unsafe { volume.SetMasterVolume(0.6, std::ptr::null())? };
        mix.wanted.clear();
        mix.tick(now + SCAN + FRAME);
        mix.select(fixture_only(&devices, pid), now + SCAN * 2);
        mix.tick(now + SCAN * 3);
        drop(mix);
        assert_eq!(read(), 0.6);
        println!("manual={}", read());
        drop(child.stdin.take());
        assert!(child.wait().unwrap().success());
        Ok(())
    }
}

pub(super) fn run(rx: Receiver<bool>) {
    if unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_err() {
        return;
    }
    if let Ok(devices) =
        unsafe { CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL) }
    {
        let request = MediaManager::RequestAsync().ok();
        let mut manager = None;
        follow(rx, || {
            if manager.is_none() {
                manager = request.as_ref().and_then(|r| r.GetResults().ok())
            }
            music(&devices, manager.as_ref()).unwrap_or_default()
        });
    }
    unsafe { RoUninitialize() };
}
