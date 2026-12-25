use super::cli_under_shim;

fn row(pid: u32, parent: u32, name: &str) -> (u32, u32, String) {
    (pid, parent, name.to_owned())
}

/// RV1 N1: a child of the shim that is not in the helper's Job (a reused
/// pid, another program's process) is never ended.
#[test]
fn n10_nativ_only_the_cli_in_our_job_is_ended_under_a_shim() {
    let all = [row(10, 1, "cmd.exe"), row(11, 10, "node.exe"), row(12, 10, "node.exe"), row(13, 11, "server.exe")];
    assert_eq!(cli_under_shim(&all, 10, &[1, 10, 11, 13]), vec![11], "doar procesele din Job-ul nostru se opresc (regula: nu oprim procesele altcuiva)");
    assert!(cli_under_shim(&all, 10, &[]).is_empty(), "fara Job citit, nu se opreste nimic de sub shim");
}

#[test]
fn n10_nativ_a_root_that_is_not_a_shim_ends_nothing_else() {
    let all = [row(10, 1, "node.exe"), row(11, 10, "server.exe")];
    assert!(cli_under_shim(&all, 10, &[10, 11]).is_empty(), "fara shim, se opreste doar CLI-ul (regula nativa)");
    let shim = [row(10, 1, "CMD.EXE"), row(11, 10, "node.exe")];
    assert_eq!(cli_under_shim(&shim, 10, &[10, 11]), vec![11]);
}
