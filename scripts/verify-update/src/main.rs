use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use std::{env, error::Error, fs, path::Path};

fn main() -> Result<(), Box<dyn Error>> {
    let mut args = env::args_os().skip(1);
    let package = args
        .next()
        .ok_or("Usage: browser-recall-verify-update <package>")?;
    if args.next().is_some() {
        return Err("Usage: browser-recall-verify-update <package>".into());
    }
    let package = Path::new(&package);
    let config: serde_json::Value = serde_json::from_str(include_str!(
        "../../../apps/desktop/src-tauri/tauri.conf.json"
    ))?;
    let public_key = config["plugins"]["updater"]["pubkey"]
        .as_str()
        .ok_or("Desktop updater public key is missing")?;
    let mut signature_path = package.as_os_str().to_os_string();
    signature_path.push(".sig");
    let signature = fs::read_to_string(signature_path)?;
    let public_key = PublicKey::decode(std::str::from_utf8(&STANDARD.decode(public_key.trim())?)?)?;
    let signature = Signature::decode(std::str::from_utf8(&STANDARD.decode(signature.trim())?)?)?;
    public_key.verify(&fs::read(package)?, &signature, true)?;
    println!("Verified updater signature for {}", package.display());
    Ok(())
}
