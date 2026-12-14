use crate::subtitle_correction::{Correction, Entry, ReviewGroup, TimingChange, TimingRecord};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::provider::{Input, Job, Request, Segment, Transcript};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: Uuid,
    pub media_path: PathBuf,
    pub name: String,
    pub provider_id: String,
    pub service_id: String,
    pub input: Input,
    pub original: Option<Uuid>,
    pub correction: Option<Uuid>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJob {
    pub project_id: Uuid,
    pub provider_id: String,
    pub service_id: String,
    pub request: Request,
    pub remote: Option<Job>,
    pub document: Option<Uuid>,
    #[serde(default)]
    pub source_revision: Option<Uuid>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CorrectionReport {
    pub full: bool,
    pub aligned: usize,
    pub retained: Vec<String>,
    pub protected: Vec<String>,
    pub changed: Vec<String>,
    pub source: Uuid,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    pub report: Option<CorrectionReport>,
    pub entries: Vec<Entry>,
    pub review_groups: Vec<ReviewGroup>,
    pub revision: Uuid,
    pub original: Uuid,
    pub segments: Vec<Segment>,
    pub units: Vec<serde_json::Value>,
    pub waveform_peaks: Vec<f32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentRevision {
    pub id: Uuid,
    pub kind: String,
    pub parent: Option<String>,
    pub source: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftBlock {
    pub text: String,
    pub source_segment_ids: Vec<String>,
    pub added_or_inferred: bool,
    pub abridged: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub schema_version: u32,
    pub source_revision: Uuid,
    pub draft_type: String,
    pub mode: String,
    pub blocks: Vec<DraftBlock>,
    pub abridged_source_segment_ids: Vec<String>,
    pub complete: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub id: Uuid,
    pub revision: Uuid,
    pub project_id: Uuid,
    pub accepted: bool,
    pub draft: Draft,
}

pub struct Workspace {
    pub root: PathBuf,
    db: Mutex<Connection>,
}

type AppResult<T> = Result<T, String>;

fn encode(value: &impl Serialize) -> AppResult<String> {
    serde_json::to_string(value).map_err(|e| e.to_string())
}

fn decode<T: DeserializeOwned>(raw: &str) -> AppResult<T> {
    serde_json::from_str(raw).map_err(|e| e.to_string())
}

fn read_file<T: DeserializeOwned>(path: &Path) -> AppResult<T> {
    let file = std::fs::File::open(path).map_err(|_| "本地成果文件缺失".to_string())?;
    serde_json::from_reader(std::io::BufReader::new(file)).map_err(|_| "本地成果文件损坏".into())
}

pub(crate) fn verify_file(path: &Path, expected_bytes: u64, expected_sha256: &str) -> AppResult<()> {
    let mut file = std::fs::File::open(path).map_err(|_| "成果文件缺失".to_string())?;
    let mut hash = Sha256::new();
    let size = std::io::copy(&mut file, &mut hash).map_err(|e| e.to_string())?;
    if size != expected_bytes || format!("{:x}", hash.finalize()) != expected_sha256 {
        return Err("成果文件摘要校验失败".into());
    }
    Ok(())
}

fn local_revision(project: Uuid, request: Uuid, attempt: Uuid) -> Uuid {
    let mut hash = Sha256::new();
    hash.update(b"any2text-local-revision-v1");
    hash.update(project.as_bytes());
    hash.update(request.as_bytes());
    hash.update(attempt.as_bytes());
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&hash.finalize()[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes)
}

fn atomic_write(path: &Path, bytes: &[u8]) -> AppResult<()> {
    let dir = path.parent().ok_or("无效的保存路径")?;
    let mut file = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    file.write_all(bytes).map_err(|e| e.to_string())?;
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    file.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

impl Workspace {
    pub fn open(root: PathBuf) -> AppResult<Self> {
        std::fs::create_dir_all(root.join("projects")).map_err(|e| e.to_string())?;
        let db = Connection::open(root.join("workspace.sqlite3")).map_err(|e| e.to_string())?;
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS revisions (id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), kind TEXT NOT NULL, parent TEXT, source TEXT);
            CREATE TABLE IF NOT EXISTS correction_reports (revision TEXT PRIMARY KEY REFERENCES revisions(id) ON DELETE CASCADE, body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS timing_records (revision TEXT PRIMARY KEY REFERENCES revisions(id) ON DELETE CASCADE, body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS drafts (id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS job_file_cleanup (project TEXT NOT NULL, revision TEXT NOT NULL, PRIMARY KEY(project,revision));"
        ).map_err(|e| e.to_string())?;
        let workspace = Self { root, db: Mutex::new(db) };
        let _ = workspace.clean_job_files();
        Ok(workspace)
    }

    fn database(&self) -> AppResult<std::sync::MutexGuard<'_, Connection>> {
        self.db.lock().map_err(|e| e.to_string())
    }

    pub fn client_key(&self) -> AppResult<String> {
        let path = self.root.join("client-key");
        match std::fs::read_to_string(&path) {
            Ok(key) if key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit()) => Ok(key),
            Ok(_) => Err("客户端配对凭据已损坏".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let key = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
                atomic_write(&path, key.as_bytes())?;
                Ok(key)
            }
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn directory(&self, project: Uuid) -> PathBuf {
        self.root.join("projects").join(project.to_string())
    }

    pub fn add_project(
        &self,
        media_path: PathBuf,
        provider_id: String,
        service_id: String,
        input: Input,
    ) -> AppResult<Project> {
        let id = Uuid::new_v4();
        let name = media_path
            .file_name()
            .ok_or("素材文件名无效")?
            .to_string_lossy()
            .into_owned();
        let project = Project {
            id,
            name,
            media_path,
            provider_id,
            service_id,
            input,
            original: None,
            correction: None,
        };
        std::fs::create_dir_all(self.directory(id)).map_err(|e| e.to_string())?;
        self.database()?
            .execute(
                "INSERT INTO projects(id, body) VALUES(?1,?2)",
                params![id.to_string(), encode(&project)?],
            )
            .map_err(|e| e.to_string())?;
        Ok(project)
    }

    fn load_project(db: &Connection, id: Uuid) -> AppResult<Project> {
        let raw: String = db
            .query_row(
                "SELECT body FROM projects WHERE id=?1",
                [id.to_string()],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .ok_or("找不到项目")?;
        decode(&raw)
    }

    pub fn project(&self, id: Uuid) -> AppResult<Project> {
        let db = self.database()?;
        Self::load_project(&db, id)
    }

    pub fn projects(&self) -> AppResult<Vec<Project>> {
        let db = self.database()?;
        let mut query = db
            .prepare("SELECT body FROM projects ORDER BY rowid DESC")
            .map_err(|e| e.to_string())?;
        let rows = query
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.map(|row| decode(&row.map_err(|e| e.to_string())?))
            .collect()
    }

    pub fn relocate(&self, id: Uuid, path: PathBuf) -> AppResult<Project> {
        let mut project = self.project(id)?;
        let mut file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
        let mut digest = Sha256::new();
        std::io::copy(&mut file, &mut digest).map_err(|e| e.to_string())?;
        if format!("{:x}", digest.finalize()) != project.input.fingerprint {
            return Err("所选文件与原素材不一致".into());
        }
        let db = self.database()?;
        project = Self::load_project(&db, id)?;
        project.media_path = path;
        db.execute(
            "UPDATE projects SET body=?2 WHERE id=?1",
            params![id.to_string(), encode(&project)?],
        )
        .map_err(|e| e.to_string())?;
        Ok(project)
    }

    pub fn copy_media(&self, id: Uuid) -> AppResult<Project> {
        let project = self.project(id)?;
        let folder = self.directory(id).join("media");
        std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
        let name = project.media_path.file_name().ok_or("素材文件名无效")?;
        let target = folder.join(name);
        if target.exists() {
            return self.relocate(id, target);
        }
        let mut source = std::io::BufReader::new(
            std::fs::File::open(&project.media_path).map_err(|e| e.to_string())?,
        );
        let mut temp = tempfile::NamedTempFile::new_in(&folder).map_err(|e| e.to_string())?;
        let mut buffer = vec![0; 128 * 1024];
        let mut hash = Sha256::new();
        use std::io::Read;
        loop {
            let size = source.read(&mut buffer).map_err(|e| e.to_string())?;
            if size == 0 {
                break;
            }
            hash.update(&buffer[..size]);
            temp.write_all(&buffer[..size]).map_err(|e| e.to_string())?;
        }
        if format!("{:x}", hash.finalize()) != project.input.fingerprint {
            return Err("源文件已变化，请重新定位原素材".into());
        }
        temp.as_file().sync_all().map_err(|e| e.to_string())?;
        temp.persist_noclobber(&target).map_err(|e| e.to_string())?;
        self.relocate(id, target)
    }

    pub fn add_job(
        &self,
        project: &Project,
        request: Request,
        source_revision: Option<Uuid>,
    ) -> AppResult<LocalJob> {
        let id = request.client_request_id;
        let job = LocalJob {
            project_id: project.id,
            provider_id: project.provider_id.clone(),
            service_id: project.service_id.clone(),
            request,
            remote: None,
            document: None,
            source_revision,
        };
        let db = self.database()?;
        if let Some(expected) = source_revision {
            let current = Self::load_project(&db, project.id)?;
            if current.correction.or(current.original) != Some(expected) {
                return Err("文稿版本已改变，请重新载入".into());
            }
        }
        db.execute(
                "INSERT INTO jobs(id, project, body) VALUES(?1,?2,?3)",
                params![id.to_string(), project.id.to_string(), encode(&job)?],
            )
            .map_err(|e| e.to_string())?;
        Ok(job)
    }

    fn load_job(db: &Connection, id: Uuid) -> AppResult<LocalJob> {
        let raw: String = db
            .query_row(
                "SELECT body FROM jobs WHERE id=?1",
                [id.to_string()],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .ok_or("找不到任务")?;
        decode(&raw)
    }

    pub fn job(&self, id: Uuid) -> AppResult<LocalJob> {
        let db = self.database()?;
        Self::load_job(&db, id)
    }

    pub fn jobs(&self) -> AppResult<Vec<LocalJob>> {
        let db = self.database()?;
        let mut query = db
            .prepare("SELECT body FROM jobs ORDER BY rowid DESC")
            .map_err(|e| e.to_string())?;
        let rows = query
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.map(|row| {
            let mut job: LocalJob = decode(&row.map_err(|e| e.to_string())?)?;
            if let Some(revision) = job.document {
                let path = self
                    .directory(job.project_id)
                    .join(format!("{revision}.json"));
                if !path.is_file() {
                    job.document = None
                }
            }
            Ok(job)
        })
        .collect()
    }

    pub fn delete_project(&self, id: Uuid) -> AppResult<()> {
        {
            let mut db = self.database()?;
            let tx = db.transaction().map_err(|e| e.to_string())?;
            Self::load_project(&tx, id)?;
            let project = id.to_string();
            {
                let mut query = tx.prepare("SELECT body FROM jobs WHERE project=?1")
                    .map_err(|e| e.to_string())?;
                let rows = query.query_map([&project], |row| row.get::<_, String>(0))
                    .map_err(|e| e.to_string())?;
                for row in rows {
                    let job: LocalJob = decode(&row.map_err(|e| e.to_string())?)?;
                    if !Self::terminal(&job) {
                        return Err("项目有未结束或状态未知的任务，请连接服务并等待任务结束后再删除。".into());
                    }
                }
            }
            for sql in [
                "INSERT OR IGNORE INTO job_file_cleanup SELECT project,id FROM revisions WHERE project=?1",
                "DELETE FROM drafts WHERE project=?1",
                "DELETE FROM jobs WHERE project=?1",
                "DELETE FROM revisions WHERE project=?1",
                "DELETE FROM projects WHERE id=?1",
            ] {
                tx.execute(sql, [&project]).map_err(|e| e.to_string())?;
            }
            tx.commit().map_err(|e| e.to_string())?;
        }
        // Committed cleanup entries are retried on startup.
        if let Err(error) = self.clean_job_files() {
            eprintln!("Any2Text project cleanup pending: {error}");
        }
        Ok(())
    }

    fn terminal(job: &LocalJob) -> bool {
        job.remote.as_ref().is_some_and(|remote|
            matches!(remote.status.as_str(), "resultReady" | "failed" | "cancelled"))
    }

    pub fn delete_job(&self, id: Uuid) -> AppResult<()> {
        {
            let mut db = self.database()?;
            let tx = db.transaction().map_err(|error| error.to_string())?;
            let job = Self::load_job(&tx, id)?;
            let project = job.project_id.to_string();
            let terminal = Self::terminal;
            if !terminal(&job) {
                return Err("只有已结束的任务可以清理。".into());
            }
            let mut revisions = HashSet::new();
            let mut candidates = HashSet::new();
            let mut jobs = vec![id];
            if let Some(result) = job.document.filter(|_| job.request.operation["kind"] != "subtitleCorrect") {
                let mut query = tx.prepare("SELECT id,kind,parent,source FROM revisions WHERE project=?1 ORDER BY rowid DESC").map_err(|e| e.to_string())?;
                let rows = query.query_map([&project], |row| Ok((
                    row.get::<_, String>(0)?, row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?, row.get::<_, Option<String>>(3)?,
                ))).map_err(|e| e.to_string())?.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
                let result = result.to_string();
                revisions.insert(result.clone());
                if job.source_revision.is_none() {
                    revisions.extend(rows.iter().filter(|(_, kind, _, source)| kind == "correction" && source.as_deref() == Some(&result)).map(|(id, _, _, _)| id.clone()));
                    let mut query = tx.prepare("SELECT body FROM jobs WHERE project=?1 AND id<>?2").map_err(|e|e.to_string())?;
                    let bodies = query.query_map(params![project, id.to_string()], |row| row.get::<_, String>(0)).map_err(|e|e.to_string())?;
                    for body in bodies {
                        let dependent: LocalJob = decode(&body.map_err(|e|e.to_string())?)?;
                        if dependent.source_revision.is_some_and(|source| revisions.contains(&source.to_string())) {
                            if !terminal(&dependent) { return Err("有整理任务仍在使用这份字幕，请先结束该任务。".into()); }
                            jobs.push(dependent.request.client_request_id);
                            if let Some(candidate) = dependent.document { candidates.insert(candidate.to_string()); }
                        }
                    }
                } else {
                    candidates.insert(result);
                }
                revisions.extend(candidates.iter().cloned());
                loop {
                    let before = revisions.len();
                    revisions.extend(rows.iter().filter(|(_, kind, parent, _)| kind == "draft"
                        && parent.as_ref().is_some_and(|id| revisions.contains(id))).map(|(id, _, _, _)| id.clone()).collect::<Vec<_>>());
                    if revisions.len() == before { break; }
                }
                let mut owner = Self::load_project(&tx, job.project_id)?;
                if owner.original.is_some_and(|revision| revisions.contains(&revision.to_string())) {
                    // Clear the deleted active document. Other originals remain available via their jobs.
                    owner.original = rows.iter().find(|(id, kind, _, _)| kind == "original" && !revisions.contains(id))
                        .map(|(id, _, _, _)| Uuid::parse_str(id)).transpose().map_err(|e| e.to_string())?;
                    owner.correction = None;
                    tx.execute("UPDATE projects SET body=?2 WHERE id=?1", params![project, encode(&owner)?]).map_err(|e| e.to_string())?;
                }
            }
            for candidate in candidates {
                tx.execute("DELETE FROM drafts WHERE project=?1 AND id=?2", params![project, candidate]).map_err(|e| e.to_string())?;
            }
            for revision in revisions {
                tx.execute("INSERT OR IGNORE INTO job_file_cleanup VALUES(?1,?2)", params![project, revision]).map_err(|e| e.to_string())?;
                tx.execute("DELETE FROM revisions WHERE project=?1 AND id=?2", params![project, revision]).map_err(|e| e.to_string())?;
            }
            for job in jobs {
                tx.execute("DELETE FROM jobs WHERE id=?1", [job.to_string()]).map_err(|e| e.to_string())?;
            }
            tx.commit().map_err(|e| e.to_string())?;
        }
        self.clean_job_files()
    }

    fn clean_job_files(&self) -> AppResult<()> {
        let rows = {
            let db = self.database()?;
            let mut query = db.prepare("SELECT project,revision FROM job_file_cleanup").map_err(|e| e.to_string())?;
            let rows = query.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
        };
        let mut failed = false;
        for (project, revision) in rows {
            let project_id = Uuid::parse_str(&project).map_err(|e| e.to_string())?;
            let revision_id = Uuid::parse_str(&revision).map_err(|e| e.to_string())?;
            let parent = self.directory(project_id);
            let root = self.root.join("projects");
            let safe = parent.canonicalize().ok().zip(root.canonicalize().ok()).is_some_and(|(parent, root)| parent == root.join(project_id.to_string()));
            let path = parent.join(format!("{revision_id}.json"));
            let removed = if safe {
                match std::fs::remove_file(&path) {
                    Ok(()) => true,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
                    Err(error) => { eprintln!("Any2Text cleanup failed for {path:?}: {error}"); false }
                }
            } else { !path.exists() };
            if removed {
                self.database()?.execute("DELETE FROM job_file_cleanup WHERE project=?1 AND revision=?2",
                    params![project, revision]).map_err(|e| e.to_string())?;
            } else { failed = true; }
        }
        if failed { Err("任务已移除，部分结果文件暂未清理。下次启动将重试。".into()) } else { Ok(()) }
    }

    pub fn update_job(&self, id: Uuid, remote: Job) -> AppResult<LocalJob> {
        if id != remote.client_request_id {
            return Err("回执中的请求 ID 不一致".into());
        }
        let db = self.database()?;
        let mut job = Self::load_job(&db, id)?;
        if job
            .remote
            .as_ref()
            .is_some_and(|existing| existing.task_id != remote.task_id)
        {
            return Err("回执中的任务 ID 不一致".into());
        }
        job.remote = Some(remote);
        db.execute(
            "UPDATE jobs SET body=?2 WHERE id=?1",
            params![id.to_string(), encode(&job)?],
        )
        .map_err(|e| e.to_string())?;
        Ok(job)
    }

    pub fn import_result(&self, id: Uuid, temp: tempfile::NamedTempFile) -> AppResult<Project> {
        let job = self.job(id)?;
        let project = self.project(job.project_id)?;
        if job.source_revision.is_some() {
            self.import_draft(id, temp)?;
            return Ok(project);
        }
        let remote = job.remote.ok_or("未收到服务回执")?;
        let receipt = remote.result.ok_or("服务结果待生成")?;
        verify_file(temp.path(), receipt.bytes, &receipt.sha256)?;
        let transcript: Transcript = read_file(temp.path())?;
        validate_transcript(&transcript, &project.input)?;
        let attempt = remote.attempt_id;
        let revision = job
            .document
            .unwrap_or_else(|| local_revision(project.id, id, attempt));
        let path = self.directory(project.id).join(format!("{revision}.json"));
        match temp.persist_noclobber(&path) {
            Ok(_) => {}
            Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => {
                if verify_file(&path, receipt.bytes, &receipt.sha256).is_err() {
                    e.file.persist(&path).map_err(|e| e.to_string())?;
                }
            }
            Err(e) => return Err(e.error.to_string()),
        }
        let mut db = self.database()?;
        let tx = db.transaction().map_err(|e| e.to_string())?;
        let mut job = Self::load_job(&tx, id)?;
        let mut project = Self::load_project(&tx, job.project_id)?;
        if job.document == Some(revision) {
            return Ok(project);
        }
        if job
            .remote
            .as_ref()
            .is_none_or(|remote| remote.attempt_id != attempt)
        {
            return Err("任务版本已改变".into());
        }
        tx.execute("INSERT INTO revisions(id, project, kind, parent, source) VALUES(?1,?2,'original',?3,NULL)",
            params![revision.to_string(), project.id.to_string(),project.original.map(|v| v.to_string())]).map_err(|e| e.to_string())?;
        project.original = Some(revision);
        project.correction = None;
        job.document = Some(revision);
        tx.execute(
            "UPDATE projects SET body=?2 WHERE id=?1",
            params![project.id.to_string(), encode(&project)?],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE jobs SET body=?2 WHERE id=?1",
            params![id.to_string(), encode(&job)?],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(project)
    }

    fn import_draft(&self, id: Uuid, temp: tempfile::NamedTempFile) -> AppResult<()> {
        let job = self.job(id)?;
        let remote = job.remote.as_ref().ok_or("未收到整理回执")?;
        let attempt = remote.attempt_id;
        let revision = job
            .document
            .unwrap_or_else(|| local_revision(job.project_id, id, attempt));
        let draft: Draft = read_file(temp.path())?;
        let source = job.source_revision.ok_or("整理任务缺少来源修订")?;
        let source_doc = self.document_at(job.project_id, source)?;
        let source_ids: HashSet<_> = source_doc.segments.iter().map(|s| s.id.as_str()).collect();
        let mut referenced = HashSet::new();
        if draft.schema_version != 1
            || !draft.complete
            || draft.source_revision != source
            || draft.blocks.is_empty()
            || job.request.operation["draftType"].as_str() != Some(draft.draft_type.as_str())
            || job.request.operation["mode"].as_str() != Some(draft.mode.as_str())
            || draft.blocks.iter().any(|block| {
                block.text.trim().is_empty()
                    || block
                        .source_segment_ids
                        .iter()
                        .any(|id| !source_ids.contains(id.as_str()))
                    || (block.source_segment_ids.is_empty() && !block.added_or_inferred)
                    || (draft.mode == "faithful" && block.added_or_inferred)
            })
            || draft
                .abridged_source_segment_ids
                .iter()
                .any(|id| !source_ids.contains(id.as_str()))
        {
            return Err("整理稿的结构、来源或完成范围无效".into());
        }
        referenced.extend(
            draft
                .blocks
                .iter()
                .flat_map(|b| b.source_segment_ids.iter())
                .map(String::as_str),
        );
        referenced.extend(draft.abridged_source_segment_ids.iter().map(String::as_str));
        if referenced != source_ids {
            return Err("整理稿缺少来源段落".into());
        }
        let receipt = remote.result.as_ref().ok_or("整理结果待生成")?;
        verify_file(temp.path(), receipt.bytes, &receipt.sha256)?;
        let path = self
            .directory(job.project_id)
            .join(format!("{revision}.json"));
        match temp.persist_noclobber(&path) {
            Ok(_) => {}
            Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => {
                if verify_file(&path, receipt.bytes, &receipt.sha256).is_err() {
                    e.file.persist(&path).map_err(|e| e.to_string())?;
                }
            }
            Err(e) => return Err(e.error.to_string()),
        }
        let mut db = self.database()?;
        let tx = db.transaction().map_err(|e| e.to_string())?;
        let mut job = Self::load_job(&tx, id)?;
        if job.document == Some(revision) {
            return Ok(());
        }
        if job
            .remote
            .as_ref()
            .is_none_or(|current| current.attempt_id != attempt)
        {
            return Err("整理任务版本已改变".into());
        }
        let candidate = Candidate {
            id: revision,
            revision,
            project_id: job.project_id,
            accepted: false,
            draft,
        };
        tx.execute(
            "INSERT INTO revisions(id,project,kind,parent,source) VALUES(?1,?2,'draft',NULL,?3)",
            params![
                revision.to_string(),
                job.project_id.to_string(),
                source.to_string()
            ],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO drafts(id,project,body) VALUES(?1,?2,?3)",
            params![
                revision.to_string(),
                job.project_id.to_string(),
                encode(&candidate)?
            ],
        )
        .map_err(|e| e.to_string())?;
        job.document = Some(revision);
        tx.execute(
            "UPDATE jobs SET body=?2 WHERE id=?1",
            params![id.to_string(), encode(&job)?],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())
    }

    pub fn candidates(&self, id: Uuid) -> AppResult<Vec<Candidate>> {
        let db = self.database()?;
        let mut query = db
            .prepare("SELECT body FROM drafts WHERE project=?1 ORDER BY rowid DESC")
            .map_err(|e| e.to_string())?;
        let rows = query
            .query_map([id.to_string()], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.map(|row| decode(&row.map_err(|e| e.to_string())?))
            .collect()
    }

    fn load_candidate(db: &Connection, id: Uuid) -> AppResult<Candidate> {
        let raw: String = db
            .query_row(
                "SELECT body FROM drafts WHERE id=?1",
                [id.to_string()],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .ok_or("找不到候选稿")?;
        decode(&raw)
    }

    pub fn save_candidate(
        &self,
        id: Uuid,
        expected: Uuid,
        blocks: Vec<String>,
    ) -> AppResult<Candidate> {
        let mut candidate = Self::load_candidate(&*self.database()?, id)?;
        if candidate.revision != expected {
            return Err("候选稿版本已改变".into());
        }
        if blocks.len() != candidate.draft.blocks.len()
            || blocks
                .iter()
                .any(|text| text.trim().is_empty() || text.len() > 64 * 1024)
        {
            return Err("稿件段落为空或不完整".into());
        }
        for (block, text) in candidate.draft.blocks.iter_mut().zip(blocks) {
            block.text = text
        }
        candidate.revision = Uuid::new_v4();
        candidate.accepted = false;
        atomic_write(
            &self
                .directory(candidate.project_id)
                .join(format!("{}.json", candidate.revision)),
            encode(&candidate.draft)?.as_bytes(),
        )?;
        let mut db = self.database()?;
        let tx = db.transaction().map_err(|e| e.to_string())?;
        if Self::load_candidate(&tx, id)?.revision != expected {
            return Err("候选稿版本已改变".into());
        }
        tx.execute(
            "INSERT INTO revisions(id,project,kind,parent,source) VALUES(?1,?2,'draft',?3,?4)",
            params![
                candidate.revision.to_string(),
                candidate.project_id.to_string(),
                expected.to_string(),
                candidate.draft.source_revision.to_string()
            ],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE drafts SET body=?2 WHERE id=?1",
            params![id.to_string(), encode(&candidate)?],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(candidate)
    }

    pub fn accept_candidate(&self, id: Uuid, expected: Uuid) -> AppResult<Candidate> {
        let db = self.database()?;
        let mut candidate = Self::load_candidate(&db, id)?;
        let project = Self::load_project(&db, candidate.project_id)?;
        if candidate.revision != expected
            || project.correction.or(project.original) != Some(candidate.draft.source_revision)
        {
            return Err("候选稿或来源版本已改变，请重新核对".into());
        }
        candidate.accepted = true;
        db.execute(
            "UPDATE drafts SET body=?2 WHERE id=?1",
            params![id.to_string(), encode(&candidate)?],
        )
        .map_err(|e| e.to_string())?;
        Ok(candidate)
    }

    pub fn export_candidate(&self, id: Uuid, format: &str) -> AppResult<String> {
        let db = self.database()?;
        let candidate = Self::load_candidate(&db, id)?;
        let project = Self::load_project(&db, candidate.project_id)?;
        if !candidate.accepted
            || project.correction.or(project.original) != Some(candidate.draft.source_revision)
        {
            return Err("请先接受当前来源版本的候选稿".into());
        }
        if !matches!(format, "txt" | "md") {
            return Err("稿件支持 TXT 和 Markdown".into());
        }
        let blocks = candidate
            .draft
            .blocks
            .iter()
            .map(|block| {
                if block.added_or_inferred && !block.text.starts_with("【新增/推测】") {
                    format!("【新增/推测】{}", block.text)
                } else {
                    block.text.clone()
                }
            })
            .collect::<Vec<_>>();
        Ok(blocks.join("\n\n"))
    }

    pub fn transcript(&self, project: Uuid) -> AppResult<Transcript> {
        let current = self.project(project)?;
        let revision = current.original.ok_or("项目还没有已取回的原文")?;
        let transcript = self.read_original(project, revision)?;
        validate_transcript(&transcript, &current.input)?;
        Ok(transcript)
    }

    fn read_original(&self, id: Uuid, revision: Uuid) -> AppResult<Transcript> {
        let row: String = self
            .database()?
            .query_row(
                "SELECT body FROM jobs WHERE project=?1 AND json_extract(body,'$.document')=?2",
                params![id.to_string(), revision.to_string()],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        let job: LocalJob = decode(&row)?;
        let receipt = job
            .remote
            .and_then(|job| job.result)
            .ok_or("本地原文缺少服务回执")?;
        let path = self.directory(id).join(format!("{revision}.json"));
        verify_file(&path, receipt.bytes, &receipt.sha256)?;
        read_file(&path)
    }

    pub fn document(&self, id: Uuid, original_only: bool) -> AppResult<Document> {
        let project = self.project(id)?;
        let original = project.original.ok_or("项目还没有已取回的原文")?;
        let revision = if original_only {
            original
        } else {
            project.correction.unwrap_or(original)
        };
        self.document_at(id, revision)
    }

    pub fn revisions(&self, id: Uuid) -> AppResult<Vec<DocumentRevision>> {
        let db = self.database()?;
        let mut query = db.prepare("SELECT id,kind,parent,source FROM revisions WHERE project=?1 AND kind IN ('original','correction') ORDER BY rowid DESC")
            .map_err(|e| e.to_string())?;
        let rows = query
            .query_map([id.to_string()], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        rows.map(|row| {
            let (id, kind, parent, source) = row.map_err(|e| e.to_string())?;
            Ok(DocumentRevision {
                id: Uuid::parse_str(&id).map_err(|e| e.to_string())?,
                kind,
                parent,
                source,
            })
        })
        .collect()
    }

    pub fn checkout(&self, id: Uuid, revision: Uuid, expected: Uuid) -> AppResult<Project> {
        let document = self.document_at(id, revision)?;
        let db = self.database()?;
        let mut project = Self::load_project(&db, id)?;
        if project.correction.or(project.original) != Some(expected) {
            return Err("文稿版本已改变，请重新载入".into());
        }
        project.original = Some(document.original);
        project.correction = (document.revision != document.original).then_some(document.revision);
        db.execute(
            "UPDATE projects SET body=?2 WHERE id=?1",
            params![id.to_string(), encode(&project)?],
        )
        .map_err(|e| e.to_string())?;
        Ok(project)
    }

    fn document_at(&self, id: Uuid, revision: Uuid) -> AppResult<Document> {
        let (kind, source): (String, Option<String>) = self
            .database()?
            .query_row(
                "SELECT kind,source FROM revisions WHERE id=?1 AND project=?2",
                params![revision.to_string(), id.to_string()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|e| e.to_string())?;
        let original = match kind.as_str() {
            "original" => revision,
            "correction" => source
                .and_then(|source| Uuid::parse_str(&source).ok())
                .ok_or("校订来源已损坏")?,
            _ => return Err("找不到转写修订".into()),
        };
        let transcript = self.read_original(id, original)?;
        validate_transcript(&transcript, &self.project(id)?.input)?;

        // Walk parent chain from `revision` back to `original`, then replay forward.
        let mut chain: Vec<(Uuid, Uuid)> = Vec::new();
        {
            let db = self.database()?;
            let mut cursor = revision;
            let mut seen = HashSet::new();
            while cursor != original {
                if !seen.insert(cursor) {
                    return Err("校订版本链出现循环".into());
                }
                let parent_str: Option<String> = db
                    .query_row(
                        "SELECT parent FROM revisions WHERE id=?1 AND project=?2 AND kind='correction'",
                        params![cursor.to_string(), id.to_string()],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?
                    .ok_or("校订基准版本缺失")?;
                let parent = match parent_str {
                    Some(raw) => Uuid::parse_str(&raw).map_err(|_| "校订父版本已损坏".to_string())?,
                    None => original,
                };
                chain.push((cursor, parent));
                cursor = parent;
            }
        }
        chain.reverse();

        let mut current = Correction::from_segments(&transcript.segments);
        for (rev_id, expected_parent) in chain {
            let payload: serde_json::Value =
                read_file(&self.directory(id).join(format!("{rev_id}.json")))?;
            let timing_record: Option<TimingRecord> = self
                .database()?
                .query_row(
                    "SELECT body FROM timing_records WHERE revision=?1",
                    [rev_id.to_string()],
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .map_err(|e| e.to_string())?
                .map(|body| decode::<TimingRecord>(&body).map_err(|_| "时间变更依据已损坏".to_string()))
                .transpose()?;
            if let Some(ref record) = timing_record {
                if record.schema_version != 1
                    || record.project_id != id
                    || record.parent_revision != expected_parent
                    || record.source_revision != original
                    || record.changes.is_empty()
                {
                    return Err("时间变更依据与版本绑定不符".into());
                }
            }
            if payload["schemaVersion"].is_number() {
                let correction: Correction =
                    serde_json::from_value(payload).map_err(|e| e.to_string())?;
                correction.validate_against_baseline(
                    &transcript.segments,
                    &current,
                    transcript.duration_ms,
                    timing_record.as_ref().map(|r| r.changes.as_slice()),
                )?;
                current = correction;
            } else {
                if timing_record.is_some() {
                    return Err("旧格式校订记录不能包含时间变更依据".into());
                }
                let changes: HashMap<String, String> =
                    serde_json::from_value(payload).map_err(|e| e.to_string())?;
                for entry in &mut current.entries {
                    if let Some(text) = changes.get(&entry.id) {
                        entry.text.clone_from(text);
                    }
                }
            }
        }

        let report = self
            .database()?
            .query_row(
                "SELECT body FROM correction_reports WHERE revision=?1",
                [revision.to_string()],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .map(|body| decode(&body))
            .transpose()?;
        Ok(Document {
            report,
            revision,
            original,
            segments: current.entries.iter().filter_map(Entry::timed).collect(),
            entries: current.entries,
            review_groups: current.review_groups,
            units: if transcript.timing_quality == "unitTimed" {
                transcript.units
            } else {
                vec![]
            },
            waveform_peaks: transcript.waveform_peaks,
        })
    }

    pub fn save_correction(
        &self,
        id: Uuid,
        expected: Uuid,
        changes: HashMap<String, String>,
    ) -> AppResult<Document> {
        let document = self.document(id, false)?;
        let current_ids: HashSet<_> = document.entries.iter().map(|s| s.id.as_str()).collect();
        if changes.keys().any(|id| !current_ids.contains(id.as_str())) {
            return Err("校订包含未知字幕".into());
        }
        let mut entries = document.entries;
        for entry in &mut entries {
            if let Some(text) = changes.get(&entry.id) {
                entry.text.clone_from(text);
            }
        }
        self.commit_subtitles(
            id,
            expected,
            Correction {
                schema_version: 2,
                entries,
                review_groups: document.review_groups,
            },
            None,
            None,
            None,
            None,
        )
    }

    pub fn save_subtitle_revision(
        &self,
        id: Uuid,
        expected: Uuid,
        correction: Correction,
        timing_changes: Option<Vec<TimingChange>>,
        request_id: Option<Uuid>,
    ) -> AppResult<Document> {
        self.commit_subtitles(id, expected, correction, None, None, timing_changes, request_id)
    }

    pub fn commit_subtitles(
        &self,
        id: Uuid,
        expected: Uuid,
        correction: Correction,
        request: Option<Uuid>,
        report: Option<CorrectionReport>,
        timing_changes: Option<Vec<TimingChange>>,
        manual_request_id: Option<Uuid>,
    ) -> AppResult<Document> {
        // Automatic correction path must never grant manual timing permission.
        if (request.is_some() || report.is_some())
            && timing_changes.as_ref().is_some_and(|c| !c.is_empty())
        {
            return Err("自动校订路径不得提交手动时间变更".into());
        }

        // Idempotent retry check for manual_request_id if a timing_record already committed it.
        if let Some(req_id) = manual_request_id {
            let existing: Option<(String, String)> = {
                let db = self.database()?;
                let mut stmt = db
                    .prepare(
                        "SELECT t.revision, t.body FROM timing_records t \
                         JOIN revisions r ON r.id = t.revision \
                         WHERE r.project=?1 AND json_extract(t.body,'$.requestId')=?2",
                    )
                    .map_err(|e| e.to_string())?;
                stmt.query_row(params![id.to_string(), req_id.to_string()], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .optional()
                .map_err(|e| e.to_string())?
            };
            if let Some((rev_str, body)) = existing {
                let record: TimingRecord = decode(&body)?;
                let rev_uuid = Uuid::parse_str(&rev_str).map_err(|e| e.to_string())?;
                let saved_doc = self.document_at(id, rev_uuid)?;
                let same_content = record.parent_revision == expected
                    && record.changes == timing_changes.clone().unwrap_or_default()
                    && encode(&saved_doc.entries)? == encode(&correction.entries)?
                    && encode(&saved_doc.review_groups)? == encode(&correction.review_groups)?;
                if same_content {
                    return Ok(saved_doc);
                }
                return Err("重复的保存请求内容不一致".into());
            }
        }

        let document = self.document(id, false)?;
        if document.revision != expected {
            return Err("文稿版本已改变，请重新载入".into());
        }
        let original = self.read_original(id, document.original)?;
        let baseline = Correction {
            schema_version: 2,
            entries: document.entries.clone(),
            review_groups: document.review_groups.clone(),
        };
        let effective_changes = timing_changes.filter(|c| !c.is_empty());
        correction.validate_against_baseline(
            &original.segments,
            &baseline,
            original.duration_ms,
            effective_changes.as_deref(),
        )?;
        let previous: HashMap<_, _> = document
            .entries
            .iter()
            .map(|entry| (entry.id.as_str(), entry.text.as_str()))
            .collect();
        for (index, entry) in correction.entries.iter().enumerate() {
            if previous.get(entry.id.as_str()).copied() != Some(entry.text.as_str())
                && (entry.text.trim().is_empty() || entry.text.len() > 64 * 1024)
            {
                return Err(format!("第 {} 条字幕为空或超出长度限制", index + 1));
            }
        }
        let mut db = self.database()?;
        let tx = db.transaction().map_err(|e| e.to_string())?;
        let mut project = Self::load_project(&tx, id)?;
        if project.correction.or(project.original) != Some(expected) {
            return Err("文稿版本已改变，请重新载入".into());
        }
        let unchanged = encode(&document.entries)? == encode(&correction.entries)?
            && encode(&document.review_groups)? == encode(&correction.review_groups)?;
        let revision = if unchanged { expected } else { Uuid::new_v4() };
        if let Some(key) = request {
            let mut job = Self::load_job(&tx, key)?;
            if job.project_id != id
                || job.source_revision != Some(expected)
                || job.document.is_some()
                || job.request.operation["kind"] != "subtitleCorrect"
                || !job
                    .remote
                    .as_ref()
                    .is_some_and(|remote| remote.status == "resultReady")
            {
                return Err("校订任务已处理或来源不符".into());
            }
            job.document = Some(revision);
            tx.execute(
                "UPDATE jobs SET body=?2 WHERE id=?1",
                params![key.to_string(), encode(&job)?],
            )
            .map_err(|e| e.to_string())?;
        }
        if unchanged {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(document);
        }
        let path = self.directory(id).join(format!("{revision}.json"));
        tx.execute(
            "INSERT INTO revisions(id, project, kind, parent, source) VALUES(?1,?2,'correction',?3,?4)",
            params![
                revision.to_string(),
                id.to_string(),
                expected.to_string(),
                document.original.to_string()
            ],
        )
        .map_err(|e| e.to_string())?;
        if let Some(changes) = effective_changes {
            let record = TimingRecord {
                schema_version: 1,
                project_id: id,
                parent_revision: expected,
                source_revision: document.original,
                request_id: manual_request_id.unwrap_or_else(Uuid::new_v4),
                changes,
            };
            tx.execute(
                "INSERT INTO timing_records(revision, body) VALUES(?1,?2)",
                params![revision.to_string(), encode(&record)?],
            )
            .map_err(|e| e.to_string())?;
        }
        project.correction = Some(revision);
        tx.execute(
            "UPDATE projects SET body=?2 WHERE id=?1",
            params![id.to_string(), encode(&project)?],
        )
        .map_err(|e| e.to_string())?;
        if let Some(info) = &report {
            if info.source != expected || (info.full && !correction.review_groups.is_empty()) {
                return Err("自动校订报告与当前字幕不符".into());
            }
            tx.execute(
                "INSERT INTO correction_reports VALUES(?1,?2)",
                params![revision.to_string(), encode(info)?],
            )
            .map_err(|e| e.to_string())?;
        }
        atomic_write(&path, encode(&correction)?.as_bytes())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(Document {
            report,
            revision,
            original: document.original,
            segments: correction.entries.iter().filter_map(Entry::timed).collect(),
            entries: correction.entries,
            review_groups: correction.review_groups,
            units: document.units,
            waveform_peaks: document.waveform_peaks,
        })
    }
}

pub(crate) fn validate_transcript(transcript: &Transcript, input: &Input) -> AppResult<()> {
    if transcript.schema_version != 1
        || transcript.source_fingerprint != input.fingerprint
        || transcript.duration_ms != input.duration_ms
        || transcript.time_origin != "sourceMedia"
        || !matches!(
            transcript.timing_quality.as_str(),
            "segmentTimed" | "unitTimed"
        )
    {
        return Err("转写结果与项目或协议不一致".into());
    }
    if transcript.waveform_peaks.len() > 200
        || transcript
            .waveform_peaks
            .iter()
            .any(|peak| !(0.0..=1.0).contains(peak))
    {
        return Err("波形采样值无效".into());
    }
    let mut ids = HashSet::new();
    let mut previous_start = 0;
    for segment in &transcript.segments {
        if segment.id.is_empty()
            || !ids.insert(&segment.id)
            || segment.start_ms < previous_start
            || segment.end_ms <= segment.start_ms
            || segment.end_ms > transcript.duration_ms
            || segment.text.trim().is_empty()
        {
            return Err("转写结果含无效时间或字幕".into());
        }
        previous_start = segment.start_ms;
    }
    Ok(())
}
