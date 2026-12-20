use super::*;
use codevalanche_host_api::response::ResponseOutcome;

#[test]
fn text_apply_patch_preserves_eof_metadata_at_the_actual_native_dispatch() {
    for (target, diff, expected) in [
        (
            "old",
            "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n",
            "new",
        ),
        (
            "",
            "--- /dev/null\n+++ b/f\n@@ -0,0 +1 @@\n+created\n\\ No newline at end of file\n",
            "created",
        ),
        ("old\n", "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\n", "new\n"),
        (
            "old\ntail",
            "--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n-old\n+new\n tail\n\\ No newline at end of file\n",
            "new\ntail",
        ),
    ] {
        let reply = Kernels::new().dispatch(
            RequestId(1),
            HostRequest::TextApplyPatch {
                target: target.into(),
                diff: diff.into(),
                max_fuzz_lines: 0,
                max_offset_lines: 0,
            },
        );
        match reply.outcome {
            ResponseOutcome::Ok {
                response:
                    HostResponse::PatchApplied {
                        text,
                        applied,
                        rejected,
                        ..
                    },
            } => {
                assert_eq!((applied, rejected), (1, 0));
                assert_eq!(text.as_bytes(), expected.as_bytes());
            }
            other => panic!("unexpected reply {other:?}"),
        }
    }
}
