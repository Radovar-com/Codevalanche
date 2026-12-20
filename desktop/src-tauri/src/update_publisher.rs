//! The update publisher identity embedded into the shell at compile time.
//!
//! Runtime environment and staged metadata are untrusted inputs. This module is
//! the one constructor for the canonical lowercase SHA-256 pin pair that both
//! the sidecar feed reader and the native handoff receive from the built shell.

pub const SUBJECT_ENV: &str = "CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256";
pub const THUMBPRINT_ENV: &str = "CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256";
pub const PUBLISHER_PINS_INVALID: &str = "update_trusted_signer_pins_invalid";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublisherPins {
    pub subject_sha256: String,
    pub thumbprint_sha256: String,
}

impl PublisherPins {
    pub fn new(subject_sha256: String, thumbprint_sha256: String) -> Result<Self, &'static str> {
        if !is_canonical_pin(&subject_sha256) || !is_canonical_pin(&thumbprint_sha256) {
            return Err(PUBLISHER_PINS_INVALID);
        }
        Ok(Self {
            subject_sha256,
            thumbprint_sha256,
        })
    }
}

pub fn embedded_publisher_pins() -> Result<Option<PublisherPins>, &'static str> {
    match (
        option_env!("CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256"),
        option_env!("CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256"),
    ) {
        (None, None) => Ok(None),
        (Some(subject), Some(thumbprint)) => {
            PublisherPins::new(subject.to_owned(), thumbprint.to_owned()).map(Some)
        }
        _ => Err(PUBLISHER_PINS_INVALID),
    }
}

fn is_canonical_pin(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publisher_pins_are_exact_lowercase_values_not_normalized_input() {
        assert!(PublisherPins::new("a".repeat(64), "b".repeat(64)).is_ok());
        for (subject, thumbprint) in [
            ("A".repeat(64), "b".repeat(64)),
            (format!(" {}", "a".repeat(64)), "b".repeat(64)),
            ("a".repeat(64), String::new()),
        ] {
            assert_eq!(
                PublisherPins::new(subject, thumbprint),
                Err(PUBLISHER_PINS_INVALID)
            );
        }
    }
}
