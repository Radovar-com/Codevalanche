
    use super::*;
    use codevalanche_host_api::request::{
        PriorSplice, WireConversationSearchMessage, WireDiffPresentation,
    };
    use codevalanche_host_api::response::ResponseOutcome;

    fn run(request: HostRequest) -> ResponseEnvelope {
        Kernels::new().dispatch(RequestId(1), request)
    }

    fn ok(request: HostRequest) -> HostResponse {
        match run(request).outcome {
            ResponseOutcome::Ok { response } => response,
            ResponseOutcome::Err { error } => panic!("expected success, got {error:?}"),
        }
    }

    fn err(request: HostRequest) -> WireError {
        match run(request).outcome {
            ResponseOutcome::Err { error } => error,
            ResponseOutcome::Ok { response } => panic!("expected refusal, got {response:?}"),
        }
    }

    fn conversation_search_span(hit: &WireConversationSearchHit) -> String {
        let units = hit.snippet.encode_utf16()
            .skip(hit.snippet_match_start)
            .take(hit.snippet_match_length)
            .collect::<Vec<_>>();
        String::from_utf16(&units).expect("published coordinates preserve scalar boundaries")
    }

    /// A case-sensitive literal needle.
    ///
    /// A helper rather than the struct literal at each call site so that adding
    /// the next matching knob to `WireNeedle` does not silently change what a
    /// dozen unrelated tests are asking for. `case_insensitive` arrived without
    /// one and left this module unable to compile, which is how the whole test
    /// module went dark under a gate that only runs the kernel workspace.
    fn needle_literal(text: &str) -> WireNeedle {
        WireNeedle::Literal {
            text: text.into(),
            case_insensitive: false,
        }
    }

    #[test]
    fn a_diff_reports_its_counts_and_is_not_degraded_for_a_small_edit() {
        let response = ok(HostRequest::TextDiff {
            old: "alpha\nbravo\ncharlie\n".into(),
            new: "alpha\nBRAVO\ncharlie\n".into(),
            options: WireDiffPresentation::default(),
        });
        match response {
            HostResponse::Diff {
                equal_lines,
                inserted_lines,
                deleted_lines,
                degraded,
                ..
            } => {
                assert_eq!(equal_lines, 2);
                assert_eq!(inserted_lines, 1);
                assert_eq!(deleted_lines, 1);
                assert!(!degraded);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn format_then_apply_reproduces_the_new_document() {
        let old = "one\ntwo\nthree\nfour\n";
        let new = "one\nTWO\nthree\nFOUR\n";
        let patch = match ok(HostRequest::TextFormatPatch {
            old_path: "a/x".into(),
            new_path: "b/x".into(),
            old: old.into(),
            new: new.into(),
            options: WireDiffPresentation::default(),
        }) {
            HostResponse::Patch { diff, hunks } => {
                assert!(hunks >= 1);
                diff
            }
            other => panic!("unexpected {other:?}"),
        };
        match ok(HostRequest::TextApplyPatch {
            target: old.into(),
            diff: patch,
            max_fuzz_lines: 0,
            max_offset_lines: 0,
        }) {
            HostResponse::PatchApplied {
                text,
                applied,
                rejected,
                ..
            } => {
                assert_eq!(text, new, "the round trip must reproduce the new document");
                assert!(applied >= 1);
                assert_eq!(rejected, 0);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn a_malformed_patch_is_refused_with_the_text_kernel_code() {
        let error = err(HostRequest::TextApplyPatch {
            target: "a\n".into(),
            diff: "@@ this is not a hunk header @@\n".into(),
            max_fuzz_lines: 0,
            max_offset_lines: 0,
        });
        assert_eq!(error.kernel, "text");
        assert_eq!(error.code, "malformed_diff");
        assert!(error.caller_fixable);
    }

    #[test]
    fn a_literal_search_reports_spans_lines_and_a_step_count() {
        match ok(HostRequest::TextSearch {
            subject: "alpha\nbravo\nalpha\n".into(),
            needle: needle_literal("alpha"),
            max_matches: None,
            whole_word: false,
        }) {
            HostResponse::Matches {
                matches,
                truncated,
                steps,
            } => {
                assert_eq!(matches.len(), 2);
                assert_eq!(matches[0].line, 1);
                assert_eq!(matches[1].line, 3);
                assert_eq!(matches[0].text, "alpha");
                assert!(!truncated);
                assert!(steps > 0, "the step count must be real");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn a_case_insensitive_search_finds_a_width_changing_capital_and_spans_the_original() {
        // I5 at the wire. `\u{212A}` KELVIN SIGN lowercases to a plain `k` and
        // costs three bytes where the `k` costs one, so a span taken from the
        // folded copy is two bytes short of where the match really is — and the
        // consumer of `utf16Start`/`utf16End` is the product's search-replace,
        // which splices edits at exactly those indices.
        let subject = "100 \u{212A} of ice and a NEEDLE\n";
        match ok(HostRequest::TextSearch {
            subject: subject.into(),
            needle: WireNeedle::Literal {
                text: "needle".into(),
                case_insensitive: true,
            },
            max_matches: None,
            whole_word: false,
        }) {
            HostResponse::Matches { matches, .. } => {
                assert_eq!(matches.len(), 1, "the trailing word went missing");
                let found = &matches[0];
                assert_eq!(&subject[found.start..found.end], "NEEDLE");
                assert_eq!(found.text, "NEEDLE");
                // The JavaScript indices, which are what an edit is spliced at.
                let units: Vec<u16> = subject.encode_utf16().collect();
                assert_eq!(
                    String::from_utf16(&units[found.utf16_start..found.utf16_end])
                        .expect("a match is whole code units"),
                    "NEEDLE",
                );
            }
            other => panic!("unexpected {other:?}"),
        }

        // And the KELVIN SIGN itself, matched through its lowercase: the span
        // has to cover all three of its bytes, not the one its fold occupies.
        match ok(HostRequest::TextSearch {
            subject: subject.into(),
            needle: WireNeedle::Literal {
                text: "100 k of".into(),
                case_insensitive: true,
            },
            max_matches: None,
            whole_word: false,
        }) {
            HostResponse::Matches { matches, .. } => {
                assert_eq!(matches.len(), 1, "the KELVIN SIGN was missed");
                assert_eq!(
                    &subject[matches[0].start..matches[0].end],
                    "100 \u{212A} of"
                );
                assert_eq!(matches[0].text, "100 \u{212A} of");
            }
            other => panic!("unexpected {other:?}"),
        }

        // The control: a plain `k` in the same position still matches, so the
        // fix is not "match everything".
        match ok(HostRequest::TextSearch {
            subject: "100 k of ice\n".into(),
            needle: WireNeedle::Literal {
                text: "100 k of".into(),
                case_insensitive: true,
            },
            max_matches: None,
            whole_word: false,
        }) {
            HostResponse::Matches { matches, .. } => assert_eq!(matches.len(), 1),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn a_capped_search_reports_that_it_was_capped() {
        match ok(HostRequest::TextSearch {
            subject: "x".repeat(50),
            needle: needle_literal("x"),
            max_matches: Some(3),
            whole_word: false,
        }) {
            HostResponse::Matches {
                matches, truncated, ..
            } => {
                assert_eq!(matches.len(), 3);
                assert!(truncated, "a capped scan must not look complete");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn whole_word_search_filters_original_neighbors_after_width_changing_folds() {
        // KELVIN SIGN folds to `k`, but the original `é` remains a product-word
        // boundary. `_` must still reject the later candidate.
        let subject = "x\u{212a} \u{e9}\u{212a} \u{e9}\u{212a} _\u{212a}";
        match ok(HostRequest::TextSearch {
            subject: subject.into(),
            needle: WireNeedle::Literal {
                text: "k".into(),
                case_insensitive: true,
            },
            max_matches: Some(1),
            whole_word: true,
        }) {
            HostResponse::Matches {
                matches, truncated, ..
            } => {
                assert_eq!(matches.len(), 1);
                assert_eq!(&subject[matches[0].start..matches[0].end], "\u{212a}");
                assert!(truncated);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn text_apply_edits_deduplicates_and_refuses_stale_or_overlapping_batches() {
        let duplicate = WireTextEdit {
            start: 4,
            end: 7,
            expected: "one".into(),
            replacement: "ONE".into(),
        };
        match ok(HostRequest::TextApplyEdits {
            subject: "\u{1f680}one\r\ntwo".into(),
            edits: vec![duplicate.clone(), duplicate],
        }) {
            HostResponse::Replaced {
                text,
                replaced,
                truncated,
                previews,
            } => {
                assert_eq!(text, "\u{1f680}ONE\r\ntwo");
                assert_eq!(replaced, 1);
                assert!(!truncated);
                assert_eq!(previews.as_array().expect("previews").len(), 1);
            }
            other => panic!("unexpected {other:?}"),
        }
        match ok(HostRequest::TextApplyEdits {
            subject: "e\u{301}x".into(),
            edits: vec![WireTextEdit {
                start: 0,
                end: 3,
                expected: "e\u{301}".into(),
                replacement: "\u{e9}".into(),
            }],
        }) {
            HostResponse::Replaced { text, .. } => assert_eq!(text, "\u{e9}x"),
            other => panic!("unexpected {other:?}"),
        }
        let stale = err(HostRequest::TextApplyEdits {
            subject: "abc".into(),
            edits: vec![WireTextEdit {
                start: 0,
                end: 1,
                expected: "z".into(),
                replacement: "x".into(),
            }],
        });
        assert_eq!(stale.code, "stale_baseline");
        assert!(stale.caller_fixable);
        let overlap = err(HostRequest::TextApplyEdits {
            subject: "abcd".into(),
            edits: vec![
                WireTextEdit {
                    start: 0,
                    end: 2,
                    expected: "ab".into(),
                    replacement: "x".into(),
                },
                WireTextEdit {
                    start: 1,
                    end: 3,
                    expected: "bc".into(),
                    replacement: "y".into(),
                },
            ],
        });
        assert_eq!(overlap.code, "overlapping_edits");
    }

    #[test]
    fn a_regex_that_would_backtrack_forever_is_bounded_not_hung() {
        // The reason the regex engine is a Pike VM. If this ever hangs, the
        // bound has been lost.
        let response = run(HostRequest::TextSearch {
            subject: "a".repeat(30),
            needle: WireNeedle::Regex {
                pattern: "(a+)+b".into(),
                case_insensitive: false,
                multi_line: false,
            },
            max_matches: None,
            whole_word: false,
        });
        // Either no match or a budget refusal is acceptable; hanging is not.
        match response.outcome {
            ResponseOutcome::Ok {
                response: HostResponse::Matches { matches, .. },
            } => {
                assert!(matches.is_empty());
            }
            ResponseOutcome::Err { error } => assert_eq!(error.kernel, "text"),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn an_ambiguous_only_one_replace_is_refused_with_the_kernel_code() {
        let error = err(HostRequest::TextReplace {
            subject: "needle here and needle there".into(),
            needle: needle_literal("needle"),
            replacement: "pin".into(),
            occurrence: "onlyOne".into(),
            preview_only: false,
        });
        assert_eq!(error.kernel, "text");
        assert_eq!(error.code, "ambiguous_match");
        assert!(error.caller_fixable, "the caller can pick a longer anchor");
    }

    #[test]
    fn a_patch_target_resolution_carries_both_coordinate_systems() {
        match ok(HostRequest::TextResolvePatchTarget {
            subject: "🙂 head\nalpha()\ntail\n".into(),
            old_string: "alpha()".into(),
            new_string: "gamma()".into(),
            exact_only: false,
        }) {
            HostResponse::PatchTarget { resolution, .. } => {
                assert_eq!(resolution["status"], "resolved");
                assert_eq!(resolution["matchKind"], "exact");
                // The emoji is four UTF-8 bytes and two UTF-16 code units, so
                // the two offsets must differ. A client splicing with the wrong
                // one cuts a surrogate pair in half.
                assert_eq!(resolution["start"], 10);
                assert_eq!(resolution["utf16Start"], 8);
                assert_eq!(resolution["matchedSource"], "alpha()");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn an_ambiguous_patch_target_is_a_result_not_a_refusal() {
        // The patch engine turns `multi_match` into a rejected edit carrying a
        // retry hint. Surfacing it as a WireError instead would make the client
        // handle an ordinary answer on its error path.
        match ok(HostRequest::TextResolvePatchTarget {
            subject: "alpha()\nalpha()\n".into(),
            old_string: "alpha()".into(),
            new_string: "gamma()".into(),
            exact_only: false,
        }) {
            HostResponse::PatchTarget { resolution, .. } => {
                assert_eq!(resolution["status"], "multi_match");
                assert!(resolution.get("start").is_none());
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn exact_only_declines_the_recovery_rungs() {
        let recoverable = "head\r\nalpha()\r\nbeta()\r\n";
        match ok(HostRequest::TextResolvePatchTarget {
            subject: recoverable.into(),
            old_string: "alpha()\nbeta()".into(),
            new_string: "x()\ny()".into(),
            exact_only: false,
        }) {
            HostResponse::PatchTarget { resolution, .. } => {
                assert_eq!(resolution["matchKind"], "line_endings")
            }
            other => panic!("unexpected {other:?}"),
        }
        match ok(HostRequest::TextResolvePatchTarget {
            subject: recoverable.into(),
            old_string: "alpha()\nbeta()".into(),
            new_string: "x()\ny()".into(),
            exact_only: true,
        }) {
            HostResponse::PatchTarget { resolution, .. } => {
                assert_eq!(resolution["status"], "no_match")
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    /// A workspace root, and a sibling directory OUTSIDE it, both real on disk.
    ///
    /// The escape test needs its target to exist. A refusal that happened
    /// because the file was not there would prove containment the way an empty
    /// directory proves a search engine works, and this program has already
    /// paid for fixtures that could not exhibit the defect they guarded.
    fn planted_tree(tag: u32) -> std::path::PathBuf {
        let base = std::env::temp_dir().join(format!(
            "codevalanche-host-patch-target-{}-{tag}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("root/notes")).expect("create the root");
        std::fs::create_dir_all(base.join("outside")).expect("create the sibling");
        base
    }

    fn digest_of(text: &str) -> String {
        codevalanche_sha256::sha256_hex(text.as_bytes())
    }

    #[test]
    fn a_named_file_answers_exactly_what_the_shipped_document_would() {
        // CRLF on purpose. `workspace.read` decodes to LF and drops the BOM, and
        // if this handler had reused that reader the offsets would be measured
        // against a document one byte per line shorter than the one the caller
        // splices into -- a corruption that still produces valid text. The
        // in-memory answer over the identical raw string is the oracle.
        let base = planted_tree(line!());
        let root = base.join("root");
        let subject = "\u{feff}head\r\n  alpha()\r\n  beta()\r\ntail\r\n";
        std::fs::write(root.join("notes/doc.txt"), subject).expect("write the document");

        let shipped = ok(HostRequest::TextResolvePatchTarget {
            subject: subject.into(),
            old_string: "alpha()\n  beta()".into(),
            new_string: "gamma()\n  delta()".into(),
            exact_only: false,
        });
        let named = ok(HostRequest::TextResolvePatchTargetInFile {
            root: root.clone(),
            path: "notes/doc.txt".into(),
            expected_sha256: digest_of(subject),
            prior_splices: vec![],
            old_string: "alpha()\n  beta()".into(),
            new_string: "gamma()\n  delta()".into(),
            exact_only: false,
        });
        match (&shipped, &named) {
            (
                HostResponse::PatchTarget { resolution: a, .. },
                HostResponse::PatchTarget { resolution: b, .. },
            ) => {
                assert_eq!(a["status"], "resolved", "the fixture must resolve: {a}");
                assert_eq!(
                    a["matchKind"], "line_endings",
                    "the CRLF rung must be the one that fired"
                );
                assert_eq!(a, b, "naming the file must not change the answer");
            }
            other => panic!("unexpected {other:?}"),
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_path_that_escapes_the_root_is_refused_while_the_planted_file_is_readable() {
        let base = planted_tree(line!());
        let root = base.join("root");
        let outside = base.join("outside");
        let secret = "alpha()\nthe planted contents\n";
        std::fs::write(outside.join("secret.txt"), secret).expect("plant the file");

        // The fixture exhibits: pointed at its own directory the same file
        // resolves, so the refusals below are containment and not absence.
        match ok(HostRequest::TextResolvePatchTargetInFile {
            root: outside.clone(),
            path: "secret.txt".into(),
            expected_sha256: digest_of(secret),
            prior_splices: vec![],
            old_string: "alpha()".into(),
            new_string: "gamma()".into(),
            exact_only: false,
        }) {
            HostResponse::PatchTarget { resolution, .. } => {
                assert_eq!(
                    resolution["status"], "resolved",
                    "the plant must be reachable"
                )
            }
            other => panic!("unexpected {other:?}"),
        }

        for (spelling, expected_code) in [
            ("../outside/secret.txt", "path_escape"),
            ("..\\outside\\secret.txt", "path_escape"),
            ("notes/../../outside/secret.txt", "path_escape"),
            (
                outside.join("secret.txt").to_str().expect("utf-8"),
                "invalid_path",
            ),
        ] {
            let error = err(HostRequest::TextResolvePatchTargetInFile {
                root: root.clone(),
                path: spelling.into(),
                expected_sha256: digest_of(secret),
                prior_splices: vec![],
                old_string: "alpha()".into(),
                new_string: "gamma()".into(),
                exact_only: false,
            });
            assert_eq!(error.kernel, "fs", "for {spelling}: {error:?}");
            assert_eq!(error.code, expected_code, "for {spelling}: {error:?}");
            assert!(
                !error.detail.contains("planted contents"),
                "a refusal must not leak the file it refused: {error:?}"
            );
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_named_path_that_is_not_a_regular_file_is_refused_by_kind() {
        // A directory and an absent path both reach the reader, and both must be
        // refused by NAME rather than as an opaque IO failure -- "notes is a
        // directory" and "notes/gone.txt is absent" are different mistakes with
        // different fixes, and an agent retrying on the wrong one burns a turn.
        let base = planted_tree(line!());
        let root = base.join("root");
        for (path, kind) in [("notes", "dir"), ("notes/gone.txt", "absent")] {
            let error = err(HostRequest::TextResolvePatchTargetInFile {
                root: root.clone(),
                path: path.into(),
                expected_sha256: digest_of(""),
                prior_splices: vec![],
                old_string: "alpha()".into(),
                new_string: "gamma()".into(),
                exact_only: false,
            });
            assert_eq!(
                error.code, "patch_target_not_a_file",
                "for {path}: {error:?}"
            );
            assert!(error.detail.contains(kind), "for {path}: {}", error.detail);
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_relative_session_root_is_refused_before_anything_is_opened() {
        // `join_within` onto a relative root resolves against this process's
        // working directory, which the pool chose and no caller did. Refused
        // rather than joined, so the confinement is always a root somebody named.
        let error = err(HostRequest::TextResolvePatchTargetInFile {
            root: std::path::PathBuf::from("relative/root"),
            path: "notes/doc.txt".into(),
            expected_sha256: digest_of(""),
            prior_splices: vec![],
            old_string: "alpha()".into(),
            new_string: "gamma()".into(),
            exact_only: false,
        });
        assert_eq!(error.kernel, "host");
        assert_eq!(error.code, "patch_target_root_not_absolute");
    }

    /// Plants a DIRECTORY link at `link` pointing at `target`, and reports the
    /// shapes it actually managed to create.
    ///
    /// Windows offers two, and they are not interchangeable. A JUNCTION
    /// (`mklink /J`, `New-Item -ItemType Junction`) needs no privilege at all and
    /// is the realistic escape in this repository, which junctions `node_modules`
    /// everywhere. A directory SYMLINK needs `SeCreateSymbolicLinkPrivilege` or
    /// Developer Mode and may simply be unavailable on a grader machine. Both are
    /// reparse points and both must be refused, so both are attempted and the
    /// caller is told which ones exist rather than being allowed to claim
    /// coverage it did not get.
    #[cfg(windows)]
    fn plant_dir_links(
        base: &std::path::Path,
        target: &std::path::Path,
    ) -> Vec<(&'static str, std::path::PathBuf)> {
        let mut planted = Vec::new();

        let junction = base.join("junction_link");
        let made = std::process::Command::new("cmd")
            .arg("/c")
            .arg("mklink")
            .arg("/J")
            .arg(&junction)
            .arg(target)
            .output();
        if matches!(made, Ok(ref out) if out.status.success()) {
            planted.push(("junction", junction));
        }

        let symlink = base.join("symlink_link");
        if std::os::windows::fs::symlink_dir(target, &symlink).is_ok() {
            planted.push(("directory symlink", symlink));
        }

        planted
    }

    #[cfg(not(windows))]
    fn plant_dir_links(
        base: &std::path::Path,
        target: &std::path::Path,
    ) -> Vec<(&'static str, std::path::PathBuf)> {
        let symlink = base.join("symlink_link");
        match std::os::unix::fs::symlink(target, &symlink) {
            Ok(()) => vec![("directory symlink", symlink)],
            Err(_) => Vec::new(),
        }
    }

    /// The gate: an INTERMEDIATE reparse point is refused, not followed.
    ///
    /// `SafeRelPath::parse` and `join_within` refuse traversal in the SPELLING of
    /// a path. `notes/<link>/secret.txt` is spelled impeccably. Until this test
    /// existed the host stat-ed only the final component, so a junction one level
    /// up handed the caller a file outside the session root with no refusal
    /// anywhere on the path.
    ///
    /// The plant is proven READABLE from its own root first. A fixture that
    /// cannot exhibit the defect proves nothing, and a refusal that is really a
    /// missing file is the cheapest way to fake this gate.
    #[test]
    fn an_intermediate_link_out_of_the_root_is_refused_not_followed() {
        let base = planted_tree(line!());
        let root = base.join("root");
        let outside = base.join("outside");
        let secret = "alpha()\nTHE-PLANTED-CONTENTS\n";
        std::fs::write(outside.join("secret.txt"), secret).expect("plant the file");

        // The fixture exhibits: from its OWN root the same bytes resolve.
        match ok(HostRequest::TextResolvePatchTargetInFile {
            root: outside.clone(),
            path: "secret.txt".into(),
            expected_sha256: digest_of(secret),
            prior_splices: vec![],
            old_string: "alpha()".into(),
            new_string: "gamma()".into(),
            exact_only: false,
        }) {
            HostResponse::PatchTarget { resolution, .. } => assert_eq!(
                resolution["status"], "resolved",
                "the plant must be reachable from its own root, or every refusal below is a \
                 missing file wearing a containment costume: {resolution}"
            ),
            other => panic!("unexpected {other:?}"),
        }

        let planted = plant_dir_links(&root.join("notes"), &outside);
        assert!(
            !planted.is_empty(),
            "neither a junction nor a directory symlink could be planted under {}, so this gate \
             was never exercised; refusing to pass silently",
            root.display()
        );
        // Which shapes were ACTUALLY exercised, printed rather than assumed. A
        // machine without the symlink privilege proves the junction half only,
        // and a report that does not say so is a report claiming coverage it
        // does not have.
        eprintln!(
            "CONTAINMENT GATE exercised these link shapes: {:?}",
            planted.iter().map(|(kind, _)| *kind).collect::<Vec<_>>()
        );

        for (kind, link) in &planted {
            let component = link
                .file_name()
                .and_then(|name| name.to_str())
                .expect("the link component is named");
            let spelling = format!("notes/{component}/secret.txt");
            let error = err(HostRequest::TextResolvePatchTargetInFile {
                root: root.clone(),
                path: spelling.clone(),
                expected_sha256: digest_of(secret),
                prior_splices: vec![],
                old_string: "alpha()".into(),
                new_string: "gamma()".into(),
                exact_only: false,
            });
            assert_eq!(error.kernel, "fs", "for a {kind}: {error:?}");
            assert_eq!(
                error.code, "unexpected_link",
                "an intermediate {kind} must be a TYPED refusal, not a followed path: {error:?}"
            );
            assert!(
                error.detail.contains(component),
                "the refusal must name the component that failed: {}",
                error.detail
            );
            assert!(
                !error.detail.contains("THE-PLANTED-CONTENTS"),
                "a refusal must not carry the file it refused to read: {}",
                error.detail
            );
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    /// A link that points back INSIDE the root is refused too, deliberately.
    ///
    /// This is the containment authority stated policy — a reparse point is
    /// refused whether or not it happens to point inside the root — and it is
    /// pinned here so the behaviour is a decision on the record rather than
    /// something a future reader discovers from a support ticket. The cost is
    /// real: a workspace whose `node_modules` is a junction cannot be patched
    /// THROUGH that junction. The benefit is that the host never has to reason
    /// about where a link goes, only that one is there.
    #[test]
    fn an_intermediate_link_that_points_back_inside_the_root_is_refused_as_well() {
        let base = planted_tree(line!());
        let root = base.join("root");
        let inside = root.join("inside");
        std::fs::create_dir_all(&inside).expect("create the inner directory");
        let document = "alpha()\ntail\n";
        std::fs::write(inside.join("doc.txt"), document).expect("write the document");

        // Reached directly, with no link on the path, the same file resolves.
        match ok(HostRequest::TextResolvePatchTargetInFile {
            root: root.clone(),
            path: "inside/doc.txt".into(),
            expected_sha256: digest_of(document),
            prior_splices: vec![],
            old_string: "alpha()".into(),
            new_string: "gamma()".into(),
            exact_only: false,
        }) {
            HostResponse::PatchTarget { resolution, .. } => {
                assert_eq!(resolution["status"], "resolved", "{resolution}")
            }
            other => panic!("unexpected {other:?}"),
        }

        let planted = plant_dir_links(&root.join("notes"), &inside);
        assert!(!planted.is_empty(), "no link shape could be planted");
        for (kind, link) in &planted {
            let component = link
                .file_name()
                .and_then(|name| name.to_str())
                .expect("named");
            let error = err(HostRequest::TextResolvePatchTargetInFile {
                root: root.clone(),
                path: format!("notes/{component}/doc.txt"),
                expected_sha256: digest_of(document),
                prior_splices: vec![],
                old_string: "alpha()".into(),
                new_string: "gamma()".into(),
                exact_only: false,
            });
            assert_eq!(error.kernel, "fs", "for a {kind}: {error:?}");
            assert_eq!(error.code, "unexpected_link", "for a {kind}: {error:?}");
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    /// The recurring bug class in this kernel, refused by name: a per-FILE
    /// condition must not become a per-REQUEST refusal.
    ///
    /// One junction under the root must not make every patch in the workspace
    /// fail. The check walks the components of the path in hand and nothing else,
    /// so the escape hatch two directories over is never stat-ed and can never
    /// answer for a file that has nothing to do with it. Both directions are
    /// asserted in one test, against one tree, in one run: the neighbour resolves
    /// AND the link still refuses.
    #[test]
    fn a_junction_elsewhere_under_the_root_refuses_nothing_else() {
        let base = planted_tree(line!());
        let root = base.join("root");
        let outside = base.join("outside");
        std::fs::write(outside.join("secret.txt"), "alpha()\nsecret\n").expect("plant");

        let planted = plant_dir_links(&root.join("notes"), &outside);
        assert!(!planted.is_empty(), "no link shape could be planted");

        // Neighbours of every shape: a sibling of the link, and a file one level
        // deeper down a REAL directory, which is the same shape as the escape
        // without being one.
        let document = "alpha()\ntail\n";
        std::fs::write(root.join("notes/doc.txt"), document).expect("write the neighbour");
        std::fs::create_dir_all(root.join("notes/deep")).expect("create a real directory");
        std::fs::write(root.join("notes/deep/doc.txt"), document).expect("write the deep file");

        for path in ["notes/doc.txt", "notes/deep/doc.txt"] {
            match ok(HostRequest::TextResolvePatchTargetInFile {
                root: root.clone(),
                path: path.into(),
                expected_sha256: digest_of(document),
                prior_splices: vec![],
                old_string: "alpha()".into(),
                new_string: "gamma()".into(),
                exact_only: false,
            }) {
                HostResponse::PatchTarget { resolution, .. } => assert_eq!(
                    resolution["status"], "resolved",
                    "a link elsewhere under the root must not refuse {path}: {resolution}"
                ),
                other => panic!("unexpected {other:?}"),
            }
        }

        // And the link is still refused in the same tree, in the same run, so
        // "nothing refuses" cannot be how the two assertions above passed.
        let (_, link) = &planted[0];
        let component = link
            .file_name()
            .and_then(|name| name.to_str())
            .expect("named");
        let error = err(HostRequest::TextResolvePatchTargetInFile {
            root: root.clone(),
            path: format!("notes/{component}/secret.txt"),
            expected_sha256: digest_of("alpha()\nsecret\n"),
            prior_splices: vec![],
            old_string: "alpha()".into(),
            new_string: "gamma()".into(),
            exact_only: false,
        });
        assert_eq!(error.code, "unexpected_link", "{error:?}");

        let _ = std::fs::remove_dir_all(&base);
    }

    /// A hard link is the escape the reparse walk cannot see.
    ///
    /// It carries no reparse tag, `canonicalize` returns its own path, and an
    /// `lstat` walk sees an ordinary file — so the final-component kind check
    /// this seam already had is blind to it, and so is the canonical-prefix
    /// comparison. `mklink /H` needs no elevation. The containment authority
    /// counts directory entries instead, and that count is what refuses here.
    #[test]
    fn a_hard_link_to_a_file_outside_the_root_is_refused() {
        let base = planted_tree(line!());
        let root = base.join("root");
        let outside = base.join("outside");
        let secret = "alpha()\nTHE-PLANTED-CONTENTS\n";
        let source = outside.join("secret.txt");
        std::fs::write(&source, secret).expect("plant the file");

        let target = root.join("notes/doc.txt");
        if std::fs::hard_link(&source, &target).is_err() {
            // Same volume is required and a grader temp directory may not be on
            // one. Loud, and never silent: the assertion below would pass for the
            // wrong reason if this were swallowed.
            eprintln!(
                "SKIPPED a_hard_link_to_a_file_outside_the_root_is_refused: this filesystem \
                 would not create a hard link from {} to {}",
                source.display(),
                target.display()
            );
            let _ = std::fs::remove_dir_all(&base);
            return;
        }

        let error = err(HostRequest::TextResolvePatchTargetInFile {
            root: root.clone(),
            path: "notes/doc.txt".into(),
            expected_sha256: digest_of(secret),
            prior_splices: vec![],
            old_string: "alpha()".into(),
            new_string: "gamma()".into(),
            exact_only: false,
        });
        assert_eq!(error.kernel, "fs", "{error:?}");
        assert_eq!(
            error.code, "unexpected_link",
            "a second directory entry for data outside the root must refuse: {error:?}"
        );
        assert!(
            !error.detail.contains("THE-PLANTED-CONTENTS"),
            "a refusal must not carry the file it refused to read: {}",
            error.detail
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_file_that_does_not_match_the_callers_digest_is_refused_not_answered() {
        // The caller read the document, then something rewrote it. Answering
        // would hand back offsets into a string the caller has never seen, and
        // its splice would succeed.
        let base = planted_tree(line!());
        let root = base.join("root");
        let held = "alpha()\ntail\n";
        std::fs::write(root.join("notes/doc.txt"), "moved()\nalpha()\ntail\n").expect("write");

        let error = err(HostRequest::TextResolvePatchTargetInFile {
            root: root.clone(),
            path: "notes/doc.txt".into(),
            expected_sha256: digest_of(held),
            prior_splices: vec![],
            old_string: "alpha()".into(),
            new_string: "gamma()".into(),
            exact_only: false,
        });
        assert_eq!(error.kernel, "host");
        assert_eq!(error.code, "patch_target_digest_mismatch");
        assert!(
            error.caller_fixable,
            "re-reading the file is a fix the caller can make"
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_document_larger_than_the_protocol_frame_resolves_when_it_is_named() {
        // The whole point. 1 MiB is the frame cap, so this document cannot be
        // shipped at all; named, it is an ordinary resolution.
        let base = planted_tree(line!());
        let root = base.join("root");
        let subject = format!("alpha()\n{}\n", "x".repeat(2 * 1024 * 1024));
        assert!(
            subject.len() > 1024 * 1024,
            "the fixture must exceed the frame cap or it proves nothing"
        );
        std::fs::write(root.join("notes/big.txt"), &subject).expect("write the big document");

        match ok(HostRequest::TextResolvePatchTargetInFile {
            root: root.clone(),
            path: "notes/big.txt".into(),
            expected_sha256: digest_of(&subject),
            prior_splices: vec![],
            old_string: "alpha()".into(),
            new_string: "gamma()".into(),
            exact_only: false,
        }) {
            HostResponse::PatchTarget { resolution, .. } => {
                assert_eq!(resolution["status"], "resolved");
                assert_eq!(resolution["matchKind"], "exact");
                assert_eq!(resolution["utf16Start"], 0);
                assert_eq!(resolution["matchedSource"], "alpha()");
            }
            other => panic!("unexpected {other:?}"),
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn prior_splices_rebuild_the_callers_document_in_utf16_coordinates() {
        // THE COORDINATE CASE. Every offset below is a UTF-16 code-unit offset
        // and every one of them differs from the byte offset of the same point,
        // because the document opens with a 4-byte astral character (2 UTF-16
        // units) and a 2-byte accented one (1 unit). A host that treated these
        // numbers as byte offsets would still produce a well-formed document and
        // a well-formed resolution -- just about a different region.
        let base = planted_tree(line!());
        let root = base.join("root");
        let on_disk = "𝄞é alpha() beta()\n";
        std::fs::write(root.join("notes/doc.txt"), on_disk).expect("write");

        // Exactly what a JavaScript caller holding this string would compute.
        let utf16: Vec<u16> = on_disk.encode_utf16().collect();
        let start = utf16
            .windows(7)
            .position(|w| String::from_utf16(w).is_ok_and(|text| text == "alpha()"))
            .expect("the anchor must be present");
        assert_ne!(start, on_disk.find("alpha()").expect("byte offset"));

        // The caller has already replaced `alpha()` with `gamma()!` in memory,
        // so the document it now holds is one code unit longer than the file.
        let in_memory = on_disk.replacen("alpha()", "gamma()!", 1);
        match ok(HostRequest::TextResolvePatchTargetInFile {
            root: root.clone(),
            path: "notes/doc.txt".into(),
            // The digest is still of the file on disk. That is the invariant the
            // splices must not be allowed to weaken.
            expected_sha256: digest_of(on_disk),
            prior_splices: vec![PriorSplice {
                utf16_start: start,
                utf16_end: start + 7,
                replacement: "gamma()!".into(),
            }],
            old_string: "beta()".into(),
            new_string: "delta()".into(),
            exact_only: true,
        }) {
            HostResponse::PatchTarget {
                resolution,
                applied_prior_splices,
                subject_sha256,
            } => {
                assert_eq!(resolution["status"], "resolved");
                // Graded against the string the CALLER holds, in the caller's
                // own coordinates. This is the assertion that fails if the
                // splice landed at a byte offset.
                let resolved_start =
                    resolution["utf16Start"].as_u64().expect("utf16Start") as usize;
                let resolved_end = resolution["utf16End"].as_u64().expect("utf16End") as usize;
                let held: Vec<u16> = in_memory.encode_utf16().collect();
                assert_eq!(
                    String::from_utf16(&held[resolved_start..resolved_end]).expect("utf-16"),
                    "beta()",
                );
                assert_eq!(applied_prior_splices, 1);
                assert_eq!(
                    subject_sha256,
                    digest_of(&in_memory),
                    "the echo must be the digest of the document the caller holds",
                );
            }
            other => panic!("unexpected {other:?}"),
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_prior_splice_that_addresses_nothing_real_is_refused_rather_than_rounded() {
        let base = planted_tree(line!());
        let root = base.join("root");
        // One astral character: two UTF-16 code units, one `char`, no byte
        // boundary between them.
        let on_disk = "𝄞 alpha()\n";
        std::fs::write(root.join("notes/doc.txt"), on_disk).expect("write");

        for (splice, code) in [
            (
                PriorSplice {
                    utf16_start: 1,
                    utf16_end: 3,
                    replacement: "x".into(),
                },
                "patch_target_prior_splice_out_of_range",
            ),
            (
                PriorSplice {
                    utf16_start: 0,
                    utf16_end: 9_999,
                    replacement: "x".into(),
                },
                "patch_target_prior_splice_out_of_range",
            ),
            (
                PriorSplice {
                    utf16_start: 5,
                    utf16_end: 2,
                    replacement: "x".into(),
                },
                "patch_target_prior_splice_inverted",
            ),
        ] {
            let error = err(HostRequest::TextResolvePatchTargetInFile {
                root: root.clone(),
                path: "notes/doc.txt".into(),
                expected_sha256: digest_of(on_disk),
                prior_splices: vec![splice],
                old_string: "alpha()".into(),
                new_string: "gamma()".into(),
                exact_only: true,
            });
            assert_eq!(error.kernel, "host", "{error:?}");
            assert_eq!(error.code, code, "{error:?}");
            assert!(error.caller_fixable, "{error:?}");
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn the_echo_is_always_present_so_a_client_can_tell_an_old_host_from_a_quiet_one() {
        // A request with NO splices still states the count and the digest. If
        // this were conditional, "this build does not apply splices" and "this
        // build applied none" would look identical on the wire, and the client's
        // fail-closed check would have nothing to key on.
        let subject = "alpha()\n";
        match ok(HostRequest::TextResolvePatchTarget {
            subject: subject.into(),
            old_string: "alpha()".into(),
            new_string: "gamma()".into(),
            exact_only: false,
        }) {
            HostResponse::PatchTarget {
                applied_prior_splices,
                subject_sha256,
                ..
            } => {
                assert_eq!(applied_prior_splices, 0);
                assert_eq!(subject_sha256, digest_of(subject));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn reading_a_file_through_the_patch_target_seam_costs_the_read_capability() {
        // Asserted next to the handler that does the reading, because this is
        // the property a reviewer of THIS code would want checked: the request
        // is named after the text family but its effect is a workspace read, and
        // a host granted only `text_compute` -- "Touches nothing" -- must not
        // reach the filesystem through it. The resolution carries a slice of the
        // file, so the weaker classification would be a read primitive.
        use codevalanche_host_api::{required_capability, KernelCapability};
        assert_eq!(
            required_capability(&HostRequest::TextResolvePatchTargetInFile {
                root: std::path::PathBuf::from("/w"),
                path: "a.txt".into(),
                expected_sha256: String::new(),
                prior_splices: vec![],
                old_string: "a".into(),
                new_string: "b".into(),
                exact_only: false,
            }),
            KernelCapability::WorkspaceRead
        );
        assert_eq!(
            required_capability(&HostRequest::TextResolvePatchTarget {
                subject: "a".into(),
                old_string: "a".into(),
                new_string: "b".into(),
                exact_only: false,
            }),
            KernelCapability::TextCompute,
            "the in-memory form still touches nothing and must stay cheap to grant"
        );
    }

    #[test]
    fn a_unique_replace_rewrites_exactly_one_region() {
        match ok(HostRequest::TextReplace {
            subject: "keep this unique-token here".into(),
            needle: needle_literal("unique-token"),
            replacement: "REPLACED".into(),
            occurrence: "onlyOne".into(),
            preview_only: false,
        }) {
            HostResponse::Replaced {
                text,
                replaced,
                truncated,
                ..
            } => {
                assert_eq!(text, "keep this REPLACED here");
                assert_eq!(replaced, 1);
                assert!(!truncated);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn preview_does_not_change_the_document() {
        match ok(HostRequest::TextReplace {
            subject: "one unique-token here".into(),
            needle: needle_literal("unique-token"),
            replacement: "REPLACED".into(),
            occurrence: "onlyOne".into(),
            preview_only: true,
        }) {
            HostResponse::Replaced {
                text,
                replaced,
                previews,
                ..
            } => {
                assert_eq!(text, "one unique-token here");
                assert_eq!(replaced, 0);
                assert!(previews.as_array().is_some_and(|list| list.len() == 1));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn an_unrecognized_occurrence_selector_is_refused_rather_than_defaulted() {
        let error = err(HostRequest::TextReplace {
            subject: "aaa".into(),
            needle: needle_literal("aaa"),
            replacement: "b".into(),
            occurrence: "frist".into(),
            preview_only: false,
        });
        assert_eq!(error.kernel, "host");
        assert_eq!(error.code, "malformed_payload");
        assert!(error.caller_fixable);
    }

    #[test]
    fn nth_is_one_based_on_the_wire_too() {
        match ok(HostRequest::TextReplace {
            subject: "aXa aXa aXa".into(),
            needle: needle_literal("aXa"),
            replacement: "Z".into(),
            occurrence: "nth:2".into(),
            preview_only: false,
        }) {
            HostResponse::Replaced { text, replaced, .. } => {
                assert_eq!(text, "aXa Z aXa");
                assert_eq!(replaced, 1);
            }
            other => panic!("unexpected {other:?}"),
        }
        let error = err(HostRequest::TextReplace {
            subject: "aXa".into(),
            needle: needle_literal("aXa"),
            replacement: "Z".into(),
            occurrence: "nth:0".into(),
            preview_only: false,
        });
        assert_eq!(error.code, "out_of_range");
    }

    #[test]
    fn every_request_family_reaches_a_kernel() {
        // The invariant that replaced the old "unwired family" test: there is no
        // family left that refuses by name. The dispatch match is exhaustive, so
        // this is really a statement about behaviour rather than compilation --
        // no request may come back with `not_implemented`, because nothing can
        // produce it any more.
        let missing = missing_root("every-family");
        every_family_reaches_a_kernel_at(&missing);
        let _ = std::fs::remove_dir_all(&missing);
    }

    /// A folder this test binary owns and that does not exist yet. The family
    /// test writes into the path it gets (FsWriteAtomic creates it), so two
    /// tests sharing one fixed path made the missing-root test depend on order
    /// and on running as root (B-2 sweep 1745; audit ASTRA-124, INTEGRARE-9).
    fn missing_root(tag: &str) -> std::path::PathBuf {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "codevalanche-host-missing-{tag}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        path
    }

    fn every_family_reaches_a_kernel_at(missing: &std::path::Path) {
        let mut kernels = Kernels::new();
        let requests = vec![
            HostRequest::TextDiff {
                old: "a".into(),
                new: "b".into(),
                options: WireDiffPresentation::default(),
            },
            HostRequest::WorkspaceStat {
                root: missing.to_path_buf(),
                path: "a.txt".into(),
            },
            HostRequest::IndexWalk {
                root: missing.to_path_buf(),
                ignore: Vec::new(),
                max_entries: None,
                hash_content: true,
            },
            HostRequest::IndexConversationSearch {
                messages: Vec::new(),
                query: "needle".into(),
                offset: 0,
                limit: 50,
            },
            HostRequest::WorkspaceApply {
                root: missing.to_path_buf(),
                batch: serde_json::json!({}),
                now_ms: 0,
            },
            HostRequest::FsWriteAtomic {
                path: missing.join("state.json"),
                content: "state\n".into(),
                encoding: "utf8".into(),
                retain_staging: false,
            },
            HostRequest::FsSweepAtomicTemps {
                root: missing.to_path_buf(),
                stale_before_ms: 1,
            },
        ];
        for (index, request) in requests.into_iter().enumerate() {
            let label = request.label();
            let outcome = kernels.dispatch(RequestId(index as u64), request).outcome;
            if let ResponseOutcome::Err { error } = outcome {
                assert_ne!(
                    error.code, "not_implemented",
                    "{label} still refuses by name: {error:?}"
                );
            }
        }
    }

    #[test]
    fn conversation_search_dispatches_unicode_body_matches_and_page_metadata() {
        let body = "😀 Știință lives only in this body";
        let response = ok(HostRequest::IndexConversationSearch {
            messages: vec![WireConversationSearchMessage {
                id: "message-1".into(),
                conversation_id: "conversation-1".into(),
                role: "assistant".into(),
                created_at: "2026-01-01T00:00:00.000Z".into(),
                title: "Prompt".into(),
                body: body.into(),
            }],
            query: "stiinta".into(),
            offset: 0,
            limit: 1,
        });
        match response {
            HostResponse::ConversationSearch {
                results,
                next_offset,
                total_matches,
            } => {
                assert_eq!(total_matches, 1);
                assert_eq!(next_offset, None);
                assert_eq!(results[0].message_id, "message-1");
                let hit = &results[0];
                // Q30/9d8cdf0e3: only BODY is quoted; "Prompt\n" is not a prefix.
                assert_eq!(hit.snippet, body);
                assert_eq!(hit.snippet_match_start, "😀 ".encode_utf16().count());
                assert_eq!(hit.snippet_match_start, 3);
                assert_ne!(hit.snippet_match_start, "😀 ".chars().count()); // code points: 2
                assert_ne!(hit.snippet_match_start, "😀 ".len()); // UTF-8 bytes: 5
                assert_eq!(hit.snippet_match_length, 7);
                assert_eq!(conversation_search_span(hit), "Știință");
                let legacy_start = "Prompt\n".encode_utf16().count() + 3;
                let legacy_span = String::from_utf16(&hit.snippet.encode_utf16()
                    .skip(legacy_start).take(7).collect::<Vec<_>>()).unwrap();
                assert_ne!(legacy_span, "Știință", "the retired title-prefix offset must not satisfy the consumer span");
                for wrong_start in [legacy_start, "😀 ".chars().count(), "😀 ".len()] {
                    let mut wrong_coordinates = hit.clone();
                    wrong_coordinates.snippet_match_start = wrong_start;
                    assert_ne!(conversation_search_span(&wrong_coordinates), "Știință");
                }
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn conversation_search_spans_use_ascii_and_utf16_snippet_coordinates() {
        let cases = [
            ("ascii", "abc needle in this body".to_owned()),
            ("clipped-unicode", format!("{}😀needle{}", "a".repeat(240), "z".repeat(200))),
        ];
        for (label, body) in cases {
            let response = ok(HostRequest::IndexConversationSearch {
                messages: vec![WireConversationSearchMessage {
                    id: label.into(), conversation_id: "coordinate-control".into(),
                    role: "user".into(), created_at: "2026-01-01T00:00:00.000Z".into(),
                    title: "Prompt".into(), body: body.clone(),
                }],
                query: "needle".into(), offset: 0, limit: 1,
            });
            let HostResponse::ConversationSearch { results, total_matches, next_offset } = response else {
                panic!("unexpected search response");
            };
            assert_eq!(total_matches, 1);
            assert_eq!(next_offset, None);
            let hit = &results[0];
            assert_eq!(conversation_search_span(hit), "needle", "{label}");
            let snippet_byte_start = hit.snippet.find("needle").unwrap();
            let snippet_utf16_start = hit.snippet[..snippet_byte_start].encode_utf16().count();
            assert_eq!(hit.snippet_match_start, snippet_utf16_start);
            assert_eq!(hit.snippet_match_length, "needle".encode_utf16().count());
            if label == "ascii" {
                assert_eq!(hit.snippet, body);
                assert_eq!(hit.snippet_match_start, 4);
            } else {
                let body_byte_start = body.find("needle").unwrap();
                let body_utf16_start = body[..body_byte_start].encode_utf16().count();
                assert_ne!(hit.snippet, body);
                assert_eq!(hit.snippet_match_start, 48);
                assert_ne!(hit.snippet_match_start, body_utf16_start, "coordinates are snippet-relative, not body-relative");
                assert_ne!(hit.snippet_match_start, snippet_byte_start, "UTF-8 byte coordinates must not satisfy the UTF-16 consumer");
                for wrong_start in [body_utf16_start, snippet_byte_start] {
                    let mut wrong_coordinates = hit.clone();
                    wrong_coordinates.snippet_match_start = wrong_start;
                    assert_ne!(conversation_search_span(&wrong_coordinates), "needle");
                }
                assert!(hit.snippet.encode_utf16().count() <= 160);
                assert!(!hit.snippet.contains('\u{fffd}'));
            }
        }
    }

    #[test]
    fn atomic_write_publishes_exact_utf8_and_binary_bytes_through_the_contained_authority() {
        use std::fs;
        let root = std::env::temp_dir().join(format!(
            "codevalanche-host-atomic-write-{}-{}",
            std::process::id(),
            line!()
        ));
        fs::create_dir_all(&root).expect("create atomic root");
        let text_path = root.join("nested/state.json");
        let binary_path = root.join("nested/payload.bin");

        let text = ok(HostRequest::FsWriteAtomic {
            path: text_path.clone(),
            content: "{\"ready\":true}\n".into(),
            encoding: "utf8".into(),
            retain_staging: false,
        });
        assert!(matches!(text, HostResponse::AtomicWritten { bytes: 15 }));
        assert_eq!(
            fs::read(&text_path).expect("read text"),
            b"{\"ready\":true}\n"
        );

        let binary_bytes = [0_u8, 255, 17, 128, 10];
        let binary = ok(HostRequest::FsWriteAtomic {
            path: binary_path.clone(),
            content: codevalanche_native_protocol::bulk::base64_encode(&binary_bytes),
            encoding: "base64".into(),
            retain_staging: false,
        });
        assert!(matches!(binary, HostResponse::AtomicWritten { bytes: 5 }));
        assert_eq!(fs::read(&binary_path).expect("read binary"), binary_bytes);

        fs::remove_dir_all(&root).expect("cleanup atomic root");
    }

    #[test]
    fn atomic_write_refuses_relative_paths_and_unknown_encodings_without_touching_disk() {
        let relative = err(HostRequest::FsWriteAtomic {
            path: std::path::PathBuf::from("relative.txt"),
            content: "no".into(),
            encoding: "utf8".into(),
            retain_staging: false,
        });
        assert_eq!(relative.code, "malformed_payload");

        let root = std::env::temp_dir().join(format!(
            "codevalanche-host-atomic-encoding-{}-{}",
            std::process::id(),
            line!()
        ));
        std::fs::create_dir_all(&root).expect("create root");
        let target = root.join("never.txt");
        let encoding = err(HostRequest::FsWriteAtomic {
            path: target.clone(),
            content: "no".into(),
            encoding: "hex".into(),
            retain_staging: false,
        });
        assert_eq!(encoding.code, "malformed_payload");
        assert!(!target.exists());
        std::fs::remove_dir_all(&root).expect("cleanup root");
    }

    #[test]
    fn borrowed_write_protocol_refuses_invalid_offer_and_missing_commit() {
        let mut kernels = Kernels::new();
        let invalid = kernels.dispatch(
            RequestId(1),
            HostRequest::FsBorrowOffer {
                offer: serde_json::json!({}),
            },
        );
        match invalid.outcome {
            ResponseOutcome::Err { error } => assert_eq!(error.code, "borrow_invalid"),
            other => panic!("invalid offer was accepted: {other:?}"),
        }

        let missing = kernels.dispatch(
            RequestId(2),
            HostRequest::FsBorrowCommit {
                operation_id: "missing-operation".into(),
                request_sha256: "a".repeat(64),
            },
        );
        match missing.outcome {
            ResponseOutcome::Err { error } => assert_eq!(error.code, "borrow_unknown"),
            other => panic!("missing commit was accepted: {other:?}"),
        }

        kernels.borrowed.lock().unwrap().executing.insert(
            "executing-operation".into(),
            ExecutingBorrow {
                offer_sha256: "b".repeat(64),
                request_sha256: "c".repeat(64),
                accepted_response: HostResponse::BorrowAccepted {
                    operation_id: "executing-operation".into(),
                    pid: 1,
                    birth: "fixture".into(),
                    anchor_identity: "fixture".into(),
                    request_sha256: "c".repeat(64),
                    protocol_sha256: "d".repeat(64),
                },
            },
        );
        for (digest, expected) in [
            ("c".repeat(64), "borrow_pending"),
            ("e".repeat(64), "borrow_replay_conflict"),
        ] {
            match kernels
                .dispatch(
                    RequestId(3),
                    HostRequest::FsBorrowCommit {
                        operation_id: "executing-operation".into(),
                        request_sha256: digest,
                    },
                )
                .outcome
            {
                ResponseOutcome::Err { error } => assert_eq!(error.code, expected),
                other => panic!("executing commit retry was accepted: {other:?}"),
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn borrowed_write_holds_real_handles_and_replays_exact_commit_receipt() {
        let root = std::env::temp_dir().join(format!(
            "codevalanche-host-borrowed-write-{}-{}",
            std::process::id(),
            line!(),
        ));
        std::fs::create_dir_all(&root).expect("create borrowed root");
        let target = root.join("agent-tools.json");
        let request = HostRequest::FsWriteAtomic {
            path: target.clone(),
            content: "{\"entries\":[1]}\n".into(),
            encoding: "utf8".into(),
            retain_staging: false,
        };
        let fixture =
            crate::borrowed_guard_win::offer_fixture(&target, "borrowed-operation-1", &request)
                .expect("build real-handle offer");
        let request_sha256 = fixture.offer["operationSha256"]
            .as_str()
            .unwrap()
            .to_owned();

        let mut forged_digest = fixture.offer.clone();
        forged_digest["operationSha256"] = serde_json::json!("f".repeat(64));
        match Kernels::new()
            .dispatch(
                RequestId(7),
                HostRequest::FsBorrowOffer {
                    offer: forged_digest,
                },
            )
            .outcome
        {
            ResponseOutcome::Err { error } => {
                assert_eq!(error.code, "borrow_invalid");
                assert!(error.detail.contains("operation_digest_mismatch"));
            }
            other => panic!("forged operation digest was accepted: {other:?}"),
        }

        let mut forged_path = fixture.offer.clone();
        let forged_target = root.join("forged-agent-tools.json");
        let forged_lock =
            std::path::PathBuf::from(format!("{}.lock", forged_target.to_string_lossy()));
        forged_path["targetPath"] = serde_json::json!(forged_target.to_string_lossy());
        forged_path["files"][0]["path"] =
            serde_json::json!(forged_lock.join("anchor").to_string_lossy());
        forged_path["files"][1]["path"] =
            serde_json::json!(forged_lock.join("protocol.json").to_string_lossy());
        forged_path["files"][2]["path"] = serde_json::json!(forged_lock.to_string_lossy());
        match Kernels::new()
            .dispatch(
                RequestId(8),
                HostRequest::FsBorrowOffer { offer: forged_path },
            )
            .outcome
        {
            ResponseOutcome::Err { error } => {
                assert_eq!(error.code, "borrow_invalid");
                assert!(error.detail.contains("handle_path_mismatch"));
            }
            other => panic!("forged declared paths were accepted: {other:?}"),
        }

        let mut forged_handle = fixture.offer.clone();
        forged_handle["files"][0]["handle"] = forged_handle["files"][1]["handle"].clone();
        match Kernels::new()
            .dispatch(
                RequestId(9),
                HostRequest::FsBorrowOffer {
                    offer: forged_handle,
                },
            )
            .outcome
        {
            ResponseOutcome::Err { error } => {
                assert_eq!(error.code, "borrow_invalid");
                assert!(error.detail.contains("file_identity_mismatch"));
            }
            other => panic!("forged handle was accepted: {other:?}"),
        }
        let mut kernels = Kernels::new();

        let accepted = match kernels
            .dispatch(
                RequestId(10),
                HostRequest::FsBorrowOffer {
                    offer: fixture.offer.clone(),
                },
            )
            .outcome
        {
            ResponseOutcome::Ok { response } => response,
            other => panic!("offer refused: {other:?}"),
        };
        assert!(matches!(
            accepted,
            HostResponse::BorrowAccepted { ref operation_id, ref request_sha256, .. }
                if operation_id == "borrowed-operation-1"
                    && request_sha256 == fixture.offer["operationSha256"].as_str().unwrap()
        ));
        assert_eq!(
            kernels
                .dispatch(
                    RequestId(11),
                    HostRequest::FsBorrowOffer {
                        offer: fixture.offer.clone()
                    }
                )
                .outcome,
            ResponseOutcome::Ok {
                response: accepted.clone()
            },
        );
        let mut conflicting_offer = fixture.offer.clone();
        conflicting_offer["operation"]["content"] = serde_json::json!("{\"entries\":[2]}\n");
        let conflicting_request: HostRequest =
            serde_json::from_value(conflicting_offer["operation"].clone()).unwrap();
        conflicting_offer["operationSha256"] = serde_json::json!(codevalanche_sha256::sha256_hex(
            &serde_json::to_vec(&conflicting_request).unwrap()
        ));
        match kernels
            .dispatch(
                RequestId(12),
                HostRequest::FsBorrowOffer {
                    offer: conflicting_offer,
                },
            )
            .outcome
        {
            ResponseOutcome::Err { error } => assert_eq!(error.code, "borrow_replay_conflict"),
            other => panic!("changed offer was accepted: {other:?}"),
        }

        let committed = match kernels
            .dispatch(
                RequestId(13),
                HostRequest::FsBorrowCommit {
                    operation_id: "borrowed-operation-1".into(),
                    request_sha256: request_sha256.clone(),
                },
            )
            .outcome
        {
            ResponseOutcome::Ok { response } => response,
            other => panic!("commit refused: {other:?}"),
        };
        assert!(matches!(
            committed,
            HostResponse::BorrowCommitted { ref response, .. }
                if matches!(response.as_ref(), HostResponse::AtomicWritten { bytes: 16 })
        ));
        assert_eq!(std::fs::read(&target).unwrap(), b"{\"entries\":[1]}\n");
        assert_eq!(
            kernels
                .dispatch(
                    RequestId(14),
                    HostRequest::FsBorrowCommit {
                        operation_id: "borrowed-operation-1".into(),
                        request_sha256: request_sha256.clone(),
                    },
                )
                .outcome,
            ResponseOutcome::Ok {
                response: committed.clone()
            },
        );
        assert_eq!(
            kernels
                .dispatch(
                    RequestId(15),
                    HostRequest::FsBorrowOffer {
                        offer: fixture.offer.clone()
                    }
                )
                .outcome,
            ResponseOutcome::Ok { response: accepted },
        );
        match kernels
            .dispatch(
                RequestId(16),
                HostRequest::FsBorrowCommit {
                    operation_id: "borrowed-operation-1".into(),
                    request_sha256: "e".repeat(64),
                },
            )
            .outcome
        {
            ResponseOutcome::Err { error } => assert_eq!(error.code, "borrow_replay_conflict"),
            other => panic!("changed commit was accepted: {other:?}"),
        }

        drop(kernels);
        drop(fixture);
        std::fs::remove_dir_all(&root).expect("cleanup borrowed root");
    }

    #[cfg(windows)]
    #[test]
    fn borrowed_write_refuses_the_sixty_fifth_uncommitted_offer() {
        let root = std::env::temp_dir().join(format!(
            "codevalanche-host-borrowed-capacity-{}-{}",
            std::process::id(),
            line!(),
        ));
        std::fs::create_dir_all(&root).expect("create borrowed root");
        let target = root.join("agent-tools.json");
        let request = HostRequest::FsWriteAtomic {
            path: target.clone(),
            content: "{}\n".into(),
            encoding: "utf8".into(),
            retain_staging: false,
        };
        let fixture =
            crate::borrowed_guard_win::offer_fixture(&target, "borrowed-over-capacity", &request)
                .expect("build real-handle offer");
        let kernels = Kernels::new();
        {
            let mut state = kernels.borrowed.lock().unwrap();
            for index in 0..MAX_ACCEPTED_BORROWS {
                let operation_id = format!("occupied-{index}");
                let request_sha256 = format!("{index:064x}");
                state.accepted.insert(
                    operation_id.clone(),
                    AcceptedBorrow {
                        handles: Vec::new(),
                        request: request.clone(),
                        offer_sha256: "a".repeat(64),
                        request_sha256: request_sha256.clone(),
                        accepted_response: HostResponse::BorrowAccepted {
                            operation_id,
                            pid: std::process::id(),
                            birth: "fixture".into(),
                            anchor_identity: "fixture".into(),
                            request_sha256,
                            protocol_sha256: "b".repeat(64),
                        },
                    },
                );
            }
        }
        let mut kernels = kernels;
        match kernels
            .dispatch(
                RequestId(20),
                HostRequest::FsBorrowOffer {
                    offer: fixture.offer.clone(),
                },
            )
            .outcome
        {
            ResponseOutcome::Err { error } => assert_eq!(error.code, "borrow_capacity"),
            other => panic!("capacity overflow was accepted: {other:?}"),
        }
        drop(kernels);

        let mut saturated = Kernels::new();
        {
            let mut state = saturated.borrowed.lock().unwrap();
            state.retired_seen = vec![u64::MAX; BORROW_HISTORY_WORDS];
            state.retired_seen_bits = BORROW_HISTORY_WORDS * u64::BITS as usize;
        }
        match saturated
            .dispatch(
                RequestId(21),
                HostRequest::FsBorrowOffer {
                    offer: fixture.offer.clone(),
                },
            )
            .outcome
        {
            ResponseOutcome::Err { error } => assert_eq!(error.code, "borrow_history_saturated"),
            other => panic!("saturated history admitted fresh work: {other:?}"),
        }
        drop(saturated);
        drop(fixture);
        std::fs::remove_dir_all(&root).expect("cleanup borrowed root");
    }

    #[cfg(windows)]
    #[test]
    fn borrowed_commit_receipts_are_exact_and_bounded_to_1024() {
        let root = std::env::temp_dir().join(format!(
            "codevalanche-host-borrowed-receipts-{}-{}",
            std::process::id(),
            line!(),
        ));
        std::fs::create_dir_all(&root).expect("create borrowed root");
        let target = root.join("agent-tools.json");
        let request = HostRequest::FsWriteAtomic {
            path: target.clone(),
            content: "{}\n".into(),
            encoding: "utf8".into(),
            retain_staging: false,
        };
        let fixture = crate::borrowed_guard_win::offer_fixture(&target, "newest-receipt", &request)
            .expect("build real-handle offer");
        let request_sha256 = fixture.offer["operationSha256"]
            .as_str()
            .unwrap()
            .to_owned();
        let mut kernels = Kernels::new();
        {
            let mut state = kernels.borrowed.lock().unwrap();
            for index in 0..MAX_BORROW_RECEIPTS {
                let operation_id = format!("old-receipt-{index}");
                state.remember_borrowed_operation(&operation_id);
                let digest = format!("{index:064x}");
                let accepted_response = HostResponse::BorrowAccepted {
                    operation_id: operation_id.clone(),
                    pid: 1,
                    birth: "fixture".into(),
                    anchor_identity: "fixture".into(),
                    request_sha256: digest.clone(),
                    protocol_sha256: "b".repeat(64),
                };
                state.receipts.insert(
                    operation_id.clone(),
                    BorrowReceipt {
                        offer_sha256: "a".repeat(64),
                        request_sha256: digest.clone(),
                        accepted_response,
                        result: Ok(HostResponse::BorrowCommitted {
                            operation_id: operation_id.clone(),
                            request_sha256: digest,
                            receipt_sha256: "c".repeat(64),
                            response: Box::new(HostResponse::AtomicWritten { bytes: 0 }),
                        }),
                    },
                );
                state.receipt_order.push_back(operation_id);
            }
        }
        assert!(matches!(
            kernels
                .dispatch(
                    RequestId(30),
                    HostRequest::FsBorrowOffer {
                        offer: fixture.offer.clone()
                    }
                )
                .outcome,
            ResponseOutcome::Ok {
                response: HostResponse::BorrowAccepted { .. }
            }
        ));
        assert!(matches!(
            kernels
                .dispatch(
                    RequestId(31),
                    HostRequest::FsBorrowCommit {
                        operation_id: "newest-receipt".into(),
                        request_sha256,
                    },
                )
                .outcome,
            ResponseOutcome::Ok {
                response: HostResponse::BorrowCommitted { .. }
            }
        ));
        {
            let state = kernels.borrowed.lock().unwrap();
            assert_eq!(state.receipts.len(), MAX_BORROW_RECEIPTS);
            assert!(!state.receipts.contains_key("old-receipt-0"));
            assert!(state.receipts.contains_key(&borrowed_state_key(
                "workspace-agent-tool-history",
                "newest-receipt"
            )));
        }
        match kernels
            .dispatch(
                RequestId(32),
                HostRequest::FsBorrowCommit {
                    operation_id: "old-receipt-0".into(),
                    request_sha256: "0".repeat(64),
                },
            )
            .outcome
        {
            ResponseOutcome::Err { error } => {
                assert_eq!(error.code, "borrow_retired_or_history_collision")
            }
            other => panic!("evicted receipt replay was accepted: {other:?}"),
        }
        let mut evicted_offer = fixture.offer.clone();
        evicted_offer["operationId"] = serde_json::json!("old-receipt-0");
        match kernels
            .dispatch(
                RequestId(33),
                HostRequest::FsBorrowOffer {
                    offer: evicted_offer,
                },
            )
            .outcome
        {
            ResponseOutcome::Err { error } => {
                assert_eq!(error.code, "borrow_retired_or_history_collision")
            }
            other => panic!("evicted operation id was re-admitted: {other:?}"),
        }
        {
            let mut state = kernels.borrowed.lock().unwrap();
            state.retired_seen = vec![u64::MAX; BORROW_HISTORY_WORDS];
            state.retired_seen_bits = BORROW_HISTORY_WORDS * u64::BITS as usize;
        }
        assert!(matches!(
            kernels
                .dispatch(
                    RequestId(34),
                    HostRequest::FsBorrowCommit {
                        operation_id: "newest-receipt".into(),
                        request_sha256: fixture.offer["operationSha256"].as_str().unwrap().into(),
                    },
                )
                .outcome,
            ResponseOutcome::Ok {
                response: HostResponse::BorrowCommitted { .. }
            }
        ));
        assert!(matches!(
            kernels
                .dispatch(
                    RequestId(35),
                    HostRequest::FsBorrowOffer {
                        offer: fixture.offer.clone()
                    }
                )
                .outcome,
            ResponseOutcome::Ok {
                response: HostResponse::BorrowAccepted { .. }
            }
        ));
        let mut fresh_offer = fixture.offer.clone();
        fresh_offer["operationId"] = serde_json::json!("fresh-after-saturation");
        match kernels
            .dispatch(
                RequestId(36),
                HostRequest::FsBorrowOffer { offer: fresh_offer },
            )
            .outcome
        {
            ResponseOutcome::Err { error } => assert_eq!(error.code, "borrow_history_saturated"),
            other => panic!("saturated history admitted fresh work: {other:?}"),
        }
        drop(kernels);
        drop(fixture);
        std::fs::remove_dir_all(&root).expect("cleanup borrowed root");
    }

    #[cfg(windows)]
    #[test]
    fn borrowed_commit_replays_a_definitive_native_refusal() {
        let root = std::env::temp_dir().join(format!(
            "codevalanche-host-borrowed-refusal-{}-{}",
            std::process::id(),
            line!(),
        ));
        std::fs::create_dir_all(&root).expect("create borrowed root");
        let target = root.join("agent-tools.json");
        let request = HostRequest::FsWriteAtomic {
            path: target.clone(),
            content: "not-hex".into(),
            encoding: "hex".into(),
            retain_staging: false,
        };
        let fixture =
            crate::borrowed_guard_win::offer_fixture(&target, "borrowed-refusal", &request)
                .expect("build real-handle offer");
        let request_sha256 = fixture.offer["operationSha256"]
            .as_str()
            .unwrap()
            .to_owned();
        let mut kernels = Kernels::new();
        assert!(matches!(
            kernels
                .dispatch(
                    RequestId(40),
                    HostRequest::FsBorrowOffer {
                        offer: fixture.offer.clone()
                    }
                )
                .outcome,
            ResponseOutcome::Ok {
                response: HostResponse::BorrowAccepted { .. }
            }
        ));
        let first = kernels
            .dispatch(
                RequestId(41),
                HostRequest::FsBorrowCommit {
                    operation_id: "borrowed-refusal".into(),
                    request_sha256: request_sha256.clone(),
                },
            )
            .outcome;
        let replay = kernels
            .dispatch(
                RequestId(42),
                HostRequest::FsBorrowCommit {
                    operation_id: "borrowed-refusal".into(),
                    request_sha256,
                },
            )
            .outcome;
        match &first {
            ResponseOutcome::Err { error } => assert_eq!(error.code, "malformed_payload"),
            other => panic!("invalid native write was accepted: {other:?}"),
        }
        assert_eq!(replay, first);
        assert!(!target.exists());
        drop(kernels);
        drop(fixture);
        std::fs::remove_dir_all(&root).expect("cleanup borrowed root");
    }

    #[cfg(windows)]
    #[test]
    fn local_prefix_cache_borrow_retains_exact_handles_but_effects_stay_disconnected() {
        use codevalanche_host_api::request::WireLocalPrefixCacheCommit;

        let root = std::env::temp_dir().join(format!(
            "codevalanche-host-local-prefix-offer-only-{}-{}",
            std::process::id(),
            line!(),
        ));
        std::fs::create_dir_all(&root).expect("create prefix-cache root");
        let affinity = "a".repeat(64);
        let namespace = "b".repeat(64);
        let publication = "c".repeat(32);
        let pending_filename = format!("{affinity}.{publication}.pending");
        let final_filename = format!("{affinity}.{publication}.slot");
        let pending = root.join(&pending_filename);
        let save = b"offer-only-vendor-prefix";
        std::fs::write(&pending, save).expect("write pending bytes");
        let save_sha256 = codevalanche_sha256::sha256_hex(save);
        let index_bytes = serde_json::to_vec(&serde_json::json!({
            "format":"codevalanche.prompt_cache_index.v1",
            "namespace":namespace,
            "entries":[{
                "affinity":affinity,
                "filename":final_filename,
                "sizeBytes":save.len(),
                "sha256":save_sha256,
                "lastUsedMs":1,
            }],
        }))
        .unwrap();
        let request = HostRequest::FsLocalPrefixCacheCommit(WireLocalPrefixCacheCommit {
            resource: "local-prefix-cache".into(),
            operation_id: "offer-only-operation".into(),
            request_lease_id: "lease-fixture".into(),
            request_lease_digest: "d".repeat(64),
            cache_root: root.clone(),
            cache_root_identity_sha256:
                crate::borrowed_guard_win::directory_identity_sha256(&root).unwrap(),
            cache_namespace_sha256: namespace,
            slot_id: 0,
            affinity_sha256: affinity,
            slot_identity_before_sha256: None,
            pending_filename,
            final_filename: final_filename.clone(),
            publication_id: publication,
            save_bytes: save.len() as u64,
            save_sha256,
            index_filename: "index.json".into(),
            index_pending_filename: "index.pending".into(),
            index_before_sha256: None,
            index_after_sha256: codevalanche_sha256::sha256_hex(&index_bytes),
            index_document_base64: codevalanche_native_protocol::bulk::base64_encode(&index_bytes),
            entry_count_after: 1,
            total_bytes_after: save.len() as u64,
            delete_targets: Vec::new(),
            max_entries: 8,
            file_upper_bound_bytes: 1024,
            total_upper_bound_bytes: 2048,
        });
        let fixture = crate::borrowed_guard_win::offer_fixture(
            &root,
            "offer-only-operation",
            &request,
        )
        .expect("build offer-only fixture");
        let admitted_request: HostRequest =
            serde_json::from_value(fixture.offer["operation"].clone()).unwrap();
        let mut receiver = Kernels::new();
        assert!(matches!(
            receiver
                .dispatch(
                    RequestId(45),
                    HostRequest::FsBorrowOffer {
                        offer: fixture.offer.clone(),
                    },
                )
                .outcome,
            ResponseOutcome::Ok {
                response: HostResponse::BorrowAccepted { .. }
            }
        ));
        assert_eq!(std::fs::read(&pending).unwrap(), save);
        assert!(!root.join(&final_filename).exists());
        assert!(!root.join("index.json").exists());

        match Kernels::new().dispatch(RequestId(46), admitted_request).outcome {
            ResponseOutcome::Err { error } => {
                assert_eq!(error.code, "local_prefix_cache_disconnected")
            }
            other => panic!("direct request unexpectedly performed effects: {other:?}"),
        }
        assert_eq!(std::fs::read(&pending).unwrap(), save);
        assert!(!root.join(&final_filename).exists());
        assert!(!root.join("index.json").exists());

        drop(receiver);
        drop(fixture);
        std::fs::remove_dir_all(std::path::PathBuf::from(format!(
            "{}.lock",
            root.to_string_lossy()
        )))
        .expect("cleanup marker namespace");
        std::fs::remove_dir_all(root).expect("cleanup root");
    }

    #[cfg(windows)]
    #[test]
    fn local_prefix_cache_borrow_commits_multieffect_and_replays_exact_receipt() {
        use codevalanche_host_api::request::WireLocalPrefixCacheCommit;

        let root = std::env::temp_dir().join(format!(
            "codevalanche-host-local-prefix-borrow-{}-{}",
            std::process::id(),
            line!(),
        ));
        let journal_state = root.parent().unwrap().join(format!(
            ".codevalanche-prefix-cache-journal.{}",
            "b".repeat(16)
        ));
        let _ = std::fs::remove_dir_all(&journal_state);
        std::fs::create_dir_all(&root).expect("create prefix-cache root");
        let affinity = "a".repeat(64);
        let namespace = "b".repeat(64);
        let publication = "c".repeat(32);
        let operation_id = "local-cache-operation-1";
        let pending_filename = format!("{affinity}.{publication}.pending");
        let final_filename = format!("{affinity}.{publication}.slot");
        let pending = root.join(&pending_filename);
        let save = b"vendor-prefix-bytes";
        std::fs::write(&pending, save).expect("write pending vendor bytes");
        let save_sha256 = codevalanche_sha256::sha256_hex(save);
        let delete_filename = format!("{}.{}.slot", "9".repeat(64), "8".repeat(32));
        let delete_path = root.join(&delete_filename);
        let delete_bytes = b"old-prefix-bytes";
        std::fs::write(&delete_path, delete_bytes).expect("write old slot");
        let delete_identity =
            crate::borrowed_guard_win::file_identity_sha256(&delete_path).unwrap();
        let index_before = b"old-index";
        std::fs::write(root.join("index.json"), index_before).expect("write prior index");
        let index_bytes = serde_json::to_vec(&serde_json::json!({
            "format":"codevalanche.prompt_cache_index.v1",
            "namespace":namespace,
            "entries":[{
                "affinity":affinity,
                "filename":final_filename,
                "sizeBytes":save.len(),
                "sha256":save_sha256,
                "lastUsedMs":1,
            }],
        }))
        .unwrap();
        let request = HostRequest::FsLocalPrefixCacheCommit(WireLocalPrefixCacheCommit {
            resource: "local-prefix-cache".into(),
            operation_id: operation_id.into(),
            request_lease_id: "lease-1".into(),
            request_lease_digest: "d".repeat(64),
            cache_root: root.clone(),
            cache_root_identity_sha256: crate::borrowed_guard_win::directory_identity_sha256(&root)
                .unwrap(),
            cache_namespace_sha256: namespace,
            slot_id: 0,
            affinity_sha256: affinity,
            slot_identity_before_sha256: Some(delete_identity.clone()),
            pending_filename,
            final_filename: final_filename.clone(),
            publication_id: publication.clone(),
            save_bytes: save.len() as u64,
            save_sha256,
            index_filename: "index.json".into(),
            index_pending_filename: "index.pending".into(),
            index_before_sha256: Some(codevalanche_sha256::sha256_hex(index_before)),
            index_after_sha256: codevalanche_sha256::sha256_hex(&index_bytes),
            index_document_base64: codevalanche_native_protocol::bulk::base64_encode(&index_bytes),
            entry_count_after: 1,
            total_bytes_after: save.len() as u64,
            delete_targets: vec![codevalanche_host_api::request::WirePrefixCacheDeleteTarget {
                filename: delete_filename,
                identity_sha256: delete_identity,
                size_bytes: delete_bytes.len() as u64,
                sha256: codevalanche_sha256::sha256_hex(delete_bytes),
            }],
            max_entries: 8,
            file_upper_bound_bytes: 1024,
            total_upper_bound_bytes: 2048,
        });
        let fixture = crate::borrowed_guard_win::offer_fixture(&root, operation_id, &request)
            .expect("build local-prefix-cache offer");
        let offer = fixture.offer.clone();
        let request_sha256 = offer["operationSha256"].as_str().unwrap().to_owned();
        let request_lease_path = std::path::PathBuf::from(format!(
            "{}.lock",
            root.to_string_lossy()
        ))
        .join("requests")
        .join(format!(
            "{}.json",
            offer["operation"]["requestLeaseId"].as_str().unwrap()
        ));

        for (field, value) in [
            ("requestLeaseDigest", serde_json::json!("not-a-digest")),
            ("requestLeaseDigest", serde_json::json!("0".repeat(64))),
            (
                "resource",
                serde_json::json!("workspace-agent-tool-history"),
            ),
        ] {
            let mut forged = offer.clone();
            forged["operation"][field] = value;
            let parsed: HostRequest =
                serde_json::from_value(forged["operation"].clone()).unwrap();
            forged["operationSha256"] = serde_json::json!(
                codevalanche_sha256::sha256_hex(&serde_json::to_vec(&parsed).unwrap())
            );
            match Kernels::new()
                .dispatch(RequestId(49), HostRequest::FsBorrowOffer { offer: forged })
                .outcome
            {
                ResponseOutcome::Err { error } => assert_eq!(error.code, "borrow_invalid"),
                other => panic!("invalid lease/scope reached effects: {other:?}"),
            }
            assert_eq!(std::fs::read(&pending).unwrap(), save);
            assert_eq!(std::fs::read(root.join("index.json")).unwrap(), index_before);
            assert_eq!(std::fs::read(&delete_path).unwrap(), delete_bytes);
            assert!(!root.join(&final_filename).exists());
        }
        let mut kernels = Kernels::new();
        match kernels
            .dispatch(RequestId(50), HostRequest::FsBorrowOffer { offer })
            .outcome
        {
            ResponseOutcome::Ok {
                response: HostResponse::BorrowAccepted { .. },
            } => {}
            other => panic!("local-prefix offer refused: {other:?}"),
        }

        drop(fixture);
        assert!(
            std::fs::write(&request_lease_path, b"forged lease").is_err(),
            "receiver did not retain the trusted lease against writes",
        );
        assert!(
            std::fs::remove_file(&request_lease_path).is_err(),
            "receiver did not retain the trusted lease against deletion",
        );
        let moved = root.join("moved.pending");
        assert!(
            std::fs::rename(&pending, &moved).is_err(),
            "receiver did not retain pending-slot custody after sender release",
        );
        assert!(
            std::fs::rename(&delete_path, root.join("moved-old.slot")).is_err(),
            "receiver did not retain delete-target custody",
        );
        assert!(
            std::fs::rename(root.join("index.json"), root.join("moved-index.json")).is_err(),
            "receiver did not retain prior-index custody",
        );
        let first = kernels
            .dispatch(
                RequestId(51),
                HostRequest::FsBorrowCommit {
                    operation_id: operation_id.into(),
                    request_sha256: request_sha256.clone(),
                },
            )
            .outcome;
        let replay = kernels
            .dispatch(
                RequestId(52),
                HostRequest::FsBorrowCommit {
                    operation_id: operation_id.into(),
                    request_sha256,
                },
            )
            .outcome;
        match &first {
            ResponseOutcome::Ok {
                response: HostResponse::BorrowCommitted { response, .. },
            } if matches!(
                response.as_ref(),
                HostResponse::LocalPrefixCacheCommitted(committed)
                    if committed.handles_retained_through_commit
                        && committed.durable
                        && committed.committed
            ) => {}
            other => panic!("prefix-cache commit failed: {other:?}"),
        }
        assert_eq!(replay, first, "exact native receipt did not replay");
        assert!(!pending.exists());
        assert_eq!(std::fs::read(root.join(&final_filename)).unwrap(), save);
        assert_eq!(std::fs::read(root.join("index.json")).unwrap(), index_bytes);
        assert!(!root.join("index.pending").exists());
        assert!(!delete_path.exists());
        assert!(!root
            .join(format!(".index.replaced.{publication}"))
            .exists());

        let workspace_target = root.join("agent-tools.json");
        let workspace_request = HostRequest::FsWriteAtomic {
            path: workspace_target.clone(),
            content: "{}\n".into(),
            encoding: "utf8".into(),
            retain_staging: false,
        };
        let workspace_fixture = crate::borrowed_guard_win::offer_fixture(
            &workspace_target,
            operation_id,
            &workspace_request,
        )
        .expect("build same-id workspace offer");
        let workspace_digest = workspace_fixture.offer["operationSha256"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(matches!(
            kernels
                .dispatch(
                    RequestId(53),
                    HostRequest::FsBorrowOffer {
                        offer: workspace_fixture.offer.clone()
                    }
                )
                .outcome,
            ResponseOutcome::Ok {
                response: HostResponse::BorrowAccepted { .. }
            }
        ));
        assert!(matches!(
            kernels
                .dispatch(
                    RequestId(54),
                    HostRequest::FsBorrowCommit {
                        operation_id: operation_id.into(),
                        request_sha256: workspace_digest,
                    }
                )
                .outcome,
            ResponseOutcome::Ok {
                response: HostResponse::BorrowCommitted { .. }
            }
        ));
        assert_eq!(std::fs::read(&workspace_target).unwrap(), b"{}\n");
        drop(workspace_fixture);
        drop(kernels);
        std::fs::remove_dir_all(std::path::PathBuf::from(format!(
            "{}.lock",
            root.to_string_lossy()
        )))
        .expect("cleanup marker namespace");
        std::fs::remove_dir_all(&root).expect("cleanup prefix-cache root");
        std::fs::remove_dir_all(&journal_state).expect("cleanup prefix-cache journal");
    }

    #[test]
    fn atomic_temp_sweep_returns_exact_removed_paths_and_refuses_relative_roots() {
        use std::fs;
        use std::time::{Duration, SystemTime};

        let root = std::env::temp_dir().join(format!(
            "codevalanche-host-atomic-sweep-{}-{}",
            std::process::id(),
            line!()
        ));
        fs::create_dir_all(root.join("nested")).expect("create root");
        // A name our publishers write, left by a process that is no longer there.
        let stale = root.join("nested/state.json.tmp.999999996.deadbeef");
        fs::write(&stale, "stale").expect("seed stale");
        fs::File::options()
            .write(true)
            .open(&stale)
            .expect("open stale")
            .set_times(
                fs::FileTimes::new().set_modified(SystemTime::now() - Duration::from_secs(60)),
            )
            .expect("age stale");
        let cutoff = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .expect("clock")
            .as_millis() as i64;

        let response = ok(HostRequest::FsSweepAtomicTemps {
            root: root.clone(),
            stale_before_ms: cutoff,
        });
        assert!(matches!(
            response,
            HostResponse::AtomicTempsSwept { removed_paths } if removed_paths == vec![stale]
        ));
        let refusal = err(HostRequest::FsSweepAtomicTemps {
            root: std::path::PathBuf::from("relative"),
            stale_before_ms: cutoff,
        });
        assert_eq!(refusal.code, "malformed_payload");
        fs::remove_dir_all(root).expect("cleanup root");
    }

    #[cfg(windows)]
    #[test]
    fn atomic_write_does_not_clear_a_read_only_target_to_force_replacement() {
        use std::fs;
        let root = std::env::temp_dir().join(format!(
            "codevalanche-host-atomic-readonly-{}-{}",
            std::process::id(),
            line!()
        ));
        fs::create_dir_all(&root).expect("create root");
        let target = root.join("protected.txt");
        fs::write(&target, "original\n").expect("seed target");
        let original_permissions = fs::metadata(&target).expect("metadata").permissions();
        let mut permissions = original_permissions.clone();
        permissions.set_readonly(true);
        fs::set_permissions(&target, permissions).expect("make read-only");

        let refusal = err(HostRequest::FsWriteAtomic {
            path: target.clone(),
            content: "replacement\n".into(),
            encoding: "utf8".into(),
            retain_staging: false,
        });
        assert_eq!(refusal.kernel, "fs");
        assert_eq!(
            fs::read_to_string(&target).expect("read protected"),
            "original\n"
        );

        fs::set_permissions(&target, original_permissions).expect("restore for cleanup");
        fs::remove_dir_all(&root).expect("cleanup root");
    }

    #[test]
    fn file_lock_lease_is_host_owned_busy_heartbeat_and_exact_release() {
        let base = planted_tree(line!());
        let path = base.join("state.json.lock");
        let mut kernels = Kernels::new();

        let lease_id = match kernels
            .handle(HostRequest::FsLockTryAcquire {
                path: path.clone(),
                stale_ms: 30_000,
                now_ms: 1_000_000,
            })
            .expect("acquire")
        {
            HostResponse::LockAcquired { lease_id } => lease_id,
            other => panic!("unexpected {other:?}"),
        };
        assert!(path.is_dir());
        assert!(matches!(
            kernels
                .handle(HostRequest::FsLockTryAcquire {
                    path: path.clone(),
                    stale_ms: 30_000,
                    now_ms: 1_001_000,
                })
                .expect("busy"),
            HostResponse::LockBusy
        ));
        assert_eq!(
            kernels
                .handle(HostRequest::FsLockHeartbeat {
                    lease_id: lease_id.clone(),
                    now_ms: 1_010_000,
                })
                .expect("heartbeat"),
            HostResponse::LockHeartbeat {
                lease_id: lease_id.clone()
            },
        );
        assert_eq!(
            kernels
                .handle(HostRequest::FsLockRelease {
                    lease_id: lease_id.clone()
                })
                .expect("release"),
            HostResponse::LockReleased {
                lease_id: lease_id.clone()
            },
        );
        assert!(!path.exists());
        let error = kernels
            .handle(HostRequest::FsLockRelease { lease_id })
            .expect_err("a released lease cannot be replayed")
            .with_label("fs.lockRelease");
        assert_eq!(error.code, "lock_lease_unknown");
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn dropping_the_host_releases_every_file_lock_lease() {
        let base = planted_tree(line!());
        let path = base.join("drop.lock");
        {
            let mut kernels = Kernels::new();
            assert!(matches!(
                kernels
                    .handle(HostRequest::FsLockTryAcquire {
                        path: path.clone(),
                        stale_ms: 30_000,
                        now_ms: 1_000_000,
                    })
                    .expect("acquire"),
                HostResponse::LockAcquired { .. }
            ));
            assert!(path.exists());
        }
        assert!(!path.exists(), "host teardown leaked a compatibility lock");
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn n10_izolare_testul_familiilor_nu_creeaza_radacina_lipsa_a_altui_test() {
        let family = missing_root("every-family");
        every_family_reaches_a_kernel_at(&family);
        let other = missing_root("index-walk");
        let created = other.exists();
        let _ = std::fs::remove_dir_all(&family);
        assert!(!created, "testul familiilor a creat rădăcina pe care alt test o vrea lipsă: {}", other.display());
    }

    #[test]
    fn a_wired_index_request_against_a_missing_root_refuses_with_the_index_code() {
        // The contrast with the test above is the point: an unimplemented family
        // says `not_implemented`, and an implemented one that cannot do the job
        // says why, in its own kernel's vocabulary.
        let error = err(HostRequest::IndexWalk {
            root: missing_root("index-walk"),
            ignore: Vec::new(),
            max_entries: None,
            hash_content: true,
        });
        assert_eq!(error.kernel, "index");
        assert_eq!(error.code, "root_missing");
    }

    #[test]
    fn the_index_family_walks_greps_and_extracts_from_a_real_temp_tree() {
        use std::fs;
        let root = std::env::temp_dir().join(format!(
            "codevalanche-host-index-{}-{}",
            std::process::id(),
            line!()
        ));
        fs::create_dir_all(root.join("src")).expect("create tree");
        fs::write(
            root.join("src/lib.rs"),
            "pub fn alpha() {}\npub fn bravo() {}\n",
        )
        .expect("write lib");
        fs::write(root.join("README.md"), "alpha lives here\n").expect("write readme");
        fs::create_dir_all(root.join("node_modules/junk")).expect("create junk");
        fs::write(root.join("node_modules/junk/index.js"), "alpha\n").expect("write junk");

        let mut kernels = Kernels::new();

        let catalog = match kernels
            .dispatch(
                RequestId(1),
                HostRequest::IndexWalk {
                    root: root.clone(),
                    ignore: Vec::new(),
                    max_entries: None,
                    hash_content: true,
                },
            )
            .outcome
        {
            ResponseOutcome::Ok { response } => response,
            ResponseOutcome::Err { error } => panic!("walk refused: {error:?}"),
        };
        match catalog {
            HostResponse::Catalog {
                entries, truncated, ..
            } => {
                let paths: Vec<&str> = entries.iter().map(|e| e.path.as_str()).collect();
                assert!(paths.contains(&"src/lib.rs"), "{paths:?}");
                assert!(paths.contains(&"README.md"), "{paths:?}");
                // The default ignore floor keeps node_modules out without the
                // caller having to know it exists.
                assert!(
                    !paths.iter().any(|path| path.starts_with("node_modules")),
                    "the ignore floor must prune node_modules: {paths:?}"
                );
                assert!(!truncated);
            }
            other => panic!("unexpected {other:?}"),
        }

        let found = match kernels
            .dispatch(
                RequestId(2),
                HostRequest::IndexGrep {
                    root: root.clone(),
                    needle: needle_literal("alpha"),
                    include: Vec::new(),
                    exclude: Vec::new(),
                    max_matches: None,
                    max_matches_per_file: None,
                    whole_word: false,
                    use_workspace_ignore_files: false,
                },
            )
            .outcome
        {
            ResponseOutcome::Ok { response } => response,
            ResponseOutcome::Err { error } => panic!("grep refused: {error:?}"),
        };
        match found {
            HostResponse::FileMatches {
                files,
                total_matches,
                ..
            } => {
                assert_eq!(total_matches, 2, "one in lib.rs, one in README.md");
                let paths: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
                assert!(paths.contains(&"src/lib.rs"), "{paths:?}");
            }
            other => panic!("unexpected {other:?}"),
        }

        let symbols = match kernels
            .dispatch(
                RequestId(3),
                HostRequest::IndexSymbols {
                    root: root.clone(),
                    path: None,
                },
            )
            .outcome
        {
            ResponseOutcome::Ok { response } => response,
            ResponseOutcome::Err { error } => panic!("symbols refused: {error:?}"),
        };
        match symbols {
            HostResponse::Symbols { symbols, .. } => {
                let names: Vec<&str> = symbols.iter().map(|s| s.name.as_str()).collect();
                assert!(names.contains(&"alpha"), "{names:?}");
                assert!(names.contains(&"bravo"), "{names:?}");
            }
            other => panic!("unexpected {other:?}"),
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_walk_that_could_not_see_everything_says_so_on_the_catalog() {
        // The defect this pins: `index.walk` used to return `report.catalog` and
        // throw `report.errors` away, so a branch the walk refused to descend
        // came back as a SHORTER catalog with `truncated` false — indis-
        // tinguishable from a complete one.
        //
        // The depth cut is the error generator because it is deterministic on
        // every platform. An unreadable directory produces the same class of
        // error, but arranging one portably means ACLs on Windows and `chmod`
        // elsewhere; the TypeScript parity suite covers that case against a real
        // denied directory, and this covers the wire shape.
        use std::fs;
        let root = std::env::temp_dir().join(format!(
            "codevalanche-host-walk-errors-{}-{}",
            std::process::id(),
            line!()
        ));
        fs::create_dir_all(root.join("shallow")).expect("create tree");
        fs::write(root.join("shallow/kept.txt"), "kept\n").expect("write kept");
        fs::create_dir_all(root.join("a/b/c")).expect("create deep tree");
        fs::write(root.join("a/b/c/lost.txt"), "lost\n").expect("write lost");

        let mut kernels = Kernels::new();
        // Reaching into the private field on purpose: the request may only
        // tighten `max_entries`, and a depth of 64 would need a 65-directory
        // chain that Windows path limits make its own experiment.
        kernels.index_limits = IndexLimits {
            max_depth: 2,
            ..IndexLimits::DEFAULT
        };

        let response = match kernels
            .dispatch(
                RequestId(1),
                HostRequest::IndexWalk {
                    root: root.clone(),
                    ignore: Vec::new(),
                    max_entries: None,
                    hash_content: false,
                },
            )
            .outcome
        {
            ResponseOutcome::Ok { response } => response,
            ResponseOutcome::Err { error } => panic!("walk refused: {error:?}"),
        };
        match response {
            HostResponse::Catalog {
                entries,
                truncated,
                errors,
                ..
            } => {
                let paths: Vec<&str> = entries.iter().map(|e| e.path.as_str()).collect();
                assert!(paths.contains(&"shallow/kept.txt"), "{paths:?}");
                // The fixture must actually exhibit the defect: something is
                // missing, and no budget flag explains it.
                assert!(!paths.contains(&"a/b/c/lost.txt"), "{paths:?}");
                assert!(
                    !truncated,
                    "no entry budget was spent, so the flag stays false"
                );
                assert!(
                    errors.iter().any(|line| line.starts_with("a/b")),
                    "the cut branch must be named: {errors:?}"
                );
            }
            other => panic!("unexpected {other:?}"),
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn an_unfollowed_link_is_cataloged_as_a_link() {
        // Unix only: creating a symlink on Windows needs a privilege this suite
        // cannot assume, and a test that quietly passes because it never made
        // the link is worse than one that does not run. The Windows side is
        // covered by the TypeScript parity suite, which plants a junction and
        // skips loudly when the platform refuses.
        use std::fs;
        let root = std::env::temp_dir().join(format!(
            "codevalanche-host-walk-link-{}-{}",
            std::process::id(),
            line!()
        ));
        fs::create_dir_all(&root).expect("create tree");
        fs::write(root.join("real.txt"), "real\n").expect("write real");
        std::os::unix::fs::symlink(root.join("real.txt"), root.join("link.txt"))
            .expect("create symlink");

        let mut kernels = Kernels::new();
        let response = match kernels
            .dispatch(
                RequestId(1),
                HostRequest::IndexWalk {
                    root: root.clone(),
                    ignore: Vec::new(),
                    max_entries: None,
                    hash_content: false,
                },
            )
            .outcome
        {
            ResponseOutcome::Ok { response } => response,
            ResponseOutcome::Err { error } => panic!("walk refused: {error:?}"),
        };
        match response {
            HostResponse::Catalog { entries, .. } => {
                let link = entries
                    .iter()
                    .find(|entry| entry.path == "link.txt")
                    .expect("the link is cataloged, not hidden");
                assert!(link.is_link, "an unfollowed link must say so on the wire");
                let real = entries
                    .iter()
                    .find(|entry| entry.path == "real.txt")
                    .expect("the real file is cataloged");
                assert!(!real.is_link, "a plain file must not be flagged");
            }
            other => panic!("unexpected {other:?}"),
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn agent_turn_host_receipts_roundtrip_binary_edits_and_conflicts() {
        let base = std::env::temp_dir().join(format!("cv-agent-turn-host-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let root = base.join("work");
        let state = base.join("profile");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("țară cu spații.bin"), [0,1,255]).unwrap();
        let request = |action: &str| HostRequest::WorkspaceTurn { root: root.clone(), state_base: state.clone(), action: action.into(), turn_id: Some("turn-1".into()), previous_id: None, owner_pid: Some(std::process::id()), owner_birth: String::new(), recovery_requires_containment: false, custody_refs: Vec::new(), custody_proofs: Vec::new(), dead_owner_pids: Vec::new(), now_ms: 100 };
        assert!(matches!(ok(request("begin")), HostResponse::AgentTurn { .. }));
        std::fs::write(root.join("țară cu spații.bin"), [0,2,254]).unwrap();
        match ok(request("finish")) {
            HostResponse::AgentTurn { payload, .. } => assert_eq!(payload["changes"][0]["kind"], "modified"),
            other => panic!("unexpected {other:?}"),
        }
        std::fs::write(root.join("țară cu spații.bin"), [7,7,7]).unwrap();
        let refusal = err(request("undo"));
        assert_eq!(refusal.code, "stale_baseline");
        assert_eq!(std::fs::read(root.join("țară cu spații.bin")).unwrap(), [7,7,7]);
        std::fs::write(root.join("țară cu spații.bin"), [0,2,254]).unwrap();
        ok(request("undo"));
        assert_eq!(std::fs::read(root.join("țară cu spații.bin")).unwrap(), [0,1,255]);
        ok(request("redo"));
        assert_eq!(std::fs::read(root.join("țară cu spații.bin")).unwrap(), [0,2,254]);
        std::fs::remove_dir_all(base).unwrap();
    }
