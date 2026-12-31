//! The bundled page's commands for work on this PC. `mica-pc` does the work.

use mica_pc::{Approval, GrantRequest, RunRequest, Settings};
use serde_json::{json, Value};

fn guard(window: &tauri::WebviewWindow) -> Result<(), String> {
	super::require_bundled(window)?;
	if cfg!(windows) {
		Ok(())
	} else {
		Err("Work on this PC requires Windows".into())
	}
}

#[cfg(windows)]
fn owner(window: &tauri::WebviewWindow) -> Result<isize, String> {
	Ok(window.hwnd().map_err(|_| "Cannot identify the main window")?.0 as isize)
}

#[cfg(not(windows))]
fn owner(_: &tauri::WebviewWindow) -> Result<isize, String> {
	Ok(0)
}

#[tauri::command]
pub(crate) fn pc_state(window: tauri::WebviewWindow) -> Result<Value, String> {
	guard(&window)?;
	mica_pc::state()
}

#[tauri::command]
pub(crate) fn pc_set_settings(
	window: tauri::WebviewWindow,
	settings: Settings,
) -> Result<Value, String> {
	guard(&window)?;
	mica_pc::set_settings(settings)
}

#[tauri::command]
pub(crate) async fn pc_request_grant(
	window: tauri::WebviewWindow,
	request: GrantRequest,
) -> Result<bool, String> {
	guard(&window)?;
	let owner = owner(&window)?;
	let Some(pending) = mica_pc::request_grant(request)? else { return Ok(false) };
	tauri::async_runtime::spawn_blocking(move || pending.resolve(Approval::Ask { owner }))
		.await
		.map_err(|_| "The approval dialog failed".to_owned())
}

#[tauri::command]
pub(crate) fn pc_end_grant(
	window: tauri::WebviewWindow,
	session_id: String,
	grant_id: String,
) -> Result<(), String> {
	guard(&window)?;
	mica_pc::end_grant(&session_id, &grant_id)
}

#[tauri::command]
pub(crate) async fn pc_run(
	window: tauri::WebviewWindow,
	request: RunRequest,
	on_output: tauri::ipc::Channel<String>,
) -> Result<Value, String> {
	guard(&window)?;
	let run = match mica_pc::begin_run(request)? {
		Ok(run) => run,
		Err(result) => return Ok(result),
	};
	let worker = tauri::async_runtime::spawn_blocking(move || {
		run.execute(|chunk| {
			let _ = on_output.send(chunk);
		})
	});
	Ok(worker.await.unwrap_or_else(|_| json!({ "status": "failed" })))
}

#[tauri::command]
pub(crate) fn pc_cancel(window: tauri::WebviewWindow, request_id: String) -> Result<(), String> {
	guard(&window)?;
	mica_pc::cancel(&request_id)
}

#[tauri::command]
pub(crate) async fn pc_pick_folder(window: tauri::WebviewWindow) -> Result<Option<String>, String> {
	guard(&window)?;
	let owner = owner(&window)?;
	tauri::async_runtime::spawn_blocking(move || mica_pc::pick_folder(owner))
		.await
		.map_err(|_| "The folder picker failed".to_owned())
}
