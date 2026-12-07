use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;
use wait_timeout::ChildExt;

/// Run a command, returning stdout when it exits successfully within the timeout.
/// stdout is drained on a thread so a chatty child cannot block on a full pipe.
pub fn run(program: &Path, args: &[&str], timeout: Duration, max_bytes: usize) -> Option<Vec<u8>> {
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut limited = (&mut stdout).take(max_bytes as u64 + 1);
        let _ = limited.read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    match child.wait_timeout(timeout) {
        Ok(Some(status)) if status.success() => rx.recv_timeout(Duration::from_secs(2)).ok(),
        _ => {
            let _ = child.kill();
            None
        }
    }
}

pub fn run_str(program: &Path, args: &[&str], timeout: Duration, max_bytes: usize) -> Option<String> {
    run(program, args, timeout, max_bytes).map(|b| String::from_utf8_lossy(&b).into_owned())
}
