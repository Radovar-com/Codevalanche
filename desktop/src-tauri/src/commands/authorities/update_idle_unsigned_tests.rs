use super::*;

#[test]
fn r2_actual_unsigned_managed_open_crosses_dispatcher_without_install_extras() {
    let directory=tempdir().unwrap();staged_with_trusted_pins(directory.path(),"0.2.0",INSTALLER_NAME);
    let mut config=lifecycle_config(directory.path(),std::sync::Arc::new(|_|panic!("not signed")),std::sync::Arc::new(|_,_|Ok(())),std::sync::Arc::new(||panic!("not signed")),std::sync::Arc::new(||{}));
    config.trusted_signer_pins=None;let authority=UpdateHandoffAuthority::new(config);let mut disposition=InstallDisposition::RuntimeIntact;
    let answer=authority.install_unsigned_dev_with_spawn("0.2.0",false,&mut disposition,|launch,_|{assert!(launch.program.is_file());Ok(4242)});
    let projected=super::super::super::update::project_managed_open_result(answer);
    struct NativeResult(Value);impl crate::commands::update::UpdateAuthority for NativeResult {fn invoke(&self,_:&str,_:&Value)->Value{self.0.clone()}}
    let result=crate::commands::update::dispatch(&NativeResult(projected),"updates.openStagedInstaller",&json!({"version":"0.2.0"}));
    assert_eq!(result["ok"],true,"{result}");assert_eq!(result["processId"],4242);assert!(result["handoffIdentity"].is_null());assert_eq!(result["updaterVerification"]["mode"],"sha512_unsigned_dev");assert!(result.get("audited").is_none());
    assert!(crate::commands::update::validate_response_for("updates.openStagedInstaller",&result,true).is_err());
}
