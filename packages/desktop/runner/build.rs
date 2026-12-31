use std::env::var;

fn main() {
	println!("cargo:rerun-if-changed=build.rs");
	println!("cargo:rerun-if-changed=mica-runner.exe.manifest");
	if var("CARGO_CFG_WINDOWS").is_err() {
		return;
	}
	let features = var("CARGO_CFG_TARGET_FEATURE").unwrap_or_default();
	if var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") && !features.contains("crt-static") {
		// Cargo reads .cargo/config.toml from the current folder, not from the manifest's.
		panic!("Build from packages/desktop/runner, or the exe needs a runtime a fresh Windows lacks");
	}
	embed_manifest::embed_manifest_file("mica-runner.exe.manifest")
		.expect("the manifest could not be embedded");
}
