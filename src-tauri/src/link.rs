// Each TUI is the sole client of a short-lived authenticated loopback listener.
// Forward its JSON-RPC to an official stdio server. Only track thread and settings
// metadata. Input, approvals, and conversation messages stay in the native client.
use crate::{
    bridge::{cli_path, server_command},
    store::err,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{collections::HashMap, path::Path, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    sync::{mpsc, oneshot},
    time::timeout,
};
use tokio_tungstenite::{
    accept_hdr_async,
    tungstenite::{
        handshake::server::{ErrorResponse, Request, Response},
        Message,
    },
};
use uuid::Uuid;

pub struct Link {
    pub url: String,
    pub secret: String,
    pub tx: mpsc::Sender<Action>,
}
pub struct Action {
    pub thread: String,
    pub settings: Value,
    pub result: oneshot::Sender<Result<(), String>>,
}
pub async fn open(
    root: &Path,
    account: i64,
    project: &str,
    notify: impl Fn(Value) + Send + 'static,
) -> Result<Link, String> {
    let listener = TcpListener::bind("127.0.0.1:0").await.map_err(err)?;
    let url = format!("ws://{}", listener.local_addr().map_err(err)?);
    let secret = Uuid::new_v4().simple().to_string();
    let expected = format!("Bearer {secret}");
    let (tx, mut controls) = mpsc::channel::<Action>(12);
    let mut command = server_command(&cli_path()?, root, account)?;
    command.current_dir(project);
    let mut process = command.spawn().map_err(err)?;
    let mut stdin = process.stdin.take().unwrap();
    let mut stdout = BufReader::new(process.stdout.take().unwrap()).lines();
    tokio::spawn(async move {
        let connect = async {
            loop {
                let (stream, _) = listener.accept().await.ok()?;
                let check = |request: &Request, response: Response| {
                    let key = request
                        .headers()
                        .get("authorization")
                        .and_then(|v| v.to_str().ok());
                    if key == Some(expected.as_str()) && !request.headers().contains_key("origin") {
                        Ok(response)
                    } else {
                        let mut denied = ErrorResponse::new(None);
                        *denied.status_mut() =
                            tokio_tungstenite::tungstenite::http::StatusCode::FORBIDDEN;
                        Err(denied)
                    }
                };
                if let Ok(Ok(ws)) =
                    timeout(Duration::from_secs(3), accept_hdr_async(stream, check)).await
                {
                    return Some(ws);
                }
            }
        };
        let Ok(Some(ws)) = timeout(Duration::from_secs(35), connect).await else {
            return;
        };
        drop(listener);
        let (mut sink, mut socket) = ws.split();
        let mut pending = HashMap::<String, Action>::new();
        let mut starts = HashMap::<String, String>::new();
        let mut current = String::new();
        let mut busy = false;
        loop {
            tokio::select! {
                action=controls.recv()=>{
                    let Some(action)=action else{break};
                    if current.is_empty()||action.thread!=current{
                        let _=action.result.send(Err("会话已变化，请重试。".into()));continue
                    }
                    let id=format!("better-{}",Uuid::new_v4());
                    let mut params=action.settings.clone();
                    params["threadId"]=json!(current);
                    let request=json!({"method":"thread/settings/update","id":id,"params":params});
                    pending.insert(id,action);
                    if stdin.write_all(format!("{request}\n").as_bytes()).await.is_err(){break}
                }
                incoming=socket.next()=>{
                    let line=match incoming{
                        Some(Ok(Message::Text(s)))=>s,
                        Some(Ok(Message::Ping(payload)))=>{let _=sink.send(Message::Pong(payload)).await;continue}
                        Some(Ok(Message::Pong(_)))=>continue,_=>break
                    };
                    let Ok(v)=serde_json::from_str::<Value>(&line)else{continue};
                    let method=v["method"].as_str().unwrap_or("");
                    if matches!(method,"thread/start"|"thread/resume"|"thread/fork"){
                        starts.insert(v["id"].to_string(),method.into());
                    }
                    if method=="turn/start"{
                        starts.insert(v["id"].to_string(),method.into());
                        if let Some(thread)=v["params"]["threadId"].as_str(){current=thread.to_owned();}
                        busy=true;
                        notify(json!({"thread":current,"busy":true}));
                    }
                    if stdin.write_all(format!("{v}\n").as_bytes()).await.is_err(){break}
                }
                data=stdout.next_line()=>{
                    let Ok(Some(line))=data else{break};
                    if let Ok(v)=serde_json::from_str::<Value>(&line){
                        if let Some(action)=v["id"].as_str().and_then(|id|pending.remove(id)){
                            if let Some(e)=v.get("error"){
                                let _=action.result.send(Err(e["message"].as_str().unwrap_or("切换失败").into()));
                            }else{
                                notify(json!({"thread":current,"busy":busy,"settings":action.settings}));
                                let _=action.result.send(Ok(()));
                            }
                            continue
                        }
                        let p=&v["params"];
                        if let Some(kind)=v.get("method").is_none().then(||starts.remove(&v["id"].to_string())).flatten(){
                            if kind=="turn/start" && v.get("error").is_some(){
                               busy=false;
                               notify(json!({"thread":current,"busy":false}));
                            }
                            let res=&v["result"];
                            if let Some(thread)=res["thread"]["id"].as_str(){
                                current=thread.to_owned();
                                busy=res["thread"]["status"]["type"]=="active";
                                notify(json!({"thread":thread,"busy":busy,"settings":{"model":res["model"],"effort":res["reasoningEffort"]}}));
                            }
                        }
                        if !current.is_empty()&&p["threadId"]==current{
                            match v["method"].as_str().unwrap_or(""){
                                "turn/completed"|"turn/started"|"thread/status/changed"=>{
                                    busy=v["method"]=="turn/started"||p["status"]["type"]=="active";
                                    notify(json!({"thread":current,"busy":busy}));
                                }
                                "thread/settings/updated"=>notify(json!({"thread":current,"busy":busy,"settings":{"model":p["threadSettings"]["model"],"effort":p["threadSettings"]["effort"]}})),
                                _=>()
                            }
                        }
                    }
                    if sink.send(Message::Text(line.into())).await.is_err(){break}
                }
            }
        }
        drop(stdin);
        let _ = timeout(Duration::from_secs(4), process.wait()).await;
    });
    Ok(Link { url, secret, tx })
}
