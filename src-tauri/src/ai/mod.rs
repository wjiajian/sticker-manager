//! 一条本机工作线程处理批次、单张建议和测试连接；网络等待期间不占仓库锁。
pub(crate) mod settings;
use crate::{
    jobs::LibraryJobs,
    settings::{SettingsState, update},
    sync,
};
use serde::Serialize;
pub use settings::AiSettings;
use settings::KeyCache;
use std::{
    collections::VecDeque,
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use sticker_core::{
    Library,
    ai::{
        Candidate, Fields, Suggestion,
        client::{Client, Failure, Format, Probe, Request, endpoint},
        jpeg,
    },
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{Mutex as AsyncMutex, mpsc, oneshot};

const CHANGED: &str = "识别配置已更改，队列已停止";
const MOVING: &str = "正在移动仓库，请稍后重试";
const DATABASE: &str = "无法读写识别记录";
const NOT_READY: &str = "请先在偏好设置中配置并开启 AI 识别";
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    batch: String,
    automatic: bool,
    running: bool,
    cancelled: bool,
    total: usize,
    done: usize,
    captions: usize,
    names: usize,
    skipped: usize,
    failed: usize,
    message: Option<String>,
    error: Option<String>,
}
pub struct AiState {
    sender: mpsc::UnboundedSender<Task>,
    status: Mutex<VecDeque<Status>>,
    key: Mutex<KeyCache>,
    generation: AtomicU64,
}
struct Ticket {
    generation: u64,
    batch: Option<String>,
}
enum Work {
    Batch {
        ids: Vec<String>,
        automatic: bool,
        force: bool,
        sync_first: bool,
    },
    Suggest {
        id: String,
        reply: oneshot::Sender<Result<Suggestion, String>>,
    },
    Test {
        reply: oneshot::Sender<Result<Format, String>>,
    },
}
struct Task {
    ticket: Ticket,
    work: Work,
}

pub fn start(app: &AppHandle) {
    let (sender, mut receiver) = mpsc::unbounded_channel::<Task>();
    app.manage(AiState {
        sender,
        status: Mutex::default(),
        key: Mutex::default(),
        generation: AtomicU64::new(0),
    });
    let app = app.clone();
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("初始化识别工作线程");
        runtime.block_on(async {
            let gate = std::sync::Arc::new(AsyncMutex::new(()));
            let client = std::sync::Arc::new(Client::new());
            while let Some(task) = receiver.recv().await {
                let (app, gate, client) = (app.clone(), gate.clone(), client.clone());
                tokio::spawn(async move {
                    let ctx = Context {
                        app: &app,
                        ticket: &task.ticket,
                        gate: &gate,
                        client: client.as_ref(),
                    };
                    match task.work {
                        Work::Batch {
                            ids,
                            automatic,
                            force,
                            sync_first,
                        } => {
                            let result = ctx.batch(ids, automatic, force, sync_first).await;
                            ctx.report(|s| {
                                s.running = false;
                                s.message = None;
                                if let Err(error) = result
                                    && !s.cancelled
                                {
                                    s.error = Some(error)
                                }
                            });
                        }
                        Work::Suggest { id, reply } => {
                            let _ = reply.send(ctx.single(Some(&id)).await.map(|r| r.0));
                        }
                        Work::Test { reply } => {
                            let _ = reply.send(ctx.single(None).await.map(|r| r.1));
                        }
                    }
                });
            }
        })
    });
}

fn config(app: &AppHandle) -> AiSettings {
    app.state::<SettingsState>().get().ai
}
fn configured(config: &AiSettings) -> bool {
    config.options.enabled
        && !config.options.model.is_empty()
        && endpoint(&config.options.address).is_ok()
}
fn send(app: &AppHandle, generation: u64, batch: Option<String>, work: Work) -> Result<(), String> {
    app.state::<AiState>()
        .sender
        .send(Task {
            ticket: Ticket { generation, batch },
            work,
        })
        .map_err(|_| "识别线程不可用".into())
}
fn generation(app: &AppHandle) -> u64 {
    app.state::<AiState>().generation.load(Ordering::SeqCst)
}
fn statuses(app: &AppHandle, change: impl FnOnce(&mut VecDeque<Status>)) {
    let state = app.state::<AiState>();
    let mut all = state.status.lock().unwrap();
    change(&mut all);
    while all.iter().filter(|s| !s.running).count() > 10 {
        let index = all.iter().position(|s| !s.running).unwrap();
        all.remove(index);
    }
    let _ = app.emit_to("main", "ai-status-changed", &*all);
}
#[tauri::command]
pub fn ai_status(app: AppHandle) -> VecDeque<Status> {
    app.state::<AiState>().status.lock().unwrap().clone()
}
#[tauri::command]
pub fn cancel_ai(app: AppHandle, batch: String) {
    statuses(&app, |all| {
        if let Some(s) = all.iter_mut().find(|s| s.batch == batch && s.running) {
            s.cancelled = true;
        }
    });
}
fn library<T>(
    app: &AppHandle,
    op: impl FnOnce(&mut Library) -> sticker_core::Result<T>,
) -> Result<T, String> {
    op(&mut *app.state::<Mutex<Library>>().lock().map_err(|_| DATABASE)?)
        .map_err(|_| DATABASE.into())
}
fn candidates(
    app: &AppHandle,
    ids: Option<&[String]>,
    manual: bool,
    force: bool,
) -> Result<Vec<Candidate>, String> {
    let cfg = config(app);
    if !configured(&cfg) {
        return Err(NOT_READY.into());
    }
    library(app, |lib| {
        lib.ai_candidates(ids, cfg.options.fill_names, manual, force)
    })
}
#[tauri::command]
pub async fn ai_pending(app: AppHandle, ids: Option<Vec<String>>) -> Result<Vec<String>, String> {
    Ok(candidates(&app, ids.as_deref(), true, false)?
        .into_iter()
        .map(|i| i.id)
        .collect())
}
#[tauri::command]
pub async fn ai_marks(app: AppHandle, id: String) -> Result<sticker_core::ai::Marks, String> {
    library(&app, |lib| lib.ai_marks(&id))
}

fn enqueue(
    app: &AppHandle,
    ids: Option<Vec<String>>,
    automatic: bool,
    all_pending: bool,
) -> Result<Status, String> {
    let generation = generation(app);
    let mut ids = ids;
    if let Some(ids) = &mut ids {
        ids.sort();
        ids.dedup();
    }
    // 右键菜单和详情面板点名的表情强制重新识别；整库识别和自动识别跳过已处理过的。
    let force = !automatic && !all_pending;
    let picks = candidates(app, ids.as_deref(), !automatic, force)?;
    let total = ids.as_ref().map_or(picks.len(), Vec::len);
    let skipped = total - picks.len();
    let status = Status {
        batch: uuid::Uuid::new_v4().to_string(),
        running: !picks.is_empty(),
        automatic,
        total,
        done: skipped,
        skipped,
        ..Status::default()
    };
    statuses(app, |all| all.push_back(status.clone()));
    if status.running {
        send(
            app,
            generation,
            Some(status.batch.clone()),
            Work::Batch {
                ids: picks.into_iter().map(|i| i.id).collect(),
                automatic,
                force,
                sync_first: !automatic && (all_pending || total > 1),
            },
        )?;
    }
    Ok(status)
}
#[tauri::command]
pub async fn enqueue_ai(
    app: AppHandle,
    ids: Option<Vec<String>>,
    all_pending: bool,
) -> Result<Status, String> {
    let all = all_pending || ids.is_none();
    enqueue(&app, ids, false, all)
}
pub fn imported(app: &AppHandle, ids: &[String]) {
    let cfg = config(app);
    if !ids.is_empty() && configured(&cfg) && cfg.options.auto_import {
        let _ = enqueue(app, Some(ids.to_vec()), true, false);
    }
}
#[tauri::command]
pub async fn ai_suggest(app: AppHandle, id: String) -> Result<Suggestion, String> {
    let (reply, rx) = oneshot::channel();
    send(&app, generation(&app), None, Work::Suggest { id, reply })?;
    rx.await.map_err(|_| "识别线程不可用")?
}
#[tauri::command]
pub async fn test_ai(app: AppHandle) -> Result<Format, String> {
    let (reply, rx) = oneshot::channel();
    send(&app, generation(&app), None, Work::Test { reply })?;
    rx.await.map_err(|_| "识别线程不可用")?
}
#[tauri::command]
pub async fn undo_ai(app: AppHandle, batch: String) -> Result<usize, String> {
    let count = app
        .state::<LibraryJobs>()
        .stationary(|| library(&app, |lib| lib.undo_ai(&batch)))
        .ok_or(MOVING)??;
    if count > 0 {
        changed(&app);
    }
    Ok(count)
}
fn changed(app: &AppHandle) {
    crate::commands::notify_library_changed(app);
    sync::local_changed(app);
}
struct Context<'a> {
    app: &'a AppHandle,
    ticket: &'a Ticket,
    gate: &'a AsyncMutex<()>,
    client: &'a Result<Client, Failure>,
}
impl Context<'_> {
    fn report(&self, f: impl FnOnce(&mut Status)) {
        statuses(self.app, |all| {
            if let Some(s) = all
                .iter_mut()
                .find(|s| Some(&s.batch) == self.ticket.batch.as_ref())
            {
                f(s);
            }
        })
    }
    fn check(&self) -> Result<(), String> {
        if generation(self.app) != self.ticket.generation {
            return Err(CHANGED.into());
        }
        if let Some(id) = &self.ticket.batch
            && self
                .app
                .state::<AiState>()
                .status
                .lock()
                .unwrap()
                .iter()
                .any(|s| s.batch == *id && s.cancelled)
        {
            return Err(Failure::Cancelled.message().into());
        }
        Ok(())
    }
    fn pause_reason(&self, automatic: bool) -> Option<&'static str> {
        if self.app.state::<LibraryJobs>().moving() {
            Some("移动仓库期间暂停")
        } else if automatic && config(self.app).options.pause_on_metered && sync::metered(self.app)
        {
            Some("按流量计费，自动识别已暂停")
        } else {
            None
        }
    }
    async fn ready(&self, automatic: bool) -> Result<(), String> {
        let mut paused = false;
        loop {
            self.check()?;
            if automatic && !config(self.app).options.auto_import {
                return Err("导入后自动识别已关闭".into());
            }
            let msg = self.pause_reason(automatic);
            if msg.is_none() {
                if paused {
                    self.report(|s| s.message = None);
                }
                return Ok(());
            }
            if !paused {
                self.report(|s| s.message = msg.map(String::from));
                paused = true;
            }
            tick().await;
        }
    }
    async fn turn(&self, automatic: bool) -> Result<tokio::sync::MutexGuard<'_, ()>, String> {
        loop {
            self.ready(automatic).await?;
            let mut lock = std::pin::pin!(self.gate.lock());
            let guard = loop {
                self.check()?;
                if let Ok(guard) = tokio::time::timeout(Duration::from_millis(100), &mut lock).await
                {
                    break guard;
                }
            };
            self.check()?;
            if self.pause_reason(automatic).is_none() {
                return Ok(guard);
            }
        }
    }
    async fn recognize(
        &self,
        bytes: &[u8],
        test: bool,
        automatic: bool,
        retries: u32,
        attempts: &mut u32,
    ) -> Result<(Suggestion, Format), Failure> {
        let state = self.app.state::<AiState>();
        let (cfg, key) = {
            let mut cache = state.key.lock().unwrap();
            let cfg = config(self.app);
            if !configured(&cfg) {
                return Err(Failure::Address);
            }
            let key = cache
                .read(self.app, &cfg.options.address)
                .map_err(|_| Failure::Auth)?;
            (cfg, key)
        };
        let mut probe = if test {
            Probe::default()
        } else {
            cfg.probe.clone()
        };
        let client = self.client.as_ref().map_err(|e| *e)?;
        let req = Request {
            address: &cfg.options.address,
            model: &cfg.options.model,
            format: cfg.options.format,
            key: &key,
            jpeg: bytes,
        };
        let result = {
            let mut future =
                std::pin::pin!(client.recognize(req, &mut probe, retries, attempts, || {
                    self.check().map_err(|_| Failure::Cancelled)?;
                    if self.pause_reason(automatic).is_some() {
                        Err(Failure::Paused)
                    } else {
                        Ok(())
                    }
                }));
            loop {
                if self.check().is_err() {
                    return Err(Failure::Cancelled);
                }
                if let Ok(r) = tokio::time::timeout(Duration::from_millis(100), &mut future).await {
                    break r;
                }
            }
        };
        self.ready(false).await.map_err(|_| Failure::Cancelled)?;
        if cfg.probe != probe {
            update(self.app, |s| {
                if s.ai.options == cfg.options {
                    s.ai.probe = probe.clone();
                }
            })
            .map_err(|_| Failure::Request)?;
        }
        result.map(|s| (s, probe.format.unwrap_or(Format::Responses)))
    }
    fn stop_for_auth(&self, error: Failure) {
        if !matches!(error, Failure::Auth | Failure::Forbidden) {
            return;
        }
        let state = self.app.state::<AiState>();
        if state
            .generation
            .compare_exchange(
                self.ticket.generation,
                self.ticket.generation + 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_ok()
        {
            statuses(self.app, |all| {
                for s in all
                    .iter_mut()
                    .filter(|s| s.running && Some(&s.batch) != self.ticket.batch.as_ref())
                {
                    s.cancelled = true;
                    s.error = Some(error.message().into());
                }
            });
        }
    }
    async fn single(&self, id: Option<&str>) -> Result<(Suggestion, Format), String> {
        self.ready(false).await?;
        if !configured(&config(self.app)) {
            return Err(NOT_READY.into());
        }
        let image = if let Some(id) = id {
            library(self.app, |lib| lib.sticker_for_use(id)?.read_image())
                .map_err(|_| "无法读取表情原图")?
        } else {
            test_image()
        };
        let bytes = jpeg(image).map_err(|_| "无法转换图片")?;
        let mut retries = 3;
        let (s, format) = loop {
            let _turn = self.turn(false).await?;
            let mut attempts = 1;
            match self
                .recognize(&bytes, id.is_none(), false, retries, &mut attempts)
                .await
            {
                Ok(value) => break value,
                Err(Failure::Paused) => {
                    retries = retries.saturating_sub(attempts - 1);
                }
                Err(error) => {
                    self.stop_for_auth(error);
                    return Err(error.message().into());
                }
            }
        };
        if id.is_none() && !s.text.trim().eq_ignore_ascii_case("OK") {
            return Err("模型未读出测试图片中的文字".into());
        }
        Ok((s, format))
    }
    async fn batch(
        &self,
        ids: Vec<String>,
        automatic: bool,
        force: bool,
        sync_first: bool,
    ) -> Result<(), String> {
        self.ready(automatic).await?;
        if sync_first && let Some(ticket) = sync::before_ai_batch(self.app)? {
            self.report(|s| s.message = Some("正在同步，完成后开始识别".into()));
            while !sync::ai_round_finished(self.app, ticket)? {
                self.check()?;
                tick().await;
            }
            self.report(|s| s.message = None);
        }
        for id in ids {
            self.process_item(id, automatic, force).await?;
        }
        Ok(())
    }
    async fn process_item(&self, id: String, automatic: bool, force: bool) -> Result<(), String> {
        let batch = self.ticket.batch.as_deref().expect("批次编号");
        let mut earlier_attempts = 0;
        loop {
            let _turn = self.turn(automatic).await?;
            let picks = candidates(self.app, Some(std::slice::from_ref(&id)), !automatic, force)?;
            let Some(item) = picks.into_iter().next() else {
                self.report(|s| {
                    s.done += 1;
                    s.skipped += 1;
                });
                return Ok(());
            };
            let image = library(self.app, |lib| lib.sticker_for_use(&id)?.read_image());
            let bytes = image.ok().and_then(|image| jpeg(image).ok());
            let remaining = 3u32
                .saturating_sub(if automatic { item.failures } else { 0 })
                .saturating_sub(earlier_attempts);
            let mut attempts = 1;
            let result = match bytes {
                Some(bytes) => self
                    .recognize(&bytes, false, automatic, remaining, &mut attempts)
                    .await
                    .map(|r| r.0),
                None => Err(Failure::Picture),
            };
            if result == Err(Failure::Paused) {
                earlier_attempts += attempts - 1;
                continue;
            }
            let fields = loop {
                self.ready(false).await?;
                if let Some(saved) = self.app.state::<LibraryJobs>().stationary(|| {
                    self.check()?;
                    match &result {
                        Ok(s) => library(self.app, |lib| lib.apply_ai(&item, s, batch)),
                        Err(e) => library(self.app, |lib| {
                            lib.ai_failed(&item, batch, e.message(), earlier_attempts + attempts)
                        })
                        .map(|_| Fields::default()),
                    }
                }) {
                    break saved?;
                }
                tick().await;
            };
            if fields.name || fields.caption {
                changed(self.app);
            }
            self.report(|s| {
                s.done += 1;
                s.names += usize::from(fields.name);
                s.captions += usize::from(fields.caption);
                if let Err(error) = result {
                    s.failed += 1;
                    s.error = Some(error.message().into());
                } else if !fields.name && !fields.caption {
                    s.skipped += 1;
                }
            });
            if let Err(error @ (Failure::Auth | Failure::Forbidden)) = result {
                self.stop_for_auth(error);
                return Err(error.message().into());
            }
            return Ok(());
        }
    }
}
async fn tick() {
    tokio::time::sleep(Duration::from_millis(100)).await;
}

// 测试图只有大号 OK 两个字母，提示词不泄露预期答案。
fn test_image() -> image::DynamicImage {
    let rows = [
        ".###..#...#",
        "#...#.#..#.",
        "#...#.#.#..",
        "#...#.##...",
        "#...#.#.#..",
        "#...#.#..#.",
        ".###..#...#",
    ];
    image::DynamicImage::ImageRgb8(image::RgbImage::from_fn(120, 88, |x, y| {
        let col = (x / 8) as usize;
        let row = (y / 8) as usize;
        let ink = row >= 2
            && col >= 2
            && rows.get(row - 2).and_then(|s| s.as_bytes().get(col - 2)) == Some(&b'#');
        image::Rgb([if ink { 0 } else { 255 }; 3])
    }))
}
