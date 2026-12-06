use std::{fs, path::PathBuf, sync::Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Monitor, PhysicalPosition, PhysicalSize, Window, WindowEvent};

#[derive(Clone, Copy, Deserialize, Serialize)]
struct Placement {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    maximized: bool,
}

impl Placement {
    fn title_bar_is_reachable(self, monitor: &Monitor) -> bool {
        // Require a usable part of the title bar on a connected monitor, not just a window corner.
        let work = monitor.work_area();
        let x = i64::from(self.x);
        let y = i64::from(self.y);
        let left = i64::from(work.position.x);
        let top = i64::from(work.position.y);
        let right = left + i64::from(work.size.width);
        let bottom = top + i64::from(work.size.height);
        let horizontal = (x + i64::from(self.width)).min(right) - x.max(left);
        let vertical = (y + 32).min(bottom) - y.max(top);
        horizontal >= 64 && vertical >= 16
    }
}

pub(super) struct MainWindowPlacement {
    path: PathBuf,
    last: Mutex<Option<Placement>>,
}

impl MainWindowPlacement {
    pub(super) fn load(app: &AppHandle) -> Option<Self> {
        // Geometry belongs to this desktop and monitor layout, not to the daemon or mod library.
        let filename = if cfg!(debug_assertions) {
            "mintcat-window-placement-development.json"
        } else {
            "mintcat-window-placement.json"
        };
        let path = app.path().app_local_data_dir().ok()?.join(filename);
        let last = fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Placement>(&bytes).ok())
            .filter(|state| {
                (1..=i32::MAX as u32).contains(&state.width)
                    && (1..=i32::MAX as u32).contains(&state.height)
            });
        Some(Self {
            path,
            last: Mutex::new(last),
        })
    }

    pub(super) fn has_saved(&self) -> bool {
        self.last.lock().unwrap().is_some()
    }

    pub(super) fn restore(&self, window: &Window, show_after_restore: bool) -> tauri::Result<()> {
        let saved = *self.last.lock().unwrap();
        if let Some(state) = saved {
            let restore_bounds = || -> tauri::Result<()> {
                if window
                    .available_monitors()?
                    .iter()
                    .any(|monitor| state.title_bar_is_reachable(monitor))
                {
                    window.set_position(PhysicalPosition::new(state.x, state.y))?;
                    window.set_size(PhysicalSize::new(state.width, state.height))?;
                }
                Ok(())
            };
            if let Err(error) = restore_bounds() {
                eprintln!("Could not restore main window bounds: {error}");
            }
        }
        let _ = self.capture(window);
        if show_after_restore {
            window.show()?;
            if saved.is_some_and(|state| state.maximized) {
                window.maximize()?;
            }
        }
        Ok(())
    }

    pub(super) fn on_event(&self, window: &Window, event: &WindowEvent) {
        match event {
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                let _ = self.capture(window);
            }
            WindowEvent::CloseRequested { .. } => self.save(window),
            _ => {}
        }
    }

    fn capture(&self, window: &Window) -> tauri::Result<()> {
        if window.is_fullscreen()? {
            return Ok(());
        }
        let (minimized, maximized) = window_modes(window)?;
        if minimized {
            return Ok(());
        }
        if maximized {
            if let Some(last) = self.last.lock().unwrap().as_mut() {
                // Keep the normal geometry so unmaximizing after reopening returns to it.
                last.maximized = true;
            }
        } else {
            let position = window.outer_position()?;
            let size = window.inner_size()?;
            if size.width != 0 && size.height != 0 {
                *self.last.lock().unwrap() = Some(Placement {
                    x: position.x,
                    y: position.y,
                    width: size.width,
                    height: size.height,
                    maximized: false,
                });
            }
        }
        Ok(())
    }

    pub(super) fn save(&self, window: &Window) {
        let _ = self.capture(window);
        let last = *self.last.lock().unwrap();
        if let Some(state) = last {
            if let Err(error) = self.write(state) {
                eprintln!("Could not save main window placement: {error}");
            }
        }
    }

    fn write(&self, state: Placement) -> std::io::Result<()> {
        let parent = self.path.parent().expect("placement file has a parent");
        fs::create_dir_all(parent)?;
        let mut file = tempfile::NamedTempFile::new_in(parent)?;
        serde_json::to_writer(&mut file, &state)?;
        file.persist(&self.path).map_err(|error| error.error)?;
        Ok(())
    }
}

#[cfg(windows)]
fn window_modes(window: &Window) -> tauri::Result<(bool, bool)> {
    use windows::Win32::UI::WindowsAndMessaging::{IsIconic, IsZoomed};

    // Tao updates its cached maximized flag on WM_SIZE, after a move may already be reported.
    let hwnd = window.hwnd()?;
    Ok(unsafe { (IsIconic(hwnd).as_bool(), IsZoomed(hwnd).as_bool()) })
}

#[cfg(not(windows))]
fn window_modes(window: &Window) -> tauri::Result<(bool, bool)> {
    Ok((window.is_minimized()?, window.is_maximized()?))
}
