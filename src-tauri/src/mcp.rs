use crate::provider::{Request, ServiceProvider, Transcript};
use crate::providers::bigbear::BigBear;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    env, fs,
    io::{BufRead, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use uuid::Uuid;

type Result<T> = std::result::Result<T, String>;
type State = Arc<Mutex<Value>>;
fn io(e: std::io::Error) -> String {
    e.to_string()
}

fn tools() -> Value {
    json!([
        {"name":"any2text_models","description":"列出比格熊转写模型及语言","inputSchema":{"type":"object","properties":{},"additionalProperties":false}},
        {"name":"any2text_start","description":"按文件名逐个转写指定目录第一层音视频，首音轨，生成 文件名.扩展名.srt，不覆盖。目录可用授权根内绝对路径或相对路径，根本身用 .。返回 batchId 后轮询 any2text_status。",
         "inputSchema":{"type":"object","properties":{"inputDir":{"type":"string","minLength":1},"outputDir":{"type":"string","minLength":1},"modelId":{"type":"string"},"language":{"type":"string","default":"zh"}},"required":["inputDir","outputDir"],"additionalProperties":false}},
        {"name":"any2text_status","description":"查询本会话最近一批的进度、输出路径和逐文件错误，running 为 false 时结束。",
         "inputSchema":{"type":"object","properties":{"batchId":{"type":"string"}},"required":["batchId"],"additionalProperties":false}}
    ])
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Start {
    input_dir: String,
    output_dir: String,
    model_id: Option<String>,
    language: Option<String>,
}

fn directory(key: &str, name: &str, create: bool) -> Result<PathBuf> {
    let root = PathBuf::from(env::var_os(key).ok_or_else(|| format!("请配置 {key}"))?);
    if !root.is_absolute() || name.is_empty() {
        return Err("授权根须为绝对路径，目录不能为空".into());
    }
    let path = root.join(name);
    let base = root.canonicalize().map_err(io)?;
    if create && !path.try_exists().map_err(io)? {
        let parent = path
            .parent()
            .ok_or("输出目录无效")?
            .canonicalize()
            .map_err(io)?;
        if !parent.starts_with(&base) {
            return Err("输出目录超出授权范围".into());
        }
        fs::create_dir(&path).map_err(io)?;
    }
    let resolved = path.canonicalize().map_err(io)?;
    if !resolved.starts_with(base) || !resolved.is_dir() {
        return Err("目录无效或超出授权范围".into());
    }
    Ok(path)
}

struct Batch {
    provider: BigBear,
    service: String,
    model: String,
    language: String,
    timing: String,
    input_identity: PathBuf,
    output_identity: PathBuf,
    output: PathBuf,
}
impl Batch {
    async fn one(&self, path: &Path) -> Result<Value> {
        if path.canonicalize().map_err(io)?.parent() != Some(self.input_identity.as_path())
            || !path.symlink_metadata().map_err(io)?.is_file()
            || self.output.canonicalize().map_err(io)? != self.output_identity
        {
            return Err("文件或目录位置已改变".into());
        }
        let mut name = path.file_name().ok_or("无效文件名")?.to_owned();
        name.push(".srt");
        let dest = self.output.join(name);
        if dest.try_exists().map_err(io)? {
            return Ok(json!({"status":"skipped","output":dest}));
        }
        let provider = &self.provider;
        let service = &self.service;
        let source = provider
            .prepare_input(service, path, Box::new(|_| {}))
            .await?;
        let track = source.audio_tracks.first().ok_or("无音轨")?;
        let request = Request {
            client_request_id: Uuid::new_v4(),
            operation: json!({
                "kind":"transcribe","inputRef":source.input_ref,"inputFingerprint":source.fingerprint,
                "modelConfigId":self.model,"audioTrack":track.index,"language":self.language,"timing":self.timing
            }),
        };
        let mut job = match provider.submit(service, &request).await {
            Ok(job) => job,
            Err(e) => provider
                .get_job_by_request(service, request.client_request_id)
                .await?
                .ok_or(e)?,
        };
        loop {
            if job.client_request_id != request.client_request_id {
                return Err("任务身份不一致".into());
            }
            match job.status.as_str() {
                "resultReady" => break,
                "failed" | "cancelled" | "paused" => {
                    return Err(job.error.map(|e| e.message).unwrap_or(job.status))
                }
                _ => {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    job = provider.get_job(service, &job.task_id).await?;
                }
            }
        }
        let receipt = job.result.ok_or("无转写回执")?;
        let tmp = tempfile::NamedTempFile::new().map_err(io)?;
        provider
            .read_result(service, &job.task_id, &receipt, tmp.path())
            .await?;
        let doc: Transcript = serde_json::from_slice(&fs::read(tmp.path()).map_err(io)?)
            .map_err(|e| e.to_string())?;
        crate::workspace::validate_transcript(&doc, &source)?;
        if doc.segments.is_empty() {
            return Err("未识别到语音".into());
        }
        if self.output.canonicalize().map_err(io)? != self.output_identity {
            return Err("输出目录位置已改变".into());
        }
        let mut out = tempfile::NamedTempFile::new_in(&self.output).map_err(io)?;
        out.write_all(crate::export::subtitle_lines(&doc.segments, false).as_bytes())
            .map_err(io)?;
        out.as_file().sync_all().map_err(io)?;
        out.persist_noclobber(&dest).map_err(|e| e.to_string())?;
        let ack = provider
            .acknowledge(service, &job.task_id, &receipt.sha256)
            .await
            .is_ok();
        Ok(json!({"status":"saved","output":dest,"segments":doc.segments.len(),"acknowledged":ack}))
    }

    async fn run(self, paths: Vec<PathBuf>, state: State) {
        for path in paths {
            state.lock().unwrap()["current"] = json!(path);
            let mut item =
                match tokio::time::timeout(Duration::from_secs(86400), self.one(&path)).await {
                    Ok(Ok(result)) => result,
                    Ok(Err(error)) => json!({"status":"failed","error":error}),
                    Err(_) => json!({"status":"failed","error":"等待超过24小时，请核对服务任务"}),
                };
            item["input"] = json!(path);
            state.lock().unwrap()["files"]
                .as_array_mut()
                .unwrap()
                .push(item);
        }
        let mut data = state.lock().unwrap();
        data["current"] = Value::Null;
        data["running"] = json!(false);
    }
}

async fn call(params: &Value, state: State) -> Result<Value> {
    let name = params["name"].as_str().ok_or("缺少工具名")?;
    let args = &params["arguments"];
    if name == "any2text_status" {
        let data = state.lock().unwrap();
        if args["batchId"].as_str().is_none() || data["batchId"] != args["batchId"] {
            return Err("未找到该批次".into());
        }
        return Ok(data.clone());
    }
    if name != "any2text_models" && name != "any2text_start" {
        return Err("未知工具".into());
    }
    let root = env::var_os("BGXIONG_BRIDGE_REGISTRY_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os("LOCALAPPDATA").map(|p| PathBuf::from(p).join("BigBear/local-bridge"))
        })
        .ok_or("请设置 BGXIONG_BRIDGE_REGISTRY_DIR")?;
    let key = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let provider = BigBear::new(key, root.join("registry.json"))?;
    let caps = provider.connect().await?;
    if name == "any2text_models" {
        return Ok(json!(caps.models));
    }
    if state.lock().unwrap()["running"] == true {
        return Err("已有批次正在运行".into());
    }
    let options: Start = serde_json::from_value(args.clone()).map_err(|e| e.to_string())?;
    let language = options.language.unwrap_or_else(|| "zh".into());
    let model = caps
        .models
        .iter()
        .find(|m| {
            m.installed
                && m.ready
                && m.issues.is_empty()
                && options.model_id.as_ref().is_none_or(|id| id == &m.id)
                && m.languages.contains(&language)
                && m.timings
                    .iter()
                    .any(|t| matches!(t.as_str(), "unitTimed" | "segmentTimed"))
        })
        .ok_or("没有匹配的就绪模型，请检查语言及模型配置")?;
    let timing = if model.timings.iter().any(|t| t == "unitTimed") {
        "unitTimed"
    } else {
        "segmentTimed"
    };
    let input = directory("ANY2TEXT_INPUT_ROOT", &options.input_dir, false)?;
    let mut paths = Vec::new();
    for entry in fs::read_dir(&input).map_err(io)? {
        let entry = entry.map_err(io)?;
        let path = entry.path();
        if entry.file_type().map_err(io)?.is_file()
            && matches!(
                path.extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase()
                    .as_str(),
                "wav"
                    | "mp3"
                    | "m4a"
                    | "mp4"
                    | "mov"
                    | "mkv"
                    | "avi"
                    | "webm"
                    | "aac"
                    | "flac"
                    | "ogg"
            )
        {
            paths.push(path)
        }
    }
    paths.sort();
    if paths.is_empty() {
        return Err("目录中没有支持的音视频文件".into());
    }
    let output = directory("ANY2TEXT_OUTPUT_ROOT", &options.output_dir, true)?;
    let batch = Batch {
        provider,
        service: caps.service_id,
        model: model.id.clone(),
        language,
        timing: timing.into(),
        input_identity: input.canonicalize().map_err(io)?,
        output_identity: output.canonicalize().map_err(io)?,
        output,
    };
    let info = json!({"batchId":Uuid::new_v4(),"total":paths.len(),"modelId":model.id,"running":true,"files":[]});
    *state.lock().unwrap() = info.clone();
    tauri::async_runtime::spawn(batch.run(paths, state));
    Ok(info)
}

pub fn run_mcp() {
    let state = Arc::new(Mutex::new(Value::Null));
    for line in std::io::stdin().lock().lines().map_while(|l| l.ok()) {
        let request = serde_json::from_str::<Value>(&line);
        let req = request.as_ref().ok().cloned().unwrap_or(Value::Null);
        if req.get("id").is_none() && req.get("method").is_some() {
            continue;
        }
        let mut response = json!({"jsonrpc":"2.0","id":req["id"]});
        let params = &req["params"];
        let result = match req["method"].as_str() {
            Some("initialize") => {
                let version = match params["protocolVersion"].as_str() {
                    Some(v @ ("2024-11-05" | "2025-03-26" | "2025-06-18" | "2025-11-25")) => v,
                    _ => "2025-11-25",
                };
                json!({"protocolVersion":version,"capabilities":{"tools":{}},"serverInfo":{"name":"bgxiong-any2text","version":env!("CARGO_PKG_VERSION")}})
            }
            Some("ping") => json!({}),
            Some("tools/list") => json!({"tools":tools()}),
            Some("tools/call") => {
                let (error, text) =
                    match tauri::async_runtime::block_on(call(params, state.clone())) {
                        Ok(data) => (false, data.to_string()),
                        Err(e) => (true, e),
                    };
                json!({"isError":error,"content":[{"type":"text","text":text}]})
            }
            _ => {
                response["error"] = if request.is_err() {
                    json!({"code":-32700,"message":"Parse error"})
                } else {
                    json!({"code":-32601,"message":"Method not found"})
                };
                Value::Null
            }
        };
        if !result.is_null() {
            response["result"] = result
        }
        if writeln!(std::io::stdout().lock(), "{response}").is_err() {
            break;
        }
    }
}
