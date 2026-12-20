//! Native locale-sensitive presentation ordering.
use icu_collator::{options::CollatorOptions, Collator, CollatorBorrowed};
use std::{cmp::Ordering, sync::OnceLock};
pub fn compare(left: &str, right: &str) -> Ordering {
    static COLLATOR: OnceLock<CollatorBorrowed<'static>> = OnceLock::new();
    COLLATOR
        .get_or_init(|| {
            Collator::try_new(Default::default(), CollatorOptions::default())
                .expect("compiled root collation")
        })
        .compare(left, right)
}
pub fn compare_numeric_base(left: &str, right: &str) -> Ordering {
    static COLLATOR: OnceLock<CollatorBorrowed<'static>> = OnceLock::new();
    COLLATOR
        .get_or_init(|| {
            let mut prefs = icu_collator::CollatorPreferences::default();
            prefs.numeric_ordering =
                Some(icu_collator::preferences::CollationNumericOrdering::True);
            let mut options = CollatorOptions::default();
            options.strength = Some(icu_collator::options::Strength::Primary);
            Collator::try_new(prefs, options).expect("compiled numeric collation")
        })
        .compare(left, right)
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/adapters/fn2-locale.rs"
    ));
}
