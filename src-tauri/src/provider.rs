use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub protocol_min: u32,
    pub protocol_max: u32,
    pub schema_sha256: String,
    pub provider_id: String,
    pub endpoint_instance: String,
    pub service_id: String,
    pub models: Vec<Model>,
    #[serde(default)]
    pub text_models: Option<Vec<Value>>,
    pub operations: Vec<String>,
    pub input_mode: String,
    pub max_input_bytes: u64,
    pub max_duration_ms: u64,
    pub pause: bool,
    pub resume: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub id: String,
    pub name: String,
    pub is_default: bool,
    pub can_prepare: bool,
    pub languages: Vec<String>,
    pub timings: Vec<String>,
    pub installed: bool,
    pub ready: bool,
    pub inference_ready: bool,
    pub issues: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_revision: Option<String>,
}

/// Resolve a single authorized model before importing any media.
pub fn select_asr<'a>(
    models: &'a [Model],
    requested: Option<&str>,
    language: &str,
) -> Result<(&'a Model, &'static str), String> {
    let mut matches = models.iter().filter(|m| match requested {
        Some(id) => m.id == id,
        None => m.is_default,
    });
    let model = matches.next().ok_or(if requested.is_some() {
        "指定的识别模型不存在，请刷新模型列表"
    } else {
        "比格熊未设置本地默认识别模型，请设置默认或指定模型"
    })?;
    if matches.next().is_some() || model.id.trim().is_empty() {
        return Err("比格熊返回的识别模型身份不唯一或为空，请检查模型配置".into());
    }
    if !model.can_prepare {
        return Err(format!("{} 暂不可用，请在比格熊检查识别资源和运行环境", model.name));
    }
    if !model.languages.iter().any(|l| l == language) {
        return Err(format!("{} 不支持语言 {language}", model.name));
    }
    let timing = ["unitTimed", "segmentTimed"].into_iter()
        .find(|t| model.timings.iter().any(|value| value == t))
        .ok_or_else(|| format!("{} 不支持字幕时间戳", model.name))?;
    Ok((model, timing))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    pub input_ref: String,
    pub fingerprint: String,
    pub duration_ms: u64,
    pub audio_tracks: Vec<AudioTrack>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioTrack {
    pub index: u32,
    pub codec: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub task_id: String,
    pub attempt_id: Uuid,
    pub client_request_id: Uuid,
    pub status: String,
    pub committed_ms: u64,
    pub duration_ms: u64,
    pub result: Option<Receipt>,
    pub error: Option<ProviderError>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub sha256: String,
    pub bytes: u64,
    pub retained_until: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderError {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    pub id: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Transcript {
    pub schema_version: u32,
    pub source_fingerprint: String,
    pub duration_ms: u64,
    pub time_origin: String,
    pub segments: Vec<Segment>,
    pub timing_quality: String,
    #[serde(default)]
    pub units: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub waveform_peaks: Vec<f32>,
    pub provenance: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub client_request_id: Uuid,
    pub operation: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextInput {
    pub input_ref: String,
    pub fingerprint: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportProgress {
    pub phase: &'static str,
    pub bytes: Option<u64>,
    pub total: Option<u64>,
}

pub type ImportReporter = Box<dyn Fn(ImportProgress) + Send + Sync>;

#[async_trait::async_trait]
pub trait ServiceProvider: Send + Sync {
    async fn connect(&self) -> Result<Capabilities, String>;
    async fn health(&self) -> Result<(), String>;
    async fn prepare_input(&self, service_id: &str, path: &Path, report: ImportReporter) -> Result<Input, String>;
    async fn shortcut_bindings(&self) -> Result<serde_json::Value, String> { Err("快捷键配置不可用".into()) }
    async fn appearance(&self) -> Result<Option<String>, String> { Ok(None) }
    async fn prepare_text(&self, service_id: &str, snapshot: Vec<u8>) -> Result<TextInput, String>;
    async fn submit(&self, service_id: &str, request: &Request) -> Result<Job, String>;
    async fn get_job(&self, service_id: &str, task: &str) -> Result<Job, String>;
    async fn get_job_by_request(
        &self,
        service_id: &str,
        request: Uuid,
    ) -> Result<Option<Job>, String>;
    async fn control(
        &self,
        service_id: &str,
        task: &str,
        attempt: Uuid,
        action: &str,
    ) -> Result<Job, String>;
    async fn read_result(
        &self,
        service_id: &str,
        task: &str,
        receipt: &Receipt,
        file: &Path,
    ) -> Result<(), String>;
    async fn acknowledge(&self, service_id: &str, task: &str, digest: &str) -> Result<(), String>;
    async fn disconnect(&self);
}

#[cfg(test)]
mod selection_tests {
    use super::*;
    use serde_json::json;

    fn entry(id: &str, default: bool) -> Model {
        serde_json::from_value(json!({
            "id": id, "name": id, "isDefault": default, "canPrepare": true,
            "installed": true, "ready": !default, "inferenceReady": !default, "issues": [],
            "languages": ["zh"], "timings": ["segmentTimed", "unitTimed"]
        })).unwrap()
    }

    #[test]
    fn cold_default_and_explicit_choice_ignore_order() {
        let mut models = [entry("whisper", false), entry("qwen", true)];
        for _ in 0..2 {
            let (chosen, timing) = select_asr(&models, None, "zh").unwrap();
            assert_eq!((chosen.id.as_str(), timing), ("qwen", "unitTimed"));
            assert_eq!(select_asr(&models, Some("whisper"), "zh").unwrap().0.id, "whisper");
            models.reverse();
        }
        models[1].is_default = false;
        models[0].is_default = true;
        models[0].timings.pop();
        assert_eq!(select_asr(&models, None, "zh").unwrap().1, "segmentTimed");
    }

    #[test]
    fn no_guessing_when_selection_is_missing_ambiguous_or_unusable() {
        let mut models = [entry("other", false), entry("default", true)];
        assert!(select_asr(&models[..1], None, "zh").is_err());
        assert!(select_asr(&models, Some("absent"), "zh").is_err());
        models[0].is_default = true;
        assert!(select_asr(&models, None, "zh").is_err());
        models[0].is_default = false;
        models[1].can_prepare = false;
        assert!(select_asr(&models, None, "zh").is_err());
        assert!(select_asr(&models, Some("default"), "zh").is_err());
        models[1].can_prepare = true;
        models[1].languages.clear();
        assert!(select_asr(&models, None, "zh").is_err());
        models[1].languages.push("zh".into());
        models[1].timings.clear();
        assert!(select_asr(&models, None, "zh").is_err());
        for key in ["isDefault", "canPrepare"] {
            let mut value = serde_json::to_value(&models[0]).unwrap();
            value.as_object_mut().unwrap().remove(key);
            assert!(serde_json::from_value::<Model>(value).is_err());
        }
    }
}
