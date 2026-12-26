// This fixture only supplies the Responses stream. The real CLI still owns the
// JSON-RPC lifecycle, persistence, sandbox selection and thread recovery.
use super::*;
use std::{
    io::{BufRead, Read, Write},
    net::TcpListener,
    sync::atomic::AtomicBool,
};
use std::{
    sync::{atomic::Ordering, Arc},
    time::Duration,
};

fn mock_provider(listener: TcpListener, done: Arc<AtomicBool>, received: Arc<AtomicBool>) {
    listener.set_nonblocking(true).unwrap();
    while !done.load(Ordering::Relaxed) {
        let Ok((mut stream, _)) = listener.accept() else {
            std::thread::sleep(Duration::from_millis(15));
            continue;
        };
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut reader = std::io::BufReader::new(&stream);
        let mut size = 0;
        let mut request = String::new();
        reader.read_line(&mut request).unwrap();
        for line in (&mut reader).lines().map_while(Result::ok) {
            if line.is_empty() {
                break;
            }
            if let Some(s) = line.to_lowercase().strip_prefix("content-length:") {
                size = s.trim().parse().unwrap()
            }
        }
        let mut data = vec![0; size];
        reader.read_exact(&mut data).unwrap();
        if !request.starts_with("POST /v1/responses ") {
            let _ = stream.write_all(
                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
            continue;
        }
        let body = String::from_utf8_lossy(&data);
        let req = serde_json::from_slice::<Value>(&data).unwrap_or_default();
        eprintln!(
            "received model={} effort={}",
            req["model"], req["reasoning"]["effort"]
        );
        if req["model"] == "gpt-6-sol"
            && req["reasoning"]["effort"] == "medium"
            && body.contains("after-switch")
            && body.contains("first-mark")
            && body.contains("second-mark")
            && body.contains("Local reply")
        {
            received.store(true, Ordering::Relaxed);
        }
        let events = [
            json!({"type":"response.created","response":{"id":"resp_local","status":"in_progress"}}),
            json!({"type":"response.output_item.added","output_index":0,"item":{"id":"msg_1","type":"message","role":"assistant","content":[]}}),
            json!({"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"Local reply"}),
            json!({"type":"response.output_item.done","output_index":0,"item":{"id":"msg_1","type":"message","role":"assistant","content":[{"type":"output_text","text":"Local reply"}]}}),
            json!({"type":"response.completed","response":{"id":"resp_local","status":"completed","output":[],"usage":{"input_tokens":10,"output_tokens":3,"total_tokens":13}}}),
        ];
        let data = events
            .iter()
            .map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap()))
            .collect::<String>();
        let _=write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}",data.len());
    }
}

#[tokio::test]
#[ignore = "requires the official CLI; uses a loopback-only fake provider"]
async fn streamed_turn_and_history() {
    let root = std::env::temp_dir().join(format!(
        "studio-stream-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let home = root.join("accounts/2");
    let folder = root.join("shared");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir(&folder).unwrap();
    let cwd = dunce::canonicalize(folder)
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let config = format!(
        r#"
model_provider = "fixture"
model = "gpt-5.5"
[model_providers.fixture]
name = "Local test"
base_url = "http://127.0.0.1:{port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
[notice.model_migrations]
"gpt-5.5"="gpt-6-sol"
[projects.'{cwd}']
trust_level = "trusted"
"#
    );
    std::fs::write(home.join("config.toml"), config).unwrap();
    let done = Arc::new(AtomicBool::new(false));
    let done2 = done.clone();
    let received = Arc::new(AtomicBool::new(false));
    let check = received.clone();
    let mock = std::thread::spawn(move || mock_provider(listener, done2, check));
    let (tx, mut events) = tokio::sync::mpsc::unbounded_channel();
    let (server, _) = Server::spawn(&root, 2, 10, move |v| {
        if v["method"] == "turn/completed" {
            let _ = tx.send(v);
        }
    })
    .await
    .unwrap();

    let start = server
        .call("thread/start", json!({"cwd":cwd}))
        .await
        .unwrap();
    assert_eq!(start["modelProvider"], "fixture");
    let id = start["thread"]["id"].as_str().unwrap();
    for text in ["first-mark", "second-mark"] {
        server
            .call(
                "turn/start",
                json!({"threadId":id,"input":[{"type":"text","text":text}]}),
            )
            .await
            .unwrap();
        let event = tokio::time::timeout(Duration::from_secs(10), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event["params"]["turn"]["status"], "completed", "{event}");
    }
    let (sidebar, _) = Server::spawn(&root, 2, 11, |_| {}).await.unwrap();
    let transcript = export(&sidebar, id, &cwd).await.unwrap();
    assert!(
        transcript.contains("second-mark") && transcript.contains("Local reply"),
        "{transcript}"
    );
    let target = root.join("accounts/3");
    std::fs::create_dir_all(&target).unwrap();
    std::fs::copy(home.join("config.toml"), target.join("config.toml")).unwrap();
    let (b, _) = Server::spawn(&root, 3, 12, |_| {}).await.unwrap();
    let new_id = import(&b, &cwd, &transcript, false).await.unwrap();
    b.stop().await;
    crate::terminal::tests::resume_and_change(&root, &cwd, &new_id, received.clone()).await;
    let (again, _) = Server::spawn(&root, 3, 14, |_| {}).await.unwrap();
    let carried = export(&again, &new_id, &cwd).await.unwrap();
    assert!(
        carried.contains("first-mark") && carried.contains("after-switch"),
        "{carried}"
    );
    again.stop().await;
    server.stop().await;
    sidebar
        .call("thread/archive", json!({"threadId":id}))
        .await
        .unwrap();
    sidebar
        .call("thread/unarchive", json!({"threadId":id}))
        .await
        .unwrap();
    sidebar.stop().await;
    done.store(true, Ordering::Relaxed);
    mock.join().unwrap();
    assert_eq!(root.parent(), Some(std::env::temp_dir().as_path()));
    assert!(root
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("studio-stream-"));
    for _ in 0..20 {
        if std::fs::remove_dir_all(&root).is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}
