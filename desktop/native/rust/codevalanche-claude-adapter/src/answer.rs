//! Claude may send both streamed text and complete or incremental assistant
//! frames. Keep one answer per message, in the order messages first appeared.
#[derive(Default)]
struct AnswerMessage {
    id: String,
    streamed: String,
    framed: String,
}

impl AnswerMessage {
    fn text(&self) -> &str {
        if self.framed.starts_with(&self.streamed) {
            &self.framed
        } else {
            &self.streamed
        }
    }
}

#[derive(Default)]
pub(super) struct Answer {
    closed: Vec<String>,
    open: Vec<AnswerMessage>,
}

impl Answer {
    fn message(&mut self, id: &str) -> &mut AnswerMessage {
        let index = match self.open.iter().position(|m| m.id == id) {
            Some(index) => index,
            None => {
                self.open.push(AnswerMessage {
                    id: id.into(),
                    ..Default::default()
                });
                self.open.len() - 1
            }
        };
        &mut self.open[index]
    }

    pub(super) fn streamed(&mut self, id: &str, text: &str) {
        self.message(id).streamed.push_str(text)
    }

    pub(super) fn framed<'a>(&mut self, id: &str, text: &'a str) -> &'a str {
        let m = self.message(id);
        // A cumulative frame repeats the prefix already stored. A separate
        // text block only contains the new words. Never copy the prefix back.
        let delta = text.strip_prefix(m.framed.as_str()).unwrap_or(text);
        m.framed.push_str(delta);
        if m.streamed.is_empty() { delta } else { "" }
    }

    fn open_text(&self) -> String {
        self.open
            .iter()
            .map(AnswerMessage::text)
            .filter(|s| !s.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n\n")
    }

    pub(super) fn close(&mut self, reported: Option<&str>) {
        let body = self.open_text();
        let body = body.trim();
        let result = reported.unwrap_or("").trim();
        let flat = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
        let combined = if body.is_empty() {
            result.into()
        } else if result.is_empty() || flat(body).contains(&flat(result)) {
            body.into()
        } else {
            format!("{body}\n\n{result}")
        };
        self.open.clear();
        if !combined.is_empty() {
            self.closed.push(combined)
        }
    }

    pub(super) fn text(&self) -> String {
        let mut turns = self.closed.join("\n\n");
        let open = self.open_text();
        let body = open.trim();
        if !body.is_empty() {
            if !turns.is_empty() {
                turns.push_str("\n\n");
            }
            turns.push_str(body);
        }
        turns
    }
}
