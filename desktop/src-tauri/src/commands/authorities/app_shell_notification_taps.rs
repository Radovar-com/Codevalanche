//! Windows reports a tap while a toast is visible, Linux while its server
//! keeps the notification, macOS until it leaves Notification Center. Its only extra is a random, single-use key. The Studio destination stays in this process.
use super::{NotificationPresenter, DEDUPLICATION_WINDOW};
use crate::desktop_integration::studio_inbox::InboxMessage;
use crate::proxy::cookies::{now_ms, SessionCookieJar};
use std::{collections::VecDeque, sync::{Arc, Mutex}};
use tauri_plugin_notification::{ActionPerformed, NotificationBuilder, NotificationExt as _};
use uuid::Uuid;

/// The OS notification surface, through the Tauri notification plugin.
///
/// ITEM 12. The title and body are the host's own generic copy (or the copy
/// plus a workspace name the user chose to allow); nothing a renderer sent is
/// used as text. Only a failure to BUILD the notification returns `Err`
/// (`native_notification_delivery_failed`). Audit N4: the plugin's `show()`
/// hands the toast to the OS in a background task and drops the OS answer, so
/// a toast the OS refuses still reports `delivered: true`. The renderer acts
/// only on `ok` and `playSound`, never on `delivered`.
pub(crate) fn presenter(
    app: tauri::AppHandle,
    jar: Arc<SessionCookieJar>,
) -> NotificationPresenter {
    let show = bind(app.clone(), jar);
    Arc::new(move |title, body, href| {
        let toast = app.notification().builder().title(title).body(body);
        show(toast, href).map_err(|error| {
            crate::shell_log!(Warn, "notification_show_failed:{error}");
        })
    })
}

const TAP_KEY: &str = "studioTap";
/// The notification library waits for a click on macOS only when the notification
/// offers an action. This one has no title, so macOS draws no button for it.
#[cfg(target_os = "macos")]
const CLICKABLE: &str = "studioClick";

struct Destination {
    epoch: Uuid,
    href: String,
}

impl Destination {
    fn open(self, current: Option<Uuid>) -> Option<InboxMessage> {
        (current == Some(self.epoch)).then_some(InboxMessage::Open { href: self.href })
    }
}

#[derive(Default)]
struct Taps(Mutex<VecDeque<(Uuid, Destination)>>);

impl Taps {
    fn remember(&self, href: &str, epoch: Uuid) -> Option<Uuid> {
        let mut pending = self.0.lock().ok()?;
        if pending.len() >= DEDUPLICATION_WINDOW {
            pending.pop_front();
        }
        let key = Uuid::new_v4();
        pending.push_back((
            key,
            Destination {
                epoch,
                href: href.to_owned(),
            },
        ));
        Some(key)
    }

    fn take(&self, key: Uuid) -> Option<Destination> {
        let mut pending = self.0.lock().ok()?;
        let index = pending.iter().position(|(id, _)| *id == key)?;
        pending.remove(index).map(|(_, dest)| dest)
    }

    fn clicked(&self, event: &ActionPerformed) -> Option<Destination> {
        if event.action_id() != "tap" {
            return None;
        }
        let key = event.notification()?.extra().get(TAP_KEY)?.as_str()?;
        self.take(Uuid::parse_str(key).ok()?)
    }
}

fn session(jar: &SessionCookieJar) -> Option<Uuid> {
    jar.current_bound(now_ms())
        .map(|(_, context)| context.opaque_id())
}

fn bind(
    app: tauri::AppHandle,
    jar: Arc<SessionCookieJar>,
) -> impl Fn(NotificationBuilder<tauri::Wry>, Option<&str>) -> tauri_plugin_notification::Result<()>
{
    let taps = Arc::new(Taps::default());
    let clicks = taps.clone();
    let handle = app.clone();
    let current = jar.clone();
    let registered = app
        .notification()
        .on_action(move |event| {
            let Some(destination) = clicks.clicked(event) else {
                return;
            };
            let studio = handle.clone();
            let jar = current.clone();
            let _ = handle.run_on_main_thread(move || {
                let Some(message) = destination.open(session(&jar)) else {
                    return;
                };
                crate::desktop_integration::show_studio(&studio);
                // The first background notice just raises the existing window.
                if !matches!(&message, InboxMessage::Open { href } if href == crate::desktop_integration::background::BACKGROUND_NOTICE) {
                    crate::desktop_integration::studio_inbox::deliver(&studio, message);
                }
            });
        })
        .is_ok();
    #[cfg(target_os = "macos")]
    let _ = app.notification().register_action_types(vec![tauri_plugin_notification::ActionType::builder(CLICKABLE)
        .actions(vec![tauri_plugin_notification::Action::builder("tap", "").build()])
        .build()]);
    move |mut builder: NotificationBuilder<tauri::Wry>, href: Option<&str>| {
        let token = href
            .filter(|_| registered)
            .and_then(|href| taps.remember(href, session(&jar)?));
        if let Some(key) = token {
            builder = builder.extra(TAP_KEY, key);
            #[cfg(target_os = "macos")]
            {
                builder = builder.action_type_id(CLICKABLE);
            }
        }
        builder.show().inspect_err(|_| {
            if let Some(key) = token {
                taps.take(key);
            }
        })
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::commands::authorities::app_shell::studio_href;
    use serde_json::json;
    use tauri_plugin_notification::NotificationData;

    fn action(kind: &str, key: &str) -> ActionPerformed {
        let data: NotificationData = serde_json::from_value(json!({
            "extra": { (TAP_KEY): key, "href": "https://ignored.invalid/" }
        }))
        .unwrap();
        serde_json::from_value(json!({"actionId": kind, "notification": data})).unwrap()
    }

    pub(in super::super) fn assert_mission_taps(hrefs: &[String]) {
        let taps = Taps::default();
        let epoch = Uuid::new_v4();
        let events: Vec<_> = hrefs
            .iter()
            .map(|href| {
                let key = taps.remember(href, epoch).unwrap().to_string();
                assert!(taps.clicked(&action("dismiss", &key)).is_none());
                let event = action("tap", &key);
                assert!(!serde_json::to_string(&event).unwrap().contains("ws%3Aone"));
                event
            })
            .collect();
        assert!(taps
            .clicked(&action("tap", "/studio?workspaceId=other"))
            .is_none());
        assert!(taps
            .clicked(&action("tap", &Uuid::new_v4().to_string()))
            .is_none());
        for (index, conversation) in [(2, "lead%3Aone"),
            (0, "c3#projects-native-request-run-decision%3Aapproval%3Aap%5F1"), (1, "c6#projects-native-request-run-decision%3Aapproval%3Aap%5F2")] {
            let event = &events[index];
            let message = taps.clicked(event).unwrap().open(Some(epoch)).unwrap();
            assert_eq!(
                message,
                InboxMessage::Open {
                    href: format!("/studio?workspaceId=ws%3Aone&conversationId={conversation}"),
                }
            );
            let script = crate::desktop_integration::studio_inbox::delivery_script(&message);
            assert!(script.contains("codevalanche-desktop-inbox"));
            println!("synthetic-studio-tap {script}");
            assert!(taps.clicked(event).is_none());
        }
        for changed in [None, Some(Uuid::new_v4())] {
            let key = taps.remember(&studio_href("old", "chat"), epoch).unwrap();
            let event = action("tap", &key.to_string());
            assert!(taps.clicked(&event).unwrap().open(changed).is_none());
            assert!(taps.clicked(&event).is_none());
        }
    }

    #[test]
    fn failed_and_evicted_toasts_have_no_destination() {
        let taps = Taps::default();
        let epoch = Uuid::new_v4();
        let href = studio_href("ws_1", "c1");
        let failed = taps.remember(&href, epoch).unwrap();
        taps.take(failed);
        assert!(taps.clicked(&action("tap", &failed.to_string())).is_none());
        let oldest = taps.remember(&href, epoch).unwrap();
        for _ in 0..DEDUPLICATION_WINDOW {
            taps.remember(&href, epoch).unwrap();
        }
        assert!(taps.take(oldest).is_none());
        assert_eq!(taps.0.lock().unwrap().len(), DEDUPLICATION_WINDOW);
    }
}
