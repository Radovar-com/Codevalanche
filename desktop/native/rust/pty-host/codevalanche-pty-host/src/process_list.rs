//! Validation of the variable-length process list returned by a Windows job.

pub(crate) fn process_ids(assigned: u32, listed: u32, ids: &[usize]) -> Option<Vec<u32>> {
    if listed != assigned {
        return None;
    }
    ids.get(..usize::try_from(listed).ok()?)?
        .iter()
        .map(|pid| u32::try_from(*pid).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::process_ids;

    #[test]
    fn refuses_an_incomplete_job_even_above_the_capacity_limit() {
        assert_eq!(process_ids(4097, 2, &[10, 11]), None);
    }

    #[test]
    #[cfg(target_pointer_width = "64")]
    fn refuses_a_process_id_that_cannot_fit_in_a_windows_pid() {
        assert_eq!(process_ids(1, 1, &[u32::MAX as usize + 1]), None);
    }

    #[test]
    fn accepts_only_a_complete_list_that_fits_the_storage() {
        assert_eq!(process_ids(2, 2, &[10, 11]), Some(vec![10, 11]));
        assert_eq!(process_ids(0, 0, &[]), Some(vec![]));
        assert_eq!(process_ids(2, 2, &[10]), None);
        assert_eq!(process_ids(2, 1, &[10]), None);
    }
}
