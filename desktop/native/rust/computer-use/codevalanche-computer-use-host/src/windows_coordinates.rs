//! Arithmetic shared by the Win32 pointer injector and portable boundary tests.
use codevalanche_computer_use_protocol::{ComputerUseError, ComputerUseErrorCode};

pub(crate) fn absolute_mouse_coordinates(
    screen_x: i32,
    screen_y: i32,
    left: i32,
    top: i32,
    width: i32,
    height: i32,
) -> Result<(i32, i32), ComputerUseError> {
    if width <= 1 || height <= 1 {
        return Err(ComputerUseError::new(
            ComputerUseErrorCode::InputFailed,
            "Windows virtual desktop dimensions are unavailable.",
            true,
        ));
    }
    let invalid = || {
        ComputerUseError::new(
            ComputerUseErrorCode::RequestInvalid,
            "Pointer coordinate exceeds the virtual desktop range.",
            false,
        )
    };
    let dx =
        i32::try_from(((i64::from(screen_x) - i64::from(left)) * 65_535) / i64::from(width - 1))
            .map_err(|_| invalid())?;
    let dy =
        i32::try_from(((i64::from(screen_y) - i64::from(top)) * 65_535) / i64::from(height - 1))
            .map_err(|_| invalid())?;
    Ok((dx, dy))
}

#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
)]
mod tests {
    use super::*;

    #[test]
    fn absolute_mouse_rejects_unrepresentable_normalized_coordinates() {
        assert!(absolute_mouse_coordinates(i32::MAX, 0, -1920, 0, 3840, 1080).is_err());
        assert!(absolute_mouse_coordinates(0, i32::MIN, 0, 1080, 1920, 1080).is_err());
    }

    #[test]
    fn absolute_mouse_maps_negative_origin_desktop_edges() {
        assert_eq!(
            absolute_mouse_coordinates(-1920, -1080, -1920, -1080, 3840, 2160)
                .expect("valid origin"),
            (0, 0)
        );
        assert_eq!(
            absolute_mouse_coordinates(1919, 1079, -1920, -1080, 3840, 2160)
                .expect("valid far edge"),
            (65535, 65535)
        );
        assert!(absolute_mouse_coordinates(0, 0, 0, 0, 1, 1080).is_err());
    }
}
