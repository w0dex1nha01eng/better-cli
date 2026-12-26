use super::*;
use std::time::{Duration, Instant};

fn options(project: String) -> Launch {
    Launch {
        account: 1,
        update: false,
        project,
        model: Some("gpt-5.5".into()),
        effort: Some("high".into()),
        sandbox: "workspace-write".into(),
        resume: None,
    }
}

#[test]
fn validates_launch_params() {
    assert_eq!(size(0, 0).rows, 2);
    assert_eq!(size(u16::MAX, 42).cols, 1000);
    let cwd = std::env::temp_dir();
    let mut spec = options(cwd.to_string_lossy().into_owned());
    spec.sandbox = "danger-full-access".into();
    assert!(command(&cwd, &spec).is_err());
    spec.sandbox = "read-only".into();
    spec.resume = Some("--last".into());
    assert!(command(&cwd, &spec).is_err());
}

#[test]
#[ignore = "runs the official CLI in a temporary isolated pseudoterminal"]
fn live_terminal() {
    let root = std::env::temp_dir().join(format!(
        "studio-terminal-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let project = root.join("测试 project");
    std::fs::create_dir_all(&project).unwrap();
    let mut spec = options(project.to_string_lossy().into_owned());
    spec.account = 7;
    let cmd = command(&root, &spec).unwrap();
    let args = cmd.get_argv();
    assert_eq!(cmd.get_cwd().unwrap(), project.as_os_str());
    assert_eq!(cmd.get_env("CODEX_HOME").unwrap(), root.join("accounts/7"));
    assert!(args.iter().any(|a| a == "--no-daemon"));
    assert!(args.iter().any(|a| a == "gpt-5.5"));
    assert!(args.iter().any(|a| a == "model_reasoning_effort=\"high\""));
    let sessions = Terminals::default();
    let (tx, rx) = mpsc::channel();
    sessions
        .start("a".into(), &spec, &root, size(96, 28), None, move |data| {
            tx.send(data).is_ok()
        })
        .unwrap();
    let mut log = Vec::new();
    let started = Instant::now();
    let mut resized = false;
    let mut cursor = false;
    let mut last_output = Instant::now();
    // Respond only to device status requests. Do not send a prompt or authenticate.
    while started.elapsed() < Duration::from_secs(12) {
        if let Ok(frame) = rx.recv_timeout(Duration::from_millis(100)) {
            if frame[0] == 1 {
                break;
            }
            last_output = Instant::now();
            let old = log.len();
            log.extend(&frame[1..]);
            for window in log[old.saturating_sub(3)..].windows(4) {
                if window == b"\x1b[6n" {
                    cursor = true;
                    let _ = sessions.send("a", b"\x1b[1;1R".to_vec());
                }
            }
            if log.len() > 200 && !resized {
                sessions.resize("a", size(117, 35)).unwrap();
                resized = true;
            }
        }
        if log.len() > 300 && last_output.elapsed() > Duration::from_millis(500) {
            break;
        }
    }
    let alive = sessions.in_use(7).unwrap();
    sessions.kill("a").unwrap();
    let mut exited = false;
    while let Ok(frame) = rx.recv_timeout(Duration::from_secs(6)) {
        if frame[0] == 1 {
            exited = true;
            break;
        }
    }
    let text = String::from_utf8_lossy(&log);
    println!(
        "received {} bytes, cursor query: {}, resized: {}, alive: {}, exit event: {}",
        log.len(),
        cursor,
        resized,
        alive,
        exited
    );
    assert!(
        resized && alive && exited && text.to_lowercase().contains("codex"),
        "{text:?}"
    );
    assert!(!sessions.in_use(7).unwrap());
    let real = dunce::canonicalize(&root).unwrap();
    assert_eq!(
        real.parent(),
        Some(dunce::canonicalize(std::env::temp_dir()).unwrap().as_path())
    );
    assert!(real
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("studio-terminal-"));
    for i in 0..40 {
        if std::fs::remove_dir_all(&real).is_ok() {
            return;
        }
        thread::sleep(Duration::from_millis(100));
        assert!(i < 39, "temporary files are locked")
    }
}

pub(crate) async fn resume_and_change(
    root: &Path,
    cwd: &str,
    id: &str,
    received: Arc<std::sync::atomic::AtomicBool>,
) {
    let sessions = Terminals::default();
    let mut spec = options(cwd.to_owned());
    spec.account = 3;
    spec.resume = Some(id.to_owned());
    let (state, mut events) = tokio::sync::mpsc::unbounded_channel();
    let connection = link::open(root, 3, cwd, move |v| {
        let _ = state.send(v);
    })
    .await
    .unwrap();
    let (send, mut out) = tokio::sync::mpsc::unbounded_channel();
    sessions
        .start(
            "b".into(),
            &spec,
            root,
            size(104, 31),
            Some(connection),
            move |v| send.send(v).is_ok(),
        )
        .unwrap();
    let mut log = Vec::new();
    let mut requested = false;
    let mut submitted = false;
    let mut dismissed = false;
    let timeout = tokio::time::sleep(Duration::from_secs(12));
    tokio::pin!(timeout);
    loop {
        tokio::select! {
           Some(frame)=out.recv()=>{
              if frame[0]==1 { break }
              let old=log.len();
              log.extend_from_slice(&frame[1..]);
             if !dismissed && String::from_utf8_lossy(&log).contains("existing"){dismissed=true;tokio::time::sleep(Duration::from_millis(200)).await;let _=sessions.send("b",b"\x1b[B\r".to_vec());}
              for window in log[old.saturating_sub(3)..].windows(4){
                if window==b"\x1b[6n" {let _=sessions.send("b",b"\x1b[1;1R".to_vec());}
              }
           },
           Some(v)=events.recv()=>{
             if !requested && v["thread"]==id{
                requested=true;
                tokio::time::sleep(Duration::from_millis(500)).await;
                sessions.send("b",b"\x1b[200~/model gpt-6-sol --reasoning=medium\x1b[201~\r".to_vec()).unwrap();
             }else if !submitted && v["thread"]==id && v["settings"]["model"]=="gpt-6-sol" && v["settings"]["effort"]=="medium"{
                submitted=true;
                tokio::time::sleep(Duration::from_millis(300)).await;
                sessions.send("b",b"after-switch".to_vec()).unwrap();
                tokio::time::sleep(Duration::from_millis(400)).await;
                sessions.send("b",b"\r".to_vec()).unwrap();
             }
           },
           _=tokio::time::sleep(Duration::from_millis(100))=>{
               if received.load(std::sync::atomic::Ordering::Relaxed){break}
           },
           _=&mut timeout=>break
        }
    }
    let _ = sessions.kill("b");
    assert!(
        received.load(std::sync::atomic::Ordering::Relaxed),
        "submitted={submitted} terminal={:?}",
        String::from_utf8_lossy(&log[log.len().saturating_sub(1600)..])
    );
}
