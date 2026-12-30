use anyhow::Result;
use mintcat_game_core::{InstallEvent, InstallProgress, ModInstallError};
use serde_json::json;
use tauri::{AppHandle, Emitter};

pub struct TauriInstallProgress {
    app: AppHandle,
}

impl TauriInstallProgress {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }

    pub(super) fn finish(self, result: Result<u64>) -> tauri::Result<()> {
        match result {
            Ok(timestamp) => self.app.emit("install-success", timestamp),
            Err(error) => {
                let payload = match error.downcast_ref::<ModInstallError>() {
                    Some(failed) => {
                        // The outer context supplies the mod name. Keep the ZIP member and cause.
                        let mut reason = String::new();
                        for cause in error.chain().skip(1) {
                            use std::fmt::Write;
                            if !reason.is_empty() {
                                reason.push_str(": ");
                            }
                            write!(&mut reason, "{cause}").unwrap();
                        }
                        json!({
                            "key": "backend.install.mod_failed",
                            "name": failed.0,
                            "reason": reason,
                        })
                    }
                    None => serde_json::Value::String(format!("{error:#}")),
                };
                self.app.emit("install-error", payload)
            }
        }
    }
}

impl InstallProgress for TauriInstallProgress {
    fn emit(&self, event: InstallEvent<'_>) -> Result<()> {
        match event {
            InstallEvent::StatusLog(payload) => self.app.emit("status-bar-log", payload)?,
            InstallEvent::ModLog { key, name } => {
                #[derive(Clone, serde::Serialize)]
                struct ModLog<'a> {
                    key: &'static str,
                    name: &'a str,
                }
                self.app.emit("status-bar-log", ModLog { key, name })?;
            }
            InstallEvent::Percent(payload) => self.app.emit("status-bar-percent", payload)?,
        }
        Ok(())
    }
}
