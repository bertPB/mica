use std::env::var;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

const INPUTS: [&str; 7] = [
	"build.rs",
	"mica-runner.exe.manifest",
	"Cargo.toml",
	"Cargo.lock",
	"src",
	"../pc",
	"../../../package.json",
];

fn main() {
	for path in INPUTS {
		println!("cargo:rerun-if-changed={path}");
	}
	let version = version();
	println!("cargo:rustc-env=MICA_VERSION={version}");
	println!("cargo:rustc-env=MICA_RUNNER_BUILD={}", build());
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
	winresource::WindowsResource::new()
		.set("ProductName", "mica")
		.set("FileDescription", "mica runner")
		.set("InternalName", "mica-runner")
		.set("OriginalFilename", "mica-runner.exe")
		.set("ProductVersion", &version)
		.set("FileVersion", &version)
		.compile()
		.expect("the name and version could not be embedded");
}

/// The repository's, as the desktop app has it. Always 0.0.0 outside a release.
fn version() -> String {
	let text = std::fs::read_to_string("../../../package.json").expect("no package.json");
	let after = text.split_once("\"version\": \"").expect("package.json has no version").1;
	after.split('"').next().unwrap_or_default().to_owned()
}

/// Which of two runners is newer, in seconds. Own builds all have the same version. Commits that
/// leave the runner alone do not count, or every update of the app would replace it.
fn build() -> u64 {
	let git = |args: &[&str]| {
		let output = Command::new("git").args(args).args(["--", ".", "../pc"]).output().ok()?;
		output.status.success().then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
	};
	let committed = git(&["status", "--porcelain"])
		.filter(String::is_empty)
		.and_then(|_| git(&["log", "-1", "--format=%ct"])?.parse().ok());
	committed.unwrap_or_else(|| {
		SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_secs())
	})
}
