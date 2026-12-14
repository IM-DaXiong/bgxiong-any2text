use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Mutex;

use serde::Serialize;

const CACHE_VERSION: u32 = 1;
const MAX_MEMORY_ENTRIES: usize = 64;
const MAX_BUCKETS: u32 = 2400;
const MIN_BUCKETS: u32 = 16;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaveformWindow {
    pub start_ms: u64,
    pub end_ms: u64,
    pub mins: Vec<f32>,
    pub maxs: Vec<f32>,
    pub loaded: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Hash, PartialEq, Eq)]
struct CacheKey {
    fingerprint: String,
    audio_track: u32,
    start_ms: u64,
    end_ms: u64,
    buckets: u32,
    version: u32,
}

struct MemoryCache {
    map: HashMap<CacheKey, WaveformWindow>,
    order: VecDeque<CacheKey>,
}

pub struct WaveformCache {
    inner: Mutex<MemoryCache>,
}

impl Default for WaveformCache {
    fn default() -> Self {
        Self::new()
    }
}

impl WaveformCache {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(MemoryCache {
                map: HashMap::new(),
                order: VecDeque::new(),
            }),
        }
    }

    fn get(&self, key: &CacheKey) -> Option<WaveformWindow> {
        let guard = self.inner.lock().ok()?;
        guard.map.get(key).cloned()
    }

    fn put(&self, key: CacheKey, value: WaveformWindow) {
        if let Ok(mut guard) = self.inner.lock() {
            if !guard.map.contains_key(&key) {
                guard.order.push_back(key.clone());
                while guard.order.len() > MAX_MEMORY_ENTRIES {
                    if let Some(evict) = guard.order.pop_front() {
                        guard.map.remove(&evict);
                    }
                }
            }
            guard.map.insert(key, value);
        }
    }

    pub fn extract_window(
        &self,
        media_path: &Path,
        fingerprint: &str,
        duration_ms: u64,
        audio_track: u32,
        start_ms: u64,
        end_ms: u64,
        buckets: u32,
    ) -> WaveformWindow {
        let clamped_start = start_ms.min(duration_ms.saturating_sub(1));
        let clamped_end = end_ms.min(duration_ms).max(clamped_start.saturating_add(1));
        let buckets = buckets.clamp(MIN_BUCKETS, MAX_BUCKETS);

        if !media_path.is_file() {
            return WaveformWindow {
                start_ms: clamped_start,
                end_ms: clamped_end,
                mins: Vec::new(),
                maxs: Vec::new(),
                loaded: false,
                reason: Some("找不到原素材，请重新定位素材".into()),
            };
        }

        let key = CacheKey {
            fingerprint: fingerprint.to_owned(),
            audio_track,
            start_ms: clamped_start,
            end_ms: clamped_end,
            buckets,
            version: CACHE_VERSION,
        };
        if let Some(cached) = self.get(&key) {
            return cached;
        }

        let span_ms = clamped_end - clamped_start;
        // Choose a sample rate that provides at least 2 samples per bucket without decoding excessive PCM.
        let ms_per_bucket = (span_ms as f64) / (buckets as f64);
        let sample_rate: u32 = if ms_per_bucket <= 5.0 {
            8000
        } else if ms_per_bucket <= 20.0 {
            4000
        } else if ms_per_bucket <= 100.0 {
            2000
        } else {
            1000
        };

        let start_sec = format!("{:.3}", clamped_start as f64 / 1000.0);
        let dur_sec = format!("{:.3}", span_ms as f64 / 1000.0);
        let map_arg = format!("0:a:{audio_track}?");

        let mut cmd = Command::new("ffmpeg");
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        cmd.args([
            "-v",
            "error",
            "-nostdin",
            "-ss",
            &start_sec,
            "-t",
            &dur_sec,
            "-i",
        ])
        .arg(media_path)
        .args([
            "-map",
            &map_arg,
            "-vn",
            "-sn",
            "-dn",
            "-ac",
            "1",
            "-ar",
            &sample_rate.to_string(),
            "-f",
            "s16le",
            "pipe:1",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

        let output = match cmd.output() {
            Ok(out) if out.status.success() && !out.stdout.is_empty() => out.stdout,
            _ => {
                return WaveformWindow {
                    start_ms: clamped_start,
                    end_ms: clamped_end,
                    mins: Vec::new(),
                    maxs: Vec::new(),
                    loaded: false,
                    reason: Some("未能解码该区段音频波形".into()),
                };
            }
        };

        let sample_count = output.len() / 2;
        if sample_count == 0 {
            return WaveformWindow {
                start_ms: clamped_start,
                end_ms: clamped_end,
                mins: Vec::new(),
                maxs: Vec::new(),
                loaded: false,
                reason: Some("音频区段为空".into()),
            };
        }

        let bucket_count = (buckets as usize).min(sample_count);
        let mut mins = Vec::with_capacity(bucket_count);
        let mut maxs = Vec::with_capacity(bucket_count);
        for b in 0..bucket_count {
            let s0 = b * sample_count / bucket_count;
            let s1 = ((b + 1) * sample_count / bucket_count).max(s0 + 1).min(sample_count);
            let mut lo = 0.0f32;
            let mut hi = 0.0f32;
            let mut first = true;
            for i in s0..s1 {
                let sample = i16::from_le_bytes([output[i * 2], output[i * 2 + 1]]) as f32 / 32768.0;
                if first {
                    lo = sample;
                    hi = sample;
                    first = false;
                } else {
                    if sample < lo {
                        lo = sample;
                    }
                    if sample > hi {
                        hi = sample;
                    }
                }
            }
            mins.push(lo.clamp(-1.0, 1.0));
            maxs.push(hi.clamp(-1.0, 1.0));
        }

        let result = WaveformWindow {
            start_ms: clamped_start,
            end_ms: clamped_end,
            mins,
            maxs,
            loaded: true,
            reason: None,
        };
        self.put(key, result.clone());
        result
    }
}
