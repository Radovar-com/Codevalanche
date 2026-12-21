//! Windows writes some account SIDs of this machine's own domain as SDDL
//! aliases: the built-in Administrator (RID 500) comes back as `LA`. A process
//! running as that account (a CI runner, a fresh VM) used to read its own
//! owner-only grant as somebody else's and fail every verification.

use super::*;

#[test]
fn the_built_in_administrator_alias_reads_as_its_sid() {
    let administrator = win32::literal_sid("LA").expect("the built-in Administrator has a SID on every Windows host");
    assert!(administrator.starts_with("S-1-5-21-") && administrator.ends_with("-500"), "{administrator}");
    let read = Descriptor::from_system("D:PAI(A;OICI;FA;;;LA)".to_owned());
    assert_eq!(read.dacl(), format!("D:PAI(A;OICI;FA;;;{administrator})"));
    assert!(is_owner_only(&read, &administrator));
    assert!(!read.names_other_than(&administrator));
}

#[test]
fn universal_aliases_and_literal_sids_are_left_as_written() {
    let written = "D:P(A;OICI;FA;;;S-1-5-21-1-2-3-1001)(A;OICI;0x1200a9;;;AU)(A;OICI;0x1200a9;;;BU)(A;;FA;;;WD)";
    assert_eq!(Descriptor::from_system(written.to_owned()).dacl(), written);
}
