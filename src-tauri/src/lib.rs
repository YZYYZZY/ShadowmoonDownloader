/* Shadowmoon Downloader · Rust 后端
 * 多连接分片下载 + 断点续传。
 *
 * 思路：HEAD 式探测拿到总大小后，把文件切成固定大小的分片（默认 4 MiB），
 * 每个工作线程独立发 `Range` 请求、独立 seek 写盘，谁空谁取下一片。
 * 已完成的分片索引写进 `<文件>.smdl`，重开时只补没下完的部分。
 */

use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, State, Window};

const EVT: &str = "dl:progress";
/// 分片大小区间：太小调度开销大，太大负载不均
const MIN_CHUNK: u64 = 256 * 1024;
const MAX_CHUNK: u64 = 16 * 1024 * 1024;
/// 智能模式的连接上限
const MAX_CONNS: u32 = 128;
/// 智能模式的起点：先用 4 连探路，再按收益翻倍
const SMART_START: u32 = 4;

/// 分片大小自适应：按「每个连接 4 片」估算，再夹到 [256KB, 16MB]。
fn chunk_size_for(total: u64, conns: u32) -> u64 {
    if total == 0 {
        return MIN_CHUNK;
    }
    let target = (conns.max(1) as u64) * 4;
    (total / target).clamp(MIN_CHUNK, MAX_CHUNK)
}

/* ================= 窗口控制 ================= */

#[tauri::command]
fn win_minimize(window: Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn win_toggle_maximize(window: Window) -> Result<bool, String> {
    let maximized = window.is_maximized().map_err(|e| e.to_string())?;
    if maximized {
        window.unmaximize().map_err(|e| e.to_string())?;
        Ok(false)
    } else {
        window.maximize().map_err(|e| e.to_string())?;
        Ok(true)
    }
}

#[tauri::command]
fn win_close(window: Window) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}
/// 主动开始拖动。
///
/// 为什么不让前端靠 `data-tauri-drag-region`：Tauri v2 只认「点中的那个元素本身」，
/// 顶栏 brand 里盖着 <i> 和 <small>，点上去 target 是子元素，属性就不生效了。
#[tauri::command]
fn win_start_drag(window: Window) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}


/* ================= 共享偏好 ================= */

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(default)]
struct Prefs {
    theme: String,
    locale: String,
}

impl Default for Prefs {
    fn default() -> Self {
        Self { theme: "dark".into(), locale: "zh".into() }
    }
}

fn prefs_path() -> PathBuf {
    let base = std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".into());
    PathBuf::from(base).join("Shadowmoon").join("prefs.json")
}

#[tauri::command]
fn prefs_get() -> Option<Prefs> {
    let text = fs::read_to_string(prefs_path()).ok()?;
    serde_json::from_str::<Prefs>(text.trim_start_matches('\u{feff}')).ok()
}

#[tauri::command]
fn prefs_set(prefs: Prefs) -> Result<(), String> {
    let normalized = Prefs {
        theme: match prefs.theme.as_str() {
            "light" | "system" => prefs.theme.clone(),
            _ => "dark".into(),
        },
        locale: if prefs.locale == "en" { "en".into() } else { "zh".into() },
    };
    let path = prefs_path();
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(&normalized).map_err(|e| e.to_string())?;
    fs::write(path, text).map_err(|e| e.to_string())
}

/* ================= 探测 ================= */

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(12))
        .timeout_read(Duration::from_secs(30))
        .user_agent("Shadowmoon/0.1 (+downloader)")
        .build()
}

/// `bytes 0-0/1234567` → 1234567
fn total_of_content_range(header: &str) -> Option<u64> {
    let total = header.rsplit('/').next()?.trim();
    if total == "*" {
        return None;
    }
    total.parse().ok()
}

/// 从 Content-Disposition 或 URL 末段取文件名。
fn pick_name(url: &str, disposition: Option<&str>) -> String {
    if let Some(cd) = disposition {
        let lower = cd.to_ascii_lowercase();
        // filename*=UTF-8''name 优先
        if let Some(i) = lower.find("filename*=") {
            let rest = &cd[i + 10..];
            if let Some(v) = rest.split("''").nth(1) {
                let v = v.split(';').next().unwrap_or("").trim().trim_matches('"');
                let decoded = percent_decode(v);
                if !decoded.is_empty() {
                    return sanitize_name(&decoded);
                }
            }
        }
        if let Some(i) = lower.find("filename=") {
            let v = cd[i + 9..].split(';').next().unwrap_or("").trim().trim_matches('"');
            if !v.is_empty() {
                return sanitize_name(v);
            }
        }
    }

    let last = url_basename(url).unwrap_or("download.bin");
    let decoded = percent_decode(last);
    let name = sanitize_name(&decoded);
    if name.is_empty() {
        "download.bin".into()
    } else {
        name
    }
}

/// URL 里最后一段路径（不含域名）。`https://a.com/` → None。
fn url_basename(url: &str) -> Option<&str> {
    let after_scheme = url.split("://").nth(1).unwrap_or(url);
    let path = after_scheme.split(['?', '#']).next().unwrap_or(after_scheme);
    let (_host, rest) = path.split_once('/')?;
    rest.rsplit('/').find(|s| !s.is_empty())
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
            if let Ok(b) = u8::from_str_radix(hex, 16) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

/// 去掉路径分隔符与控制字符，避免被文件名带出目录。
fn sanitize_name(name: &str) -> String {
    name.replace(['/', '\\', ':', '*', '?', '"', '<', '>', '|'], "_")
        .trim()
        .trim_matches('.')
        .to_string()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Probe {
    name: String,
    size: u64,
    ranges: bool,
    url: String,
    /// 按扩展名归类的目录名（video / music / doc / archive / app / image / other）
    category: String,
}

fn probe_url(url: &str) -> Result<Probe, String> {
    let resp = agent()
        .get(url)
        .set("Range", "bytes=0-0")
        .call()
        .map_err(|e| match e {
            ureq::Error::Status(code, _) => format!("服务器返回 {code}"),
            other => format!("请求失败：{other}"),
        })?;
    let status = resp.status();
    let cd = resp.header("Content-Disposition").map(|s| s.to_string());
    let final_url = resp.get_url().to_string();

    let (size, ranges) = if status == 206 {
        let total = resp
            .header("Content-Range")
            .and_then(total_of_content_range)
            .ok_or_else(|| "服务器没有返回文件大小".to_string())?;
        (total, true)
    } else {
        let len = resp
            .header("Content-Length")
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(0);
        (len, false)
    };

    let name = pick_name(&final_url, cd.as_deref());
    Ok(Probe {
        category: category_of(&name).to_string(),
        name,
        size,
        ranges,
        url: final_url,
    })
}

/// 按扩展名归类，用于自动分目录（IDM 的「分类保存」）。
fn category_of(name: &str) -> &'static str {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "mp4" | "mkv" | "avi" | "mov" | "wmv" | "flv" | "webm" | "ts" | "m4v" | "rmvb" => "video",
        "mp3" | "flac" | "wav" | "aac" | "m4a" | "ogg" | "opus" => "music",
        "pdf" | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "txt" | "md" | "epub" | "csv" => "doc",
        "zip" | "rar" | "7z" | "tar" | "gz" | "xz" | "bz2" | "iso" => "archive",
        "exe" | "msi" | "apk" | "dmg" | "pkg" | "deb" | "rpm" => "app",
        "jpg" | "jpeg" | "png" | "gif" | "webp" | "bmp" | "svg" | "avif" => "image",
        _ => "other",
    }
}

/// 全局限速器：所有任务共享同一份令牌桶（0 表示不限速）。
struct Limiter {
    bps: AtomicU64,
    tokens: Mutex<(Instant, f64)>,
}

impl Default for Limiter {
    fn default() -> Self {
        Self { bps: AtomicU64::new(0), tokens: Mutex::new((Instant::now(), 0.0)) }
    }
}

impl Limiter {
    fn set(&self, bps: u64) {
        self.bps.store(bps, Ordering::Relaxed);
    }

    fn limit(&self) -> u64 {
        self.bps.load(Ordering::Relaxed)
    }

    /// 领 n 个字节的配额，不够就睡到够。
    fn acquire(&self, bytes: u64) {
        let bps = self.bps.load(Ordering::Relaxed);
        if bps == 0 || bytes == 0 {
            return;
        }
        let Ok(mut guard) = self.tokens.lock() else { return };
        let now = Instant::now();
        let (last, mut tokens) = *guard;
        // 桶容量 = 1 秒的量，允许短暂突发
        tokens = (tokens + now.duration_since(last).as_secs_f64() * bps as f64).min(bps as f64);
        let need = bytes as f64;
        if tokens < need {
            let wait = (need - tokens) / bps as f64;
            std::thread::sleep(Duration::from_secs_f64(wait.min(1.0)));
            tokens = 0.0;
        } else {
            tokens -= need;
        }
        *guard = (Instant::now(), tokens);
    }
}

#[tauri::command]
fn dl_probe(url: String) -> Result<Probe, String> {
    let url = url.trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("只支持 http / https 链接".into());
    }
    probe_url(&url)
}

/// 默认落盘目录：`%USERPROFILE%\Downloads\Shadowmoon`
fn downloads_dir() -> PathBuf {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join("Downloads").join("Shadowmoon")
}

#[tauri::command]
fn default_dir() -> String {
    downloads_dir().to_string_lossy().to_string()
}

/* ================= 任务控制 ================= */

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Progress {
    id: String,
    done: u64,
    total: u64,
    /// 字节/秒；暂停或结束时为 0
    speed: u64,
    conns: u32,
    /// 每片字节数
    chunk_bytes: u64,
    /// 分片状态数组（0/1/2）；分片过多时为空，避免事件过大
    chunks: Vec<u8>,
    status: String,
    message: String,
}

struct Ctl {
    pause: AtomicBool,
    cancel: AtomicBool,
    done: AtomicU64,
    total: AtomicU64,
    conns: AtomicU64,
    /// 当前真正在下载的线程数（智能模式下会动态变化）
    active: AtomicU32,
    /// 本次任务的分片大小
    chunk: AtomicU64,
    chunks_done: Mutex<Vec<u32>>,
    /// 每个分片的状态：0 待下 / 1 下载中 / 2 已完成
    chunk_state: Mutex<Vec<u8>>,
    /// (上次上报时间, 上次上报的字节数)
    tick: Mutex<(Instant, u64)>,
}

impl Default for Ctl {
    fn default() -> Self {
        Self {
            pause: AtomicBool::new(false),
            cancel: AtomicBool::new(false),
            done: AtomicU64::new(0),
            total: AtomicU64::new(0),
            conns: AtomicU64::new(1),
            active: AtomicU32::new(1),
            chunk: AtomicU64::new(MIN_CHUNK),
            chunks_done: Mutex::new(Vec::new()),
            chunk_state: Mutex::new(Vec::new()),
            tick: Mutex::new((Instant::now() - Duration::from_secs(5), 0)),
        }
    }
}

struct DlState {
    tasks: Mutex<HashMap<String, Arc<Ctl>>>,
    limiter: Arc<Limiter>,
}

impl Default for DlState {
    fn default() -> Self {
        Self { tasks: Mutex::new(HashMap::new()), limiter: Arc::new(Limiter::default()) }
    }
}

fn emit(ctl: &Ctl, app: &AppHandle, id: &str, status: &str, message: &str) {
    let done = ctl.done.load(Ordering::Relaxed);
    let total = ctl.total.load(Ordering::Relaxed);
    let conns = ctl.active.load(Ordering::Relaxed);
    let chunk_bytes = ctl.chunk.load(Ordering::Relaxed);
    let chunks = ctl
        .chunk_state
        .lock()
        .map(|g| if g.len() <= 4096 { g.clone() } else { Vec::new() })
        .unwrap_or_default();

    // 下载中按 150ms 节流；状态变化（暂停/完成/失败）必须立刻上报
    let mut speed = 0u64;
    if let Ok(mut guard) = ctl.tick.lock() {
        let now = Instant::now();
        let (last, last_done) = *guard;
        let dt = now.duration_since(last).as_secs_f64();
        if status == "running" && dt < 0.15 {
            return;
        }
        speed = if dt > 0.0 {
            (done.saturating_sub(last_done) as f64 / dt) as u64
        } else {
            0
        };
        *guard = (now, done);
    }

    let _ = app.emit(
        EVT,
        Progress {
            id: id.to_string(),
            done,
            total,
            speed,
            conns,
            chunk_bytes,
            chunks: chunks.clone(),
            status: status.to_string(),
            message: message.to_string(),
        },
    );
}

#[derive(Serialize, Deserialize, Default)]
struct Meta {
    url: String,
    total: u64,
    chunk: u64,
    done: Vec<u32>,
}

fn meta_path(dest: &Path) -> PathBuf {
    let mut p = dest.as_os_str().to_os_string();
    p.push(".smdl");
    PathBuf::from(p)
}

fn load_meta(dest: &Path, url: &str, total: u64) -> Option<Meta> {
    let text = fs::read_to_string(meta_path(dest)).ok()?;
    let meta: Meta = serde_json::from_str(&text).ok()?;
    // URL、总大小、分片尺寸三者一致才敢续传，否则分片映射会错位
    if meta.url == url && meta.total == total && meta.chunk >= MIN_CHUNK && meta.chunk <= MAX_CHUNK {
        Some(meta)
    } else {
        None
    }
}

/// 记录已完成分片；分片尺寸随任务走，续传时沿用。
fn save_meta(dest: &Path, url: &str, total: u64, chunk: u64, done: &[u32]) {
    let meta = Meta { url: url.to_string(), total, chunk, done: done.to_vec() };
    if let Ok(text) = serde_json::to_string(&meta) {
        let _ = fs::write(meta_path(dest), text);
    }
}

/// 目标重名时加 (2)(3)…
fn unique_file(path: &Path) -> PathBuf {
    if !path.exists() {
        return path.to_path_buf();
    }
    let stem = path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let ext = path.extension().map(|s| s.to_string_lossy().to_string());
    for i in 2..9999 {
        let name = match &ext {
            Some(e) => format!("{stem} ({i}).{e}"),
            None => format!("{stem} ({i})"),
        };
        let p = path.with_file_name(name);
        if !p.exists() {
            return p;
        }
    }
    path.to_path_buf()
}

fn range_of(index: u32, chunk: u64, total: u64) -> (u64, u64) {
    let start = index as u64 * chunk;
    let end = (start + chunk).min(total) - 1;
    (start, end)
}

fn chunk_count(total: u64, chunk: u64) -> u32 {
    if total == 0 {
        return 1;
    }
    ((total + chunk - 1) / chunk).min(u32::MAX as u64) as u32
}

/* ================= 下载 ================= */

#[allow(clippy::too_many_arguments)]
fn run_task(
    app: AppHandle,
    ctl: Arc<Ctl>,
    limiter: Arc<Limiter>,
    id: String,
    url: String,
    dest: PathBuf,
    total: u64,
    ranges: bool,
    max_conns: u32,
    smart: bool,
) {
    ctl.total.store(total, Ordering::Relaxed);

    // 续传沿用旧分片尺寸；新任务按目标并发自适应
    let meta = load_meta(&dest, &url, total);
    let chunk = meta
        .as_ref()
        .map(|m| m.chunk)
        .unwrap_or_else(|| chunk_size_for(total, max_conns));
    ctl.chunk.store(chunk, Ordering::Relaxed);
    let chunks = chunk_count(total, chunk);

    let mut done_list: Vec<u32> = Vec::new();
    let mut already = 0u64;
    if let Some(meta) = &meta {
        for &i in &meta.done {
            if i < chunks {
                let (s, e) = range_of(i, chunk, total);
                already += e - s + 1;
                done_list.push(i);
            }
        }
    }
    done_list.sort_unstable();
    ctl.done.store(already, Ordering::Relaxed);
    if let Ok(mut g) = ctl.chunks_done.lock() {
        *g = done_list.clone();
    }
    let mut states = vec![0u8; chunks as usize];
    for &i in &done_list {
        if let Some(slot) = states.get_mut(i as usize) {
            *slot = 2;
        }
    }
    if let Ok(mut g) = ctl.chunk_state.lock() {
        *g = states;
    }

    // 预分配文件（失败不影响下载，只是少一层优化）
    match OpenOptions::new().create(true).write(true).open(&dest) {
        Ok(f) => {
            if total > 0 {
                let _ = f.set_len(total);
            }
        }
        Err(e) => {
            emit(&ctl, &app, &id, "failed", &format!("无法创建文件：{e}"));
            return;
        }
    }

    let workers = max_conns.clamp(1, MAX_CONNS).min(chunks.max(1));
    let start_active = if smart { SMART_START.min(workers) } else { workers };
    ctl.conns.store(workers as u64, Ordering::Relaxed);
    ctl.active.store(start_active, Ordering::Relaxed);
    emit(&ctl, &app, &id, "running", "");

    if !ranges {
        // 服务器不支持 Range：单连接顺序写
        ctl.conns.store(1, Ordering::Relaxed);
        ctl.active.store(1, Ordering::Relaxed);
        let result = stream_whole(&app, &ctl, &limiter, &id, &url, &dest, total);
        if let Err(e) = result {
            if ctl.cancel.load(Ordering::Relaxed) {
                let _ = fs::remove_file(&dest);
                let _ = fs::remove_file(meta_path(&dest));
                emit(&ctl, &app, &id, "canceled", "");
            } else if ctl.pause.load(Ordering::Relaxed) {
                // 单连接模式没有分片元数据，暂停后只能从头再下
                emit(&ctl, &app, &id, "paused", "");
            } else {
                emit(&ctl, &app, &id, "failed", &e);
            }
            return;
        }
        let _ = fs::remove_file(meta_path(&dest));
        emit(&ctl, &app, &id, "done", "");
        return;
    }

    let next = Arc::new(AtomicU64::new(0));
    let done_set: Arc<Mutex<Vec<u32>>> = Arc::new(Mutex::new(done_list));
    let mut errors: Vec<String> = Vec::new();

    std::thread::scope(|scope| {
        let mut handles = Vec::new();

        // 智能控制器：每 1.5s 采样一次，速度有 15% 以上增益就翻倍连接数
        if smart && workers > start_active {
            let app = app.clone();
            let ctl = ctl.clone();
            let id = id.clone();
            handles.push(scope.spawn(move || {
                controller(&app, &ctl, &id, workers);
            }));
        }

        for my in 0..workers {
            let app = app.clone();
            let ctl = ctl.clone();
            let id = id.clone();
            let url = url.clone();
            let dest = dest.clone();
            let next = next.clone();
            let done_set = done_set.clone();
            let limiter = limiter.clone();
            handles.push(scope.spawn(move || {
                worker(&app, &ctl, &limiter, &id, &url, &dest, total, chunk, chunks, &next, &done_set, my);
            }));
        }
        for h in handles {
            if let Err(e) = h.join() {
                errors.push(format!("线程异常：{e:?}"));
            }
        }
    });

    let done_now = ctl.done.load(Ordering::Relaxed);
    if total > 0 && done_now < total {
        // 没下完：保留 .smdl 以便续传
        let list = done_set.lock().map(|g| g.clone()).unwrap_or_default();
        save_meta(&dest, &url, total, chunk, &list);
        if ctl.pause.load(Ordering::Relaxed) {
            emit(&ctl, &app, &id, "paused", "");
        } else {
            let msg = errors.first().cloned().unwrap_or_else(|| "连接中断".into());
            emit(&ctl, &app, &id, "failed", &msg);
        }
        return;
    }

    let _ = fs::remove_file(meta_path(&dest));
    emit(&ctl, &app, &id, "done", "");
}

impl Ctl {
    fn mark_chunk(&self, index: u32, state: u8) {
        if let Ok(mut g) = self.chunk_state.lock() {
            if let Some(slot) = g.get_mut(index as usize) {
                *slot = state;
            }
        }
    }
}

/// 下载一个字节区间并写入文件（不负责记账）。`stop` 返回 true 时立即中断。
#[allow(clippy::too_many_arguments)]
fn fetch_range(
    agent: &ureq::Agent,
    url: &str,
    file: &mut std::fs::File,
    start: u64,
    end: u64,
    limiter: &Limiter,
    stop: &dyn Fn() -> bool,
    mut on_bytes: impl FnMut(u64),
) -> Result<u64, String> {
    let resp = agent
        .get(url)
        .set("Range", &format!("bytes={start}-{end}"))
        .call()
        .map_err(|e| format!("请求失败：{e}"))?;
    file.seek(SeekFrom::Start(start)).map_err(|e| format!("定位失败：{e}"))?;

    let mut reader = resp.into_reader();
    let mut buf = vec![0u8; 256 * 1024];
    let mut written = 0u64;
    loop {
        if stop() {
            return Err("已停止".into());
        }
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                file.write_all(&buf[..n]).map_err(|e| format!("写入失败：{e}"))?;
                written += n as u64;
                limiter.acquire(n as u64);
                on_bytes(n as u64);
            }
            Err(e) => return Err(format!("读取失败：{e}")),
        }
    }
    Ok(written)
}

/// 智能扩容规则（纯函数，便于测试）：
/// 速率比历史最好值高出 15% 才翻倍，否则停在拐点。
fn grow_active(active: u32, max_conns: u32, rate: f64, best: f64) -> (u32, f64) {
    let next = if best > 0.0 && rate > best * 1.15 && active < max_conns {
        (active * 2).min(max_conns)
    } else {
        active
    };
    (next, best.max(rate))
}

/// 智能控制器：先用少量连接探路，速度还能涨就继续翻倍，涨不动就停在拐点。
fn controller(app: &AppHandle, ctl: &Arc<Ctl>, id: &str, max_conns: u32) {
    let mut best: f64 = 0.0;
    let mut last_done = ctl.done.load(Ordering::Relaxed);
    let mut last = Instant::now();

    loop {
        std::thread::sleep(Duration::from_millis(1500));
        if ctl.pause.load(Ordering::Relaxed) || ctl.cancel.load(Ordering::Relaxed) {
            return;
        }
        let done = ctl.done.load(Ordering::Relaxed);
        if done >= ctl.total.load(Ordering::Relaxed) {
            return;
        }
        let now = Instant::now();
        let dt = now.duration_since(last).as_secs_f64().max(0.001);
        let rate = done.saturating_sub(last_done) as f64 / dt;
        last = now;
        last_done = done;

        let active = ctl.active.load(Ordering::Relaxed);
        let (next, next_best) = grow_active(active, max_conns, rate, best);
        if next != active {
            ctl.active.store(next, Ordering::Relaxed);
            emit(ctl, app, id, "running", "");
        }
        best = next_best;
    }
}

#[allow(clippy::too_many_arguments)]
fn worker(
    app: &AppHandle,
    ctl: &Arc<Ctl>,
    limiter: &Limiter,
    id: &str,
    url: &str,
    dest: &Path,
    total: u64,
    chunk: u64,
    chunks: u32,
    next: &AtomicU64,
    done_set: &Arc<Mutex<Vec<u32>>>,
    my: u32,
) {
    let mut file = match OpenOptions::new().write(true).open(dest) {
        Ok(f) => f,
        Err(e) => {
            emit(ctl, app, id, "failed", &format!("无法写入：{e}"));
            ctl.cancel.store(true, Ordering::Relaxed);
            return;
        }
    };
    let agent = agent();

    loop {
        if ctl.pause.load(Ordering::Relaxed) || ctl.cancel.load(Ordering::Relaxed) {
            return;
        }

        // 智能模式下超出当前名额的线程在此等待；分片被取完就直接退出
        while my >= ctl.active.load(Ordering::Relaxed) {
            if ctl.pause.load(Ordering::Relaxed) || ctl.cancel.load(Ordering::Relaxed) {
                return;
            }
            if next.load(Ordering::Relaxed) >= chunks as u64 {
                return;
            }
            std::thread::sleep(Duration::from_millis(15));
        }

        let index = next.fetch_add(1, Ordering::Relaxed);
        if index >= chunks as u64 {
            return;
        }
        let index = index as u32;

        // 已下过的分片直接跳过
        if done_set.lock().map(|g| g.contains(&index)).unwrap_or(false) {
            continue;
        }

        let (start, end) = range_of(index, chunk, total);
        ctl.mark_chunk(index, 1);
        emit(ctl, app, id, "running", "");

        let result = fetch_range(
            &agent,
            url,
            &mut file,
            start,
            end,
            limiter,
            &|| ctl.pause.load(Ordering::Relaxed) || ctl.cancel.load(Ordering::Relaxed),
            |n| {
                ctl.done.fetch_add(n, Ordering::Relaxed);
                emit(ctl, app, id, "running", "");
            },
        );

        match result {
            Ok(written) => {
                if written > 0 {
                    ctl.mark_chunk(index, 2);
                    if let Ok(mut g) = done_set.lock() {
                        g.push(index);
                    }
                    if let Ok(mut g) = ctl.chunks_done.lock() {
                        g.push(index);
                    }
                    let list = done_set.lock().map(|g| g.clone()).unwrap_or_default();
                    save_meta(dest, url, total, chunk, &list);
                } else {
                    ctl.mark_chunk(index, 0);
                }
            }
            Err(e) => {
                ctl.mark_chunk(index, 0);
                if ctl.pause.load(Ordering::Relaxed) || ctl.cancel.load(Ordering::Relaxed) {
                    return;
                }
                emit(ctl, app, id, "failed", &format!("分片 {index} {e}"));
                return;
            }
        }
    }
}

fn stream_whole(
    app: &AppHandle,
    ctl: &Arc<Ctl>,
    limiter: &Limiter,
    id: &str,
    url: &str,
    dest: &Path,
    total: u64,
) -> Result<(), String> {
    let resp = agent().get(url).call().map_err(|e| format!("请求失败：{e}"))?;
    let mut reader = resp.into_reader();
    let mut file = OpenOptions::new().write(true).open(dest).map_err(|e| e.to_string())?;
    file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    ctl.done.store(0, Ordering::Relaxed);
    ctl.total.store(total, Ordering::Relaxed);

    let mut buf = vec![0u8; 256 * 1024];
    loop {
        if ctl.pause.load(Ordering::Relaxed) || ctl.cancel.load(Ordering::Relaxed) {
            return Err("已停止".into());
        }
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                file.write_all(&buf[..n]).map_err(|e| format!("写入失败：{e}"))?;
                ctl.done.fetch_add(n as u64, Ordering::Relaxed);
                limiter.acquire(n as u64);
                emit(ctl, app, id, "running", "");
            }
            Err(e) => return Err(format!("读取失败：{e}")),
        }
    }
    file.flush().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn dl_start(
    app: AppHandle,
    state: State<'_, Arc<DlState>>,
    id: String,
    url: String,
    dir: String,
    conns: Option<u32>,
    resume_path: Option<String>,
    classify: Option<bool>,
    smart: Option<bool>,
) -> Result<String, String> {
    let base = if dir.trim().is_empty() {
        downloads_dir()
    } else {
        PathBuf::from(&dir)
    };

    let probe = probe_url(&url)?;
    let dest = match resume_path {
        Some(p) if !p.is_empty() => PathBuf::from(p),
        _ => {
            // 分类保存：<目录>/<video|music|doc|…>/
            let folder = if classify.unwrap_or(true) {
                base.join(&probe.category)
            } else {
                base.clone()
            };
            fs::create_dir_all(&folder).map_err(|e| format!("目录不可用：{e}"))?;
            unique_file(&folder.join(&probe.name))
        }
    };

    let ctl = Arc::new(Ctl::default());
    if let Ok(mut map) = state.tasks.lock() {
        map.insert(id.clone(), ctl.clone());
    }

    let limiter = state.limiter.clone();
    let app2 = app.clone();
    let id2 = id.clone();
    let url2 = probe.url.clone();
    let dest2 = dest.clone();
    let total = probe.size;
    let ranges = probe.ranges;
    let workers = conns.unwrap_or(8).clamp(1, MAX_CONNS);
    let smart_mode = smart.unwrap_or(true);

    std::thread::spawn(move || {
        run_task(app2, ctl, limiter, id2, url2, dest2, total, ranges, workers, smart_mode);
    });

    Ok(dest.to_string_lossy().to_string())
}

/// 设置全局限速（字节/秒，0 = 不限）。
#[tauri::command]
fn dl_set_limit(state: State<'_, Arc<DlState>>, bps: u64) {
    state.limiter.set(bps);
}

#[tauri::command]
fn dl_limit(state: State<'_, Arc<DlState>>) -> u64 {
    state.limiter.limit()
}

/// 从文本文件批量读链接（每行一个，忽略注释与空行）。
#[tauri::command]
fn read_links(path: String) -> Result<Vec<String>, String> {
    let meta = fs::metadata(&path).map_err(|e| format!("无法读取：{e}"))?;
    if meta.len() > 4 * 1024 * 1024 {
        return Err("文件过大".into());
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("无法读取：{e}"))?;
    Ok(text
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .filter(|l| l.starts_with("http://") || l.starts_with("https://"))
        .map(|l| l.to_string())
        .collect())
}

#[tauri::command]
fn dl_pause(state: State<'_, Arc<DlState>>, id: String) {
    if let Ok(map) = state.tasks.lock() {
        if let Some(c) = map.get(&id) {
            c.pause.store(true, Ordering::Relaxed);
        }
    }
}

#[tauri::command]
fn dl_cancel(state: State<'_, Arc<DlState>>, id: String) {
    if let Ok(map) = state.tasks.lock() {
        if let Some(c) = map.get(&id) {
            c.cancel.store(true, Ordering::Relaxed);
        }
    }
}

#[tauri::command]
fn dl_forget(state: State<'_, Arc<DlState>>, id: String) {
    if let Ok(mut map) = state.tasks.lock() {
        map.remove(&id);
    }
}

#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    if Path::new(&path).exists() {
        std::process::Command::new("explorer").arg(&path).spawn().map_err(|e| e.to_string())?;
        Ok(())
    } else {
        Err("未找到".into())
    }
}

#[tauri::command]
fn reveal_path(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err("未找到".into());
    }
    std::process::Command::new("explorer")
        .arg(format!("/select,{}", p.to_string_lossy()))
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/* ================= 入口 ================= */

/* ---------------- 年度整活契约 ---------------- */
// 状态存在 %LOCALAPPDATA%\Shadowmoon\covenant.json，15 个应用共用一份。
// crate 零依赖，这里用一个 view 结构补上 serde 序列化。

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CovenantView {
    launches: u32,
    answered: bool,
    accepted: bool,
    never_ask: bool,
    should_ask: bool,
    first_seen: String,
}

impl From<shadowmoon_covenant::Covenant> for CovenantView {
    fn from(c: shadowmoon_covenant::Covenant) -> Self {
        Self {
            launches: c.launches,
            answered: c.answered,
            accepted: c.accepted,
            never_ask: c.never_ask,
            should_ask: c.should_ask(),
            first_seen: c.first_seen,
        }
    }
}

#[tauri::command]
fn covenant_launch() -> CovenantView {
    shadowmoon_covenant::bump_launch().into()
}

#[tauri::command]
fn covenant_answer(accepted: bool, never: bool) -> CovenantView {
    shadowmoon_covenant::answer(accepted, never).into()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .manage(Arc::new(DlState::default()))
        .invoke_handler(tauri::generate_handler![
            win_minimize,
            win_toggle_maximize,
            win_close,
            win_start_drag,
            prefs_get,
            prefs_set,
            dl_probe,
            dl_start,
            dl_pause,
            dl_cancel,
            dl_set_limit,
            dl_limit,
            read_links,
            dl_forget,
            default_dir,
            open_path,
            reveal_path,
            covenant_launch,
            covenant_answer
        
        ])
        .run(tauri::generate_context!())
        .expect("error while running Shadowmoon Downloader");
}

/* ================= 单元测试 ================= */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_content_range_total() {
        assert_eq!(total_of_content_range("bytes 0-0/1234567"), Some(1234567));
        assert_eq!(total_of_content_range("bytes 0-1023/*"), None);
        assert_eq!(total_of_content_range("nonsense"), None);
    }

    #[test]
    fn picks_names_from_headers_and_urls() {
        assert_eq!(
            pick_name("https://a.com/x.bin", Some("attachment; filename=\"电影.mkv\"")),
            "电影.mkv"
        );
        assert_eq!(
            pick_name("https://a.com/x", Some("attachment; filename*=UTF-8''%E6%B5%8B%E8%AF%95.zip")),
            "测试.zip"
        );
        assert_eq!(pick_name("https://a.com/files/report%20v2.pdf?token=1", None), "report v2.pdf");
        assert_eq!(pick_name("https://a.com/", None), "download.bin");
    }

    #[test]
    fn sanitises_names() {
        assert_eq!(sanitize_name("a/b:c*?.txt"), "a_b_c__.txt");
        assert_eq!(sanitize_name("  .. "), "");
    }

    #[test]
    fn plans_chunks() {
        let chunk = 1024u64;
        assert_eq!(chunk_count(0, chunk), 1);
        assert_eq!(chunk_count(chunk, chunk), 1);
        assert_eq!(chunk_count(chunk + 1, chunk), 2);
        assert_eq!(range_of(0, chunk, chunk * 3), (0, chunk - 1));
        assert_eq!(range_of(2, chunk, chunk * 3), (chunk * 2, chunk * 3 - 1));
        // 最后一片不足整块
        let (s, e) = range_of(1, chunk, chunk + 10);
        assert_eq!((s, e), (chunk, chunk + 9));
    }

    #[test]
    fn adapts_chunk_size() {
        // 大文件 + 128 连：每片封顶 16 MB
        assert_eq!(chunk_size_for(8 * 1024 * 1024 * 1024, 128), MAX_CHUNK);
        // 小文件：不低于 256 KB
        assert_eq!(chunk_size_for(2 * 1024 * 1024, 128), MIN_CHUNK);
        // 中等文件按「每连接 4 片」切（未触到上限时）
        let total = 256u64 * 1024 * 1024;
        let chunk = chunk_size_for(total, 8);
        assert_eq!(chunk, total / 32);
        assert!(chunk_count(total, chunk) <= 128, "分片数应受并发上限约束");
        // 0 字节不 panic
        assert_eq!(chunk_size_for(0, 8), MIN_CHUNK);
    }

    #[test]
    fn dedupes_target_names() {        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(".test-tmp").join(format!("u-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("a.zip");
        assert_eq!(unique_file(&target), target);
        fs::write(&target, b"x").unwrap();
        assert!(unique_file(&target).to_string_lossy().ends_with("a (2).zip"));
        let _ = fs::remove_dir_all(&dir);
    }

    /// 起一个只会应答一次的本地 HTTP 服务，验证真实探测链路（连接、Range、头部解析）。
    #[test]
    fn probes_real_http_endpoint() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = std::thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else { return };
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut ranged = false;
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 || line.trim().is_empty() {
                    break;
                }
                if line.to_ascii_lowercase().starts_with("range:") {
                    ranged = true;
                }
            }
            if ranged {
                let _ = stream.write_all(
                    b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-0/10\r\nContent-Length: 1\r\nConnection: close\r\n\r\n0",
                );
            } else {
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\n0123456789",
                );
            }
        });

        let probe = probe_url(&format!("http://127.0.0.1:{port}/files/x.bin")).unwrap();
        assert_eq!(probe.size, 10);
        assert!(probe.ranges, "应识别出服务器支持 Range");
        assert_eq!(probe.name, "x.bin");
        let _ = server.join();
    }

    /// 真并发：4 个线程各下一个区间，服务端统计连接数，最后逐字节校验拼接结果。
    #[test]
    fn downloads_ranges_concurrently() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;
        use std::sync::atomic::AtomicUsize;

        let body: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        let total = body.len() as u64;
        let body = Arc::new(body);
        let hits = Arc::new(AtomicUsize::new(0));

        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();

        let server_body = body.clone();
        let server_hits = hits.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let body = server_body.clone();
                let hits = server_hits.clone();
                std::thread::spawn(move || {
                    let mut reader = BufReader::new(stream.try_clone().unwrap());
                    let mut range: Option<(u64, u64)> = None;
                    loop {
                        let mut line = String::new();
                        if reader.read_line(&mut line).unwrap_or(0) == 0 || line.trim().is_empty() {
                            break;
                        }
                        if line.to_ascii_lowercase().starts_with("range:") {
                            let spec = line.split("bytes=").nth(1).unwrap_or("").trim().to_string();
                            if let Some((a, b)) = spec.split_once('-') {
                                let start: u64 = a.trim().parse().unwrap_or(0);
                                let end: u64 = b.trim().parse().unwrap_or(total - 1);
                                range = Some((start, end.min(total - 1)));
                            }
                        }
                    }
                    hits.fetch_add(1, Ordering::SeqCst);
                    let Some((start, end)) = range else { return };
                    let part = &body[start as usize..=end as usize];
                    let head = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        part.len()
                    );
                    let _ = stream.write_all(head.as_bytes());
                    let _ = stream.write_all(part);
                });
            }
        });

        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join(".test-tmp")
            .join(format!("par-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let dest = dir.join("out.bin");
        let f = OpenOptions::new().create(true).write(true).open(&dest).unwrap();
        f.set_len(total).unwrap();
        drop(f);

        let workers = 4u64;
        let per = total / workers;
        let url = format!("http://127.0.0.1:{port}/x.bin");
        let limiter = Limiter::default();

        std::thread::scope(|scope| {
            for i in 0..workers {
                let dest = dest.clone();
                let url = url.clone();
                let limiter = &limiter;
                scope.spawn(move || {
                    let mut file = OpenOptions::new().write(true).open(&dest).unwrap();
                    let start = i * per;
                    let end = if i == workers - 1 { total - 1 } else { start + per - 1 };
                    let n = fetch_range(&agent(), &url, &mut file, start, end, limiter, &|| false, |_| {})
                        .unwrap();
                    assert_eq!(n, end - start + 1, "分片 {i} 字节数不对");
                });
            }
        });

        let got = fs::read(&dest).unwrap();
        assert_eq!(got.len() as u64, total);
        assert_eq!(got, *body, "并发写入后内容必须与源一致");
        assert!(
            hits.load(Ordering::SeqCst) >= workers as usize,
            "应产生至少 {workers} 个连接，实际 {}",
            hits.load(Ordering::SeqCst)
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn limiter_throttles_throughput() {
        let limiter = Limiter { bps: AtomicU64::new(64 * 1024), tokens: Mutex::new((Instant::now(), 0.0)) };
        let start = Instant::now();
        // 128 KB @ 64 KB/s ≈ 1 秒（桶里先有不到 64KB 的余量，放宽下限）
        for _ in 0..8 {
            limiter.acquire(16 * 1024);
        }
        let elapsed = start.elapsed().as_secs_f64();
        assert!(elapsed >= 0.5, "限速未生效，用时 {elapsed:.2}s");
    }

    #[test]
    fn grows_connections_only_when_it_pays() {
        // 第一窗口只记基线
        let (a, best) = grow_active(4, 128, 100.0, 0.0);
        assert_eq!((a, best), (4, 100.0));
        // 涨了 30%：翻倍
        let (a, best) = grow_active(4, 128, 130.0, 100.0);
        assert_eq!((a, best), (8, 130.0));
        // 只涨 7%：停在拐点
        let (a, best) = grow_active(8, 128, 139.0, 130.0);
        assert_eq!((a, best), (8, 139.0));
        // 到顶了不再加
        let (a, _) = grow_active(128, 128, 9999.0, 1.0);
        assert_eq!(a, 128);
        // 速度下降也不缩（避免抖动）
        let (a, _) = grow_active(16, 128, 10.0, 500.0);
        assert_eq!(a, 16);
    }
}
