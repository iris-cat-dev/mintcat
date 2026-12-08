use std::{
    io,
    process::ExitStatus,
    sync::{atomic::{AtomicU8, Ordering}, Arc},
};

use tokio::{process::Child, sync::{watch, Mutex, Notify}, task::JoinHandle};

use crate::{workspace::WorkerWorkspace, STATE_ACTIVE, STATE_CRASHED};

pub(super) struct WorkerProcess {
    stop: Arc<Notify>,
    status: watch::Receiver<Option<ExitStatus>>,
    reap: Option<JoinHandle<io::Result<()>>>,
    pub(super) workspace: Arc<Mutex<Option<WorkerWorkspace>>>,
}

impl WorkerProcess {
    pub(super) fn new(mut child: Child, workspace: WorkerWorkspace, lifecycle: Arc<AtomicU8>) -> Self {
        let stop = Arc::new(Notify::new());
        let stop_requested = stop.clone();
        let (exit, status) = watch::channel(None);
        let workspace = Arc::new(Mutex::new(Some(workspace)));
        let owned_workspace = workspace.clone();
        let reap = tokio::spawn(async move {
            let waited = tokio::select! {
                biased;
                status = child.wait() => status,
                // Also signalled by Drop, including when a spawn handshake is cancelled.
                _ = stop_requested.notified() => {
                    let _ = child.start_kill();
                    child.wait().await
                }
            };
            let _ = lifecycle.compare_exchange(STATE_ACTIVE, STATE_CRASHED, Ordering::AcqRel, Ordering::Acquire);
            if let Ok(status) = waited.as_ref() {
                exit.send_replace(Some(*status));
            }
            // The response consumer can still be authenticating and adopting output after the
            // process has exited. Its workspace guard serializes that handoff with deletion.
            let workspace = owned_workspace.lock().await.take().expect("worker owns one workspace");
            let result = match waited {
                Ok(_) => workspace.close(),
                Err(error) => {
                    workspace.leave_for_sweep();
                    Err(error)
                }
            };
            if let Err(error) = &result {
                eprintln!("mintcat worker workspace reap: {error}");
            }
            result
        });
        Self { stop, status, reap: Some(reap), workspace }
    }

    pub(super) fn status(&self) -> Option<ExitStatus> {
        *self.status.borrow()
    }

    pub(super) fn stop_signal(&self) -> Arc<Notify> {
        self.stop.clone()
    }

    pub(super) fn request_stop(&self) {
        self.stop.notify_one();
    }

    pub(super) async fn wait(&mut self) -> io::Result<()> {
        let Some(reap) = &mut self.reap else { return Ok(()) };
        let result = reap.await;
        self.reap = None;
        result.map_err(io::Error::other)?
    }

    pub(super) async fn stop(&mut self) -> io::Result<()> {
        self.request_stop();
        self.wait().await
    }
}

impl Drop for WorkerProcess {
    fn drop(&mut self) {
        self.request_stop();
    }
}

#[cfg(windows)]
pub(super) struct WorkerJob(std::os::windows::io::OwnedHandle);

#[cfg(windows)]
impl WorkerJob {
    pub(super) fn new() -> io::Result<Self> {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = unsafe { OwnedHandle::from_raw_handle(job) };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = unsafe {
            SetInformationJobObject(
                job.as_raw_handle(), JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of_val(&limits) as u32,
            )
        };
        if configured == 0 { return Err(io::Error::last_os_error()); }
        Ok(Self(job))
    }

    pub(super) fn attach(&self, child: &Child) -> io::Result<()> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;

        let process = child.raw_handle().ok_or_else(|| io::Error::other("worker process handle missing"))?;
        if unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), process) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}
