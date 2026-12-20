use super::{SecretEdit, SecretStreamReader};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};
#[derive(Clone)]
struct Part {
    start: usize,
    end: usize,
    input_start: usize,
    input_end: usize,
    literal: Option<Vec<u16>>,
}
/// Indexed projections retain only references to the canonical raw assembly and public markers.
pub(super) struct View {
    input: Reader,
    parts: RefCell<Vec<Part>>,
    length: Cell<usize>,
}
#[derive(Clone)]
pub(super) enum Reader {
    Raw(Rc<dyn SecretStreamReader>),
    View(Rc<View>),
}
impl Reader {
    pub fn len(&self) -> usize {
        match self {
            Self::Raw(r) => r.len(),
            Self::View(v) => v.length.get(),
        }
    }
    pub fn read(&self, start: usize, end: usize) -> Vec<u16> {
        match self {
            Self::Raw(r) => r.read(start, end),
            Self::View(v) => v.read(start, end),
        }
    }
    pub fn origin(&self, start: usize, end: usize) -> (usize, usize) {
        match self {
            Self::Raw(r) => r.origin(start, end),
            Self::View(v) => v.origin(start, end),
        }
    }
}
impl View {
    pub fn new(input: Reader) -> Rc<Self> {
        Rc::new(Self {
            input,
            parts: RefCell::new(vec![]),
            length: Cell::new(0),
        })
    }
    pub fn len(&self) -> usize {
        self.length.get()
    }
    pub fn reference(&self, start: usize, end: usize) -> usize {
        let output = self.length.get();
        if start == end {
            return output;
        }
        let mut parts = self.parts.borrow_mut();
        if let Some(previous) = parts
            .last_mut()
            .filter(|p| p.literal.is_none() && p.input_end == start)
        {
            previous.end += end - start;
            previous.input_end = end
        } else {
            parts.push(Part {
                start: output,
                end: output + end - start,
                input_start: start,
                input_end: end,
                literal: None,
            })
        }
        self.length.set(output + end - start);
        output
    }
    pub fn replace(&self, start: usize, end: usize, literal: &[u16]) -> usize {
        let output = self.length.get();
        self.parts.borrow_mut().push(Part {
            start: output,
            end: output + literal.len(),
            input_start: start,
            input_end: end,
            literal: Some(literal.to_vec()),
        });
        self.length.set(output + literal.len());
        output
    }
    pub fn extend(&self, end: usize) {
        if let Some(part) = self
            .parts
            .borrow_mut()
            .last_mut()
            .filter(|p| p.literal.is_some())
        {
            part.input_end = end
        }
    }
    pub fn release(&self) {
        self.parts.borrow_mut().clear();
        self.length.set(0)
    }
    fn at(parts: &[Part], offset: usize) -> usize {
        parts
            .partition_point(|p| p.end <= offset)
            .min(parts.len().saturating_sub(1))
    }
    pub fn read(&self, mut start: usize, end: usize) -> Vec<u16> {
        let parts = self.parts.borrow();
        let mut out = vec![];
        if start >= end || parts.is_empty() {
            return out;
        }
        for part in parts.iter().skip(Self::at(&parts, start)) {
            if start >= end {
                break;
            }
            let until = end.min(part.end);
            if let Some(literal) = &part.literal {
                out.extend_from_slice(&literal[start - part.start..until - part.start])
            } else {
                out.extend(self.input.read(
                    part.input_start + start - part.start,
                    part.input_start + until - part.start,
                ))
            }
            start = until
        }
        out
    }
    pub fn origin(&self, start: usize, end: usize) -> (usize, usize) {
        let parts = self.parts.borrow();
        if parts.is_empty() {
            return (0, 0);
        }
        let first = &parts[Self::at(
            &parts,
            if start == self.len() {
                start.saturating_sub(1)
            } else {
                start
            },
        )];
        let last = &parts[Self::at(&parts, end.saturating_sub(1))];
        let a = if first.literal.is_none() {
            first.input_start + start - first.start
        } else {
            first.input_start
        };
        let b = if last.literal.is_none() {
            last.input_start + end - last.start
        } else {
            last.input_end
        };
        (self.input.origin(a, a).0, self.input.origin(b, b).1)
    }
    fn flatten(&self, mut start: usize, end: usize) -> Vec<SecretEdit> {
        let parts = self.parts.borrow();
        let mut out = vec![];
        if start >= end || parts.is_empty() {
            return out;
        }
        for part in parts.iter().skip(Self::at(&parts, start)) {
            if start >= end {
                break;
            }
            let until = end.min(part.end);
            if let Some(literal) = &part.literal {
                let (a, b) = self.input.origin(part.input_start, part.input_end);
                out.push(SecretEdit {
                    start: a,
                    end: b,
                    text: literal[start - part.start..until - part.start].to_vec(),
                })
            } else if let Reader::View(v) = &self.input {
                out.extend(v.flatten(
                    part.input_start + start - part.start,
                    part.input_start + until - part.start,
                ))
            }
            start = until
        }
        out
    }
    pub fn edits(&self) -> Vec<SecretEdit> {
        let mut pieces = vec![];
        for part in self.parts.borrow().iter() {
            if let Some(literal) = &part.literal {
                let (a, b) = self.input.origin(part.input_start, part.input_end);
                pieces.push(SecretEdit {
                    start: a,
                    end: b,
                    text: literal.clone(),
                })
            } else if let Reader::View(v) = &self.input {
                pieces.extend(v.flatten(part.input_start, part.input_end))
            }
        }
        let mut out: Vec<SecretEdit> = vec![];
        for part in pieces {
            if let Some(previous) = out.last_mut().filter(|p| part.start < p.end) {
                previous.end = previous.end.max(part.end);
                previous.text.extend(part.text)
            } else {
                out.push(part)
            }
        }
        out
    }
}
