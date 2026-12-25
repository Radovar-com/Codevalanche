//! Every comment of one pull request, read page by page.
use crate::{transport, Context, GithubError, Request};
use serde_json::Value;
use std::path::Path;

/// f30 (pas 2, lot 3): the conversation and inline review comments of one PR,
/// as Activity reads them, so the PR panel's "Ask agent to resolve" hands the
/// agent the reviewer's words. The second answer says that some could not be
/// read, so that nobody takes the ones here for all of them.
pub(crate) fn comments(ctx: &Context, req: &Request, root: &Path, number: u64) -> (Value, bool) {
    all_comments(number, |args| Ok(transport::workspace_run(ctx, req, root, args, 15000)?.stdout))
}
fn all_comments(number: u64, mut run: impl FnMut(&[String]) -> Result<String, GithubError>) -> (Value, bool) {
    use codevalanche_github::args::{comments_args, COMMENTS_MAX_PAGES};
    let (mut all, mut incomplete) = (Vec::new(), false);
    for (review, kind) in [(false, "issue"), (true, "review")] {
        for page in 1..=COMMENTS_MAX_PAGES {
            let rows = comments_args(number, review, page)
                .and_then(|args| run(&args))
                .ok()
                .and_then(|text| serde_json::from_str::<Vec<Value>>(&text).ok());
            let Some(rows) = rows else {
                incomplete = true;
                break;
            };
            let full = rows.len() == 100;
            all.extend(codevalanche_github::activity::comments(&Value::Array(rows), kind));
            if !full {
                break;
            }
            incomplete |= page == COMMENTS_MAX_PAGES;
        }
    }
    (Value::Array(all), incomplete)
}

#[cfg(test)]
mod comment_pages_tests {
    use super::*;
    use serde_json::json;

    fn page(ids: std::ops::Range<u64>) -> String {
        Value::Array(ids.map(|id| json!({"id": id, "body": format!("comment {id}")})).collect()).to_string()
    }

    #[test]
    fn the_newest_comments_are_read_and_a_failed_read_is_not_no_comments() {
        let (all, incomplete) = all_comments(42, |args| Ok(match args[3].as_str() {
            path if path.contains("issues/42") && path.ends_with("&page=1") => page(1..101),
            path if path.contains("issues/42") && path.ends_with("&page=2") => page(101..103),
            path if path.contains("pulls/42") && path.ends_with("&page=1") => page(200..201),
            path => panic!("{path}"),
        }));
        let all = all.as_array().unwrap();
        assert_eq!((all.len(), &all[101]["body"], incomplete), (103, &json!("comment 102"), false));

        let (all, incomplete) = all_comments(42, |args| {
            if args[3].contains("pulls/42") { Err(GithubError::new("provider_failed", "HTTP 502")) } else { Ok(page(1..2)) }
        });
        assert_eq!((all.as_array().unwrap().len(), incomplete), (1, true));
    }
}
