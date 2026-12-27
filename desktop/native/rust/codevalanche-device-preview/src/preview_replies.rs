//! HTTP-only. Keep ordered subtrees owned by the Android service intact.
use crate::android::route::Answer as AndroidAnswer;
use crate::ios::{
    controller::Frame,
    profiles::{Orientation, Theme},
    route::Answer as IosAnswer,
    simulator::Status,
};
use crate::ordered::Json;
use crate::preview_wire::{declare, emit, receipt, Field, Flag, Reply};

pub(crate) type Body = Json;
pub(crate) fn object() -> Body {
    Json::object()
}
pub(crate) fn array(values: Vec<Body>) -> Body {
    Json::Array(values)
}
pub(crate) fn put(out: &mut Body, key: &str, value: Body) {
    out.set(key, value);
}

receipt!(Issue {
    code: &'static str => "code", path: Vec<&'static str> => "path", message: &'static str => "message",
});
receipt!(Invalid {
    ok: Flag<false> => "ok", error: &'static str => "error", issues: Vec<Issue> => "issues",
});
fn invalid(error: &'static str) -> Invalid {
    Invalid {
        ok: Flag,
        error,
        issues: vec![Issue {
            code: "invalid_json",
            path: vec![],
            message: crate::android::route::INVALID_JSON,
        }],
    }
}

receipt!(Device<'a> {
    udid: &'a str => "udid", name: &'a str => "name", state: &'a str => "state",
    available: Flag<true> => "isAvailable",
});
receipt!(Devices<'a> { available: bool => "available", devices: Vec<Device<'a>> => "devices", });
impl Field for Orientation {
    fn write(self) -> Body {
        self.name().into()
    }
    #[cfg(test)]
    fn schema() -> serde_json::Value {
        serde_json::json!({"enum":[Self::Portrait.name(), Self::Landscape.name()]})
    }
}
impl Field for Theme {
    fn write(self) -> Body {
        self.name().into()
    }
    #[cfg(test)]
    fn schema() -> serde_json::Value {
        serde_json::json!({"enum":[Self::Light.name(), Self::Dark.name()]})
    }
}

receipt!(Selection<'a> {
    model: &'a str => "model", orientation: Orientation => "orientation", theme: Theme => "theme",
});
receipt!(Picture<'a> {
    observation: &'a str => "observationId", image: &'a str => "image",
    width: u64 => "width", height: u64 => "height", selection: Selection<'a> => "selection",
    captured: u64 => "capturedAt",
    ; active: bool => "agentActive",
});
receipt!(Captured<'a> {
    ok: Flag<true> => "ok", workspace: &'a str => "workspaceId", frame: Picture<'a> => "frame",
});
receipt!(Unavailable<'a> { ok: Flag<false> => "ok", error: &'a str => "error", });
declare!(IosRead { "devices": Devices<'_> });
declare!(IosEdit { "frame": Captured<'_>, "failure": Unavailable<'_>, "invalid": Invalid });

fn ios<R>(status: u16, reply: impl Reply<R>, no_store: bool) -> IosAnswer {
    let (status, data) = emit::<R>(status, reply);
    IosAnswer {
        status,
        body: data.render(),
        no_store,
    }
}
pub(crate) fn devices(status: &Status) -> IosAnswer {
    let devices = status
        .devices
        .iter()
        .map(|d| Device {
            udid: &d.udid,
            name: &d.name,
            state: &d.state,
            available: Flag,
        })
        .collect();
    ios::<IosRead>(
        200,
        Devices {
            available: status.available,
            devices,
        },
        true,
    )
}
pub(crate) fn frame(workspace: &str, frame: &Frame) -> IosAnswer {
    let selection = Selection {
        model: &frame.selection.model,
        orientation: frame.selection.orientation,
        theme: frame.selection.theme,
    };
    let frame = Picture {
        observation: &frame.observation_id,
        image: &frame.image,
        width: frame.width.into(),
        height: frame.height.into(),
        selection,
        captured: frame.captured_at,
        active: frame.agent_active,
    };
    ios::<IosEdit>(
        200,
        Captured {
            ok: Flag,
            workspace,
            frame,
        },
        true,
    )
}
pub(crate) fn ios_error(status: u16, error: &str) -> IosAnswer {
    ios::<IosEdit>(status, Unavailable { ok: Flag, error }, false)
}
pub(crate) fn ios_invalid() -> IosAnswer {
    ios::<IosEdit>(400, invalid("ios_action_invalid"), false)
}

#[cfg(test)]
#[path = "preview_tests/projections.rs"]
mod projections;

macro_rules! projection {
    ($name:ident, $schema:ident) => {
        pub(crate) struct $name(Json);
        impl Field for $name {
            fn write(self) -> Json {
                self.0
            }
            #[cfg(test)]
            fn schema() -> serde_json::Value {
                projections::$schema()
            }
        }
    };
}
projection!(StatusData, status);
projection!(PlanData, plan);
projection!(ActionData, result);
receipt!(AndroidStatus { ok: Flag<true> => "ok", status: StatusData => "status", });
receipt!(AndroidPlan { ok: Flag<true> => "ok", plan: PlanData => "plan", });
receipt!(AndroidResult { ok: Flag<true> => "ok", result: ActionData => "result", });
receipt!(Denied { ok: Flag<false> => "ok", code: &'static str => "code", });
receipt!(StreamFrame<'a> {
    width: u64 => "width", height: u64 => "height",
    data_base64: &'a str => "dataBase64", sequence: u64 => "sequence",
});
declare!(AndroidRead { "status": AndroidStatus, "failure": Denied, "frame": StreamFrame<'_> });
declare!(AndroidEdit {
    "status": AndroidStatus, "failure": Denied, "plan": AndroidPlan, "result": AndroidResult, "invalid": Invalid,
});

fn android<R>(status: u16, reply: impl Reply<R>) -> AndroidAnswer {
    let (status, data) = emit::<R>(status, reply);
    AndroidAnswer {
        status,
        body: data.render(),
    }
}
pub(crate) fn status<R>(data: Json) -> AndroidAnswer
where
    AndroidStatus: Reply<R>,
{
    android::<R>(
        200,
        AndroidStatus {
            ok: Flag,
            status: StatusData(data),
        },
    )
}
pub(crate) fn denied<R>(code: &'static str) -> AndroidAnswer
where
    Denied: Reply<R>,
{
    let status = if matches!(code, "permission" | "consent" | "licence") {
        403
    } else {
        409
    };
    android::<R>(status, Denied { ok: Flag, code })
}
pub(crate) fn android_invalid() -> AndroidAnswer {
    android::<AndroidEdit>(400, invalid("android.input"))
}
pub(crate) fn plan(data: Json) -> AndroidAnswer {
    android::<AndroidEdit>(
        200,
        AndroidPlan {
            ok: Flag,
            plan: PlanData(data),
        },
    )
}
pub(crate) fn result(data: Json) -> AndroidAnswer {
    android::<AndroidEdit>(
        200,
        AndroidResult {
            ok: Flag,
            result: ActionData(data),
        },
    )
}

#[cfg(test)]
#[path = "preview_reply_tests.rs"]
mod tests;
