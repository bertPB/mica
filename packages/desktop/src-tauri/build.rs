const PROTOCOL: &str = "../../protocol/src/index.ts";

fn main() {
	// tauri.conf.json takes the version from there, which Cargo does not see.
	println!("cargo:rerun-if-changed=../../../package.json");
	println!("cargo:rerun-if-changed={PROTOCOL}");
	let source = std::fs::read_to_string(PROTOCOL).expect("the protocol package is missing");
	let number = source
		.split_once("export const PROTOCOL_VERSION = ")
		.and_then(|(_, rest)| rest.split_once(';'))
		.map(|(number, _)| number)
		.filter(|number| number.parse::<u64>().is_ok())
		.expect("the protocol package names no PROTOCOL_VERSION");
	println!("cargo:rustc-env=MICA_PROTOCOL={number}");
	tauri_build::build()
}
