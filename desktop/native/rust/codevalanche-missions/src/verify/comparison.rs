//! Compare the agent's result with a recomputation or a second model's result.

use crate::error::MissionsError;

/// K6.5, D2.6.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Compare {
    /// Equal text once both ends are trimmed.
    Exact,
    /// Both read as decimal numbers with a dot; |a - b| <= tolerance.
    Number,
}

#[derive(Debug, Clone, PartialEq)]
pub enum CompareRefusal {
    ResultsDiffer { reported: String, observed: String },
    NotANumber(String),
}

impl CompareRefusal {
    pub fn into_error(self) -> MissionsError {
        match self {
            CompareRefusal::ResultsDiffer { reported, observed } => MissionsError::invalid(
                "results_differ",
                format!("The values differ: the agent's report says {reported:?}, the check gave {observed:?}. Nothing was marked passed."),
            ),
            CompareRefusal::NotANumber(value) => {
                MissionsError::invalid("not_a_number", format!("{value:?} is not a number (digits, one dot, an optional minus sign)."))
            }
        }
    }
}

// Both inputs are already trimmed. Validate the decimal grammar in one pass
// before parsing, since f64 also accepts exponents, NaN and infinity.
fn number(text: &str) -> Option<f64> {
    let mut dot = false;
    let mut digit = false;
    for byte in text.strip_prefix('-').unwrap_or(text).bytes() {
        match byte {
            b'0'..=b'9' => digit = true,
            b'.' if !dot => dot = true,
            _ => return None,
        }
    }
    if !digit {
        return None;
    }
    text.parse().ok()
}

/// The comparison `recompute` (K6.5) and `cross` (D2.6) share.
pub fn compare_results(reported: &str, observed: &str, compare: Compare, tolerance: f64) -> Result<(), CompareRefusal> {
    let (a, b) = (reported.trim(), observed.trim());
    let differ = || CompareRefusal::ResultsDiffer { reported: a.to_owned(), observed: b.to_owned() };
    match compare {
        Compare::Exact if !a.is_empty() && a == b => Ok(()),
        Compare::Exact => Err(differ()),
        Compare::Number => {
            let x = number(a).ok_or_else(|| CompareRefusal::NotANumber(a.to_owned()))?;
            let y = number(b).ok_or_else(|| CompareRefusal::NotANumber(b.to_owned()))?;
            if (x - y).abs() <= tolerance.max(0.0) { Ok(()) } else { Err(differ()) }
        }
    }
}

#[cfg(test)]
mod compare_tests {
    use super::*;

    #[test]
    fn compare_exact_and_number() {
        assert!(compare_results(" 795\n", "795", Compare::Exact, 0.0).is_ok());
        assert!(matches!(compare_results("639", "795", Compare::Exact, 0.0), Err(CompareRefusal::ResultsDiffer { .. })));
        assert!(compare_results("795", "795.0", Compare::Number, 0.0).is_ok());
        assert!(compare_results("795", "796", Compare::Number, 0.0).is_err());
        assert!(compare_results("795", "796", Compare::Number, 1.0).is_ok());
        assert!(matches!(compare_results("multe", "795", Compare::Number, 0.0), Err(CompareRefusal::NotANumber(_))));
        assert!(matches!(compare_results("1e3", "1000", Compare::Number, 0.0), Err(CompareRefusal::NotANumber(_))));
    }

    #[test]
    fn decimal_edges_and_refusals_keep_the_trimmed_values() {
        for (left, right) in [(" -.5 ", "-0.50"), ("1.", "01"), ("-0", "0")] {
            assert_eq!(compare_results(left, right, Compare::Number, 0.0), Ok(()));
        }
        for raw in ["", "-", ".", "-.", "+1", "1.2.3", "1,2", "1e2", "NaN", "inf", "٤", "1 0"] {
            let bad = format!("  {raw}\n");
            let refusal = Err(CompareRefusal::NotANumber(raw.to_owned()));
            assert_eq!(compare_results(&bad, "also bad", Compare::Number, 0.0), refusal);
            assert_eq!(compare_results("0", &bad, Compare::Number, 0.0), refusal);
        }
        let error = compare_results(" 12 ", " 13\n", Compare::Exact, 100.0).unwrap_err().into_error();
        assert_eq!(error.code, "results_differ");
        assert_eq!(error.message, "The values differ: the agent's report says \"12\", the check gave \"13\". Nothing was marked passed.");
        let error = compare_results("1", " 1e1 ", Compare::Number, 0.0).unwrap_err().into_error();
        assert_eq!(error.code, "not_a_number");
        assert_eq!(error.message, "\"1e1\" is not a number (digits, one dot, an optional minus sign).");
    }
}
