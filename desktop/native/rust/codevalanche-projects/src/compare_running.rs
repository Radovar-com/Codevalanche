//! Totals of the review shown while an agent is still working.
use super::wire;

#[derive(Default)]
pub(super) struct RunningReviewSummary {
    pub(super) file_count: usize,
    pub(super) added_line_count: u64,
    pub(super) deleted_line_count: u64,
    pub(super) first_changed_path: Option<String>,
    pub(super) skipped_file_count: usize,
    pub(super) partial_line_file_count: usize,
}

impl RunningReviewSummary {
    pub(super) fn finish(self) -> wire::Review {
        wire::Review {
            file_count: self.file_count, added: self.added_line_count,
            deleted: self.deleted_line_count, first: self.first_changed_path,
            skipped: (self.skipped_file_count != 0).then_some(self.skipped_file_count),
            partial: (self.partial_line_file_count != 0).then_some(self.partial_line_file_count),
        }
    }

    pub(super) fn record(&mut self, path: String, counts: Option<(usize, usize)>) {
        self.file_count += 1;
        self.first_changed_path.get_or_insert(path);
        if let Some((added, deleted)) = counts {
            self.added_line_count += added as u64;
            self.deleted_line_count += deleted as u64;
        } else {
            self.partial_line_file_count += 1;
        }
    }
}
