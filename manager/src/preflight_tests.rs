use super::*;

#[test]
fn only_the_first_staged_node_probe_uses_the_cold_start_allowance() {
    let core = Path::new("/fixture/core");
    let normal = Duration::from_secs(30);
    let cold = Duration::from_secs(if cfg!(target_os = "macos") { 3600 } else { 30 });
    for (setting, expected) in [
        (STAGED_NODE_VERSION_TIMEOUT, cold),
        (COMMAND_TIMEOUT, normal),
    ] {
        let mut probes = Vec::new();
        check_node_runtime(core, setting, |cmd, timeout| {
            assert_eq!(Path::new(cmd.get_program()), core.join("node"));
            let first = cmd.get_args().next().unwrap().to_str().unwrap();
            probes.push((first.to_owned(), timeout));
            Ok("26".into())
        })
        .unwrap();
        assert_eq!(
            probes,
            [
                ("-p".into(), expected),
                ("--input-type=module".into(), normal)
            ]
        );
    }
}

#[test]
fn a_child_timeout_identifies_the_failed_probe() {
    for (flag, label) in [
        ("-p", "Bundled Node version probe"),
        ("--input-type=module", "Bundled service imports"),
    ] {
        let error = check_node_runtime(
            Path::new("/fixture/core"),
            STAGED_NODE_VERSION_TIMEOUT,
            |cmd, _| {
                if cmd.get_args().next().unwrap() == flag {
                    return run_bounded(Command::new("sleep").arg("30"), Duration::ZERO);
                }
                Ok("26".into())
            },
        )
        .unwrap_err();
        assert_eq!(
            error.to_string(),
            format!("{label} failed: Command timed out")
        );
    }
}
