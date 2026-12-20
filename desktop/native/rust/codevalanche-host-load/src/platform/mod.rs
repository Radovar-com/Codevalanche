//! The probe that reads this computer.
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use self::windows::WindowsProbe as SystemProbe;

#[cfg(not(windows))]
mod portable;
#[cfg(not(windows))]
pub use self::portable::PortableProbe as SystemProbe;
