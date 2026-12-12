import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { readText as readClipboard } from "@tauri-apps/plugin-clipboard-manager";
import { PreferenceControls, useI18n } from "./lib/i18n";
import { fmtSize, isShell } from "./lib/format";
import { CloseIcon, FolderOpenIcon, MaxIcon, MinIcon } from "./components/icons";

type Status = "queued" | "resolving" | "running" | "paused" | "done" | "failed" | "canceled";
type Category = "video" | "music" | "doc" | "archive" | "app" | "image" | "other";
type Filter = "all" | "active" | "done" | Category;

interface Task {
  id: string;
  url: string;
  name: string;
  dest: string;
  done: number;
  total: number;
  speed: number;
  conns: number;
  status: Status;
  message: string;
  category: Category;
  /** 本次任务的目标并发上限，与是否智能 */
  maxConns: number;
  smart: boolean;
  /** 每片字节数 */
  chunkBytes: number;
  /** 每个分片的状态：0 待下 / 1 下载中 / 2 已完成 */
  chunks: number[];
}

interface Progress {
  id: string;
  done: number;
  total: number;
  speed: number;
  conns: number;
  chunkBytes: number;
  chunks: number[];
  status: string;
  message: string;
}

type Toast = { kind: "ok" | "bad"; text: string } | null;
type AfterDone = "none" | "open" | "folder";

const DIR_KEY = "shadowmoon.downloader.dir";
const CONN_KEY = "shadowmoon.downloader.conns";
const OPT_KEY = "shadowmoon.downloader.opts";
const MAX_RETRY = 2;

const LIMITS = [0, 512 * 1024, 1024 * 1024, 2 * 1024 * 1024, 5 * 1024 * 1024, 10 * 1024 * 1024];
/** 并发档位：智能模式是上限，固定模式就是实际连接数 */
const CONN_CAPS = [1, 2, 4, 8, 16, 32, 64, 128];

const CATS: Category[] = ["video", "music", "doc", "archive", "app", "image", "other"];

const CAT_ZH: Record<Category, string> = {
  video: "视频",
  music: "音乐",
  doc: "文档",
  archive: "压缩包",
  app: "程序",
  image: "图片",
  other: "其他",
};

/** 与后端 category_of 保持一致（后端决定落盘目录，前端只做展示与筛选）。 */
function categoryOf(name: string): Category {
  const ext = (name.split(".").pop() ?? "").toLowerCase();
  if (["mp4", "mkv", "avi", "mov", "wmv", "flv", "webm", "ts", "m4v", "rmvb"].includes(ext)) return "video";
  if (["mp3", "flac", "wav", "aac", "m4a", "ogg", "opus"].includes(ext)) return "music";
  if (["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "md", "epub", "csv"].includes(ext)) return "doc";
  if (["zip", "rar", "7z", "tar", "gz", "xz", "bz2", "iso"].includes(ext)) return "archive";
  if (["exe", "msi", "apk", "dmg", "pkg", "deb", "rpm"].includes(ext)) return "app";
  if (["jpg", "jpeg", "png", "gif", "webp", "bmp", "svg", "avif"].includes(ext)) return "image";
  return "other";
}

const DEMO_TASKS: Task[] = [
  {
    id: "demo-1",
    url: "https://mirrors.example.com/ubuntu-24.04.iso",
    name: "ubuntu-24.04.iso",
    dest: "C:/Users/ASUS/Downloads/Shadowmoon/archive/ubuntu-24.04.iso",
    done: 1_842_000_000,
    total: 5_368_709_120,
    speed: 12_400_000,
    conns: 16,
    status: "running",
    message: "",
    category: "archive",
    maxConns: 32,
    smart: true,
    chunkBytes: 8 * 1024 * 1024,
    chunks: Array.from({ length: 64 }, (_, i) => (i < 22 ? 2 : i === 22 ? 1 : 0)),
  },
  {
    id: "demo-2",
    url: "https://cdn.example.com/纪录片·山海 第01集.mp4",
    name: "纪录片·山海 第01集.mp4",
    dest: "C:/Users/ASUS/Downloads/Shadowmoon/video/纪录片·山海 第01集.mp4",
    done: 486_000_000,
    total: 486_000_000,
    speed: 0,
    conns: 32,
    status: "done",
    message: "",
    category: "video",
    maxConns: 32,
    smart: true,
    chunkBytes: 4 * 1024 * 1024,
    chunks: Array.from({ length: 64 }, () => 2),
  },
];

function fmtSpeed(bytes: number): string {
  if (bytes <= 0) return "—";
  return `${fmtSize(bytes)}/s`;
}

function fmtLeft(done: number, total: number, speed: number): string {
  if (total <= 0 || speed <= 0) return "—";
  const left = Math.max(0, total - done) / speed;
  if (left < 60) return `${Math.ceil(left)}s`;
  if (left < 3600) return `${Math.floor(left / 60)}m ${Math.round(left % 60)}s`;
  return `${Math.floor(left / 3600)}h ${Math.round((left % 3600) / 60)}m`;
}

function loadOpts(): {
  maxActive: number;
  limit: number;
  classify: boolean;
  capture: boolean;
  after: AfterDone;
  smart: boolean;
} {
  try {
    const raw = JSON.parse(localStorage.getItem(OPT_KEY) ?? "{}");
    return {
      maxActive: Number(raw.maxActive) > 0 ? Number(raw.maxActive) : 3,
      limit: Number(raw.limit) > 0 ? Number(raw.limit) : 0,
      classify: raw.classify !== false,
      capture: raw.capture === true,
      after: raw.after === "open" || raw.after === "folder" ? raw.after : "none",
      smart: raw.smart !== false,
    };
  } catch {
    return { maxActive: 3, limit: 0, classify: true, capture: false, after: "none", smart: true };
  }
}

export default function App() {
  const { t, td } = useI18n();
  const demo = !isShell();
  const boot = useMemo(loadOpts, []);

  const [input, setInput] = useState("");
  const [tasks, setTasks] = useState<Task[]>(() => (isShell() ? [] : DEMO_TASKS));
  const [dir, setDir] = useState(() => {
    try {
      return localStorage.getItem(DIR_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const [maxConns, setMaxConns] = useState(() => {
    try {
      const n = Number(localStorage.getItem(CONN_KEY));
      return CONN_CAPS.includes(n) ? n : 32;
    } catch {
      return 32;
    }
  });
  const [smart, setSmart] = useState(boot.smart);
  const [maxActive, setMaxActive] = useState(boot.maxActive);
  const [limit, setLimit] = useState(boot.limit);
  const [classify, setClassify] = useState(boot.classify);
  const [capture, setCapture] = useState(boot.capture);
  const [after, setAfter] = useState<AfterDone>(boot.after);
  const [filter, setFilter] = useState<Filter>("all");
  const [captured, setCaptured] = useState("");
  const [defaultDir, setDefaultDir] = useState("");
  const [toast, setToast] = useState<Toast>(null);

  const seq = useRef(0);
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const retryRef = useRef<Record<string, number>>({});
  const seenRef = useRef<Set<string>>(new Set());
  const startingRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(id);
  }, [toast]);

  const notify = useCallback((kind: "ok" | "bad", text: string) => setToast({ kind, text }), []);

  /* ---------- 偏好持久化 ---------- */
  useEffect(() => {
    try {
      localStorage.setItem(
        OPT_KEY,
        JSON.stringify({ maxActive, limit, classify, capture, after, smart })
      );
    } catch {
      /* 忽略 */
    }
  }, [maxActive, limit, classify, capture, after, smart]);

  useEffect(() => {
    if (!isShell()) return;
    void invoke<string>("default_dir").then(setDefaultDir).catch(() => undefined);
    void invoke("dl_set_limit", { bps: boot.limit }).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!isShell()) return;
    void invoke("dl_set_limit", { bps: limit }).catch(() => undefined);
  }, [limit]);

  /* ---------- 进度事件 ---------- */
  useEffect(() => {
    if (!isShell()) return;
    let off: (() => void) | undefined;
    listen<Progress>("dl:progress", (e) => {
      const p = e.payload;
      const patch = (x: Task): Task =>
        x.id === p.id
          ? {
              ...x,
              done: p.done,
              total: p.total || x.total,
              speed: p.status === "running" ? p.speed : 0,
              conns: p.conns || x.conns,
              status: p.status as Status,
              message: p.message,
              chunkBytes: p.chunkBytes || x.chunkBytes,
              chunks: p.chunks && p.chunks.length > 0 ? p.chunks : x.chunks,
            }
          : x;
      setTasks((prev) => prev.map(patch));

      if (p.status === "done") {
        retryRef.current[p.id] = 0;
        const task = tasksRef.current.find((x) => x.id === p.id);
        if (task && after !== "none") {
          void invoke(after === "open" ? "open_path" : "reveal_path", {
            path: task.dest,
          }).catch(() => undefined);
        }
      }
    })
      .then((fn) => {
        off = fn;
      })
      .catch(() => undefined);
    return () => off?.();
  }, [after]);

  /* ---------- 启动任务 ---------- */
  const startTask = useCallback(
    async (id: string, url: string, resumePath?: string) => {
      if (startingRef.current.has(id)) return;
      startingRef.current.add(id);
      try {
        const dest = await invoke<string>("dl_start", {
          id,
          url,
          dir,
          conns: maxConns,
          resumePath: resumePath ?? null,
          classify,
          smart,
        });
        setTasks((prev) =>
          prev.map((x) =>
            x.id === id ? { ...x, dest, status: x.status === "resolving" ? "running" : x.status } : x
          )
        );
      } catch (e) {
        const msg = td(String(e));
        setTasks((prev) =>
          prev.map((x) => (x.id === id ? { ...x, status: "failed", speed: 0, message: msg } : x))
        );
      } finally {
        startingRef.current.delete(id);
      }
    },
    [classify, dir, maxConns, smart, td]
  );

  /* ---------- 队列：活动数未满就放行排队的任务 ---------- */
  useEffect(() => {
    if (demo) return;
    const active = tasks.filter((x) => x.status === "running" || x.status === "resolving").length;
    if (active >= maxActive) return;
    const next = tasks.find((x) => x.status === "queued");
    if (!next) return;
    setTasks((prev) => prev.map((x) => (x.id === next.id ? { ...x, status: "resolving" } : x)));
    void startTask(next.id, next.url);
  }, [tasks, maxActive, demo, startTask]);

  /* ---------- 失败自动重试 ---------- */
  useEffect(() => {
    if (demo) return;
    const failed = tasks.find((x) => x.status === "failed" && (retryRef.current[x.id] ?? 0) < MAX_RETRY);
    if (!failed) return;
    retryRef.current[failed.id] = (retryRef.current[failed.id] ?? 0) + 1;
    const timer = window.setTimeout(() => {
      setTasks((prev) =>
        prev.map((x) => (x.id === failed.id ? { ...x, status: "resolving", message: "" } : x))
      );
      void startTask(failed.id, failed.url, failed.dest || undefined);
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [tasks, demo, startTask]);

  /* ---------- 添加任务 ---------- */
  const enqueue = useCallback(
    (urls: string[]) => {
      if (demo) {
        notify("bad", t("预览模式：下载需要桌面外壳"));
        return;
      }
      if (urls.length === 0) return;
      const active = tasksRef.current.filter((x) => x.status === "running" || x.status === "resolving").length;
      let slots = Math.max(0, maxActive - active);
      const added: Task[] = [];
      for (const url of urls) {
        const id = `t${Date.now()}-${++seq.current}`;
        const raw = url.split("/").pop()?.split("?")[0] ?? url;
        let name = raw;
        try {
          name = decodeURIComponent(raw);
        } catch {
          /* 保留原样 */
        }
        const runnable = slots > 0;
        if (runnable) slots -= 1;
        added.push({
          id,
          url,
          name: name || url,
          dest: "",
          done: 0,
          total: 0,
          speed: 0,
          conns: smart ? 4 : maxConns,
          status: runnable ? "resolving" : "queued",
          message: "",
          category: categoryOf(name || url),
          maxConns,
          smart,
          chunkBytes: 0,
          chunks: [],
        });
      }
      setTasks((prev) => [...added, ...prev]);
      added.filter((x) => x.status === "resolving").forEach((x) => void startTask(x.id, x.url));
    },
    [demo, maxActive, maxConns, notify, smart, startTask, t]
  );

  const addFromInput = useCallback(() => {
    const urls = input
      .split(/[\s\n]+/)
      .map((u) => u.trim())
      .filter((u) => u.startsWith("http://") || u.startsWith("https://"));
    if (urls.length === 0) {
      notify("bad", t("请先粘贴链接"));
      return;
    }
    setInput("");
    enqueue(urls);
  }, [enqueue, input, notify, t]);

  const pasteClipboard = useCallback(async () => {
    try {
      const text = await readClipboard();
      if (!text.trim()) {
        notify("bad", t("请先粘贴链接"));
        return;
      }
      setInput((prev) => (prev ? `${prev}\n${text.trim()}` : text.trim()));
    } catch {
      notify("bad", t("粘贴失败"));
    }
  }, [notify, t]);

  const importFile = useCallback(async () => {
    if (!isShell()) {
      notify("bad", t("预览模式：下载需要桌面外壳"));
      return;
    }
    try {
      const picked = await openDialog({
        multiple: false,
        title: t("从文件导入链接"),
        filters: [{ name: "Links", extensions: ["txt", "list", "csv"] }],
      });
      if (typeof picked !== "string") return;
      const urls = await invoke<string[]>("read_links", { path: picked });
      if (urls.length === 0) {
        notify("bad", t("文件里没有可用链接"));
        return;
      }
      enqueue(urls);
      notify("ok", t("导入 {n} 个链接", { n: urls.length }));
    } catch (e) {
      notify("bad", t("执行失败：{msg}", { msg: td(String(e)) }));
    }
  }, [demo, enqueue, notify, t, td]);

  /* ---------- 剪贴板自动捕获 ---------- */
  useEffect(() => {
    if (!isShell() || !capture) return;
    const timer = window.setInterval(async () => {
      try {
        const text = (await readClipboard()).trim();
        if (!/^https?:\/\/\S+$/.test(text)) return;
        if (seenRef.current.has(text)) return;
        seenRef.current.add(text);
        if (tasksRef.current.some((x) => x.url === text && x.status !== "canceled")) return;
        setCaptured(text);
      } catch {
        /* 剪贴板为空或无权限 */
      }
    }, 1500);
    return () => window.clearInterval(timer);
  }, [capture]);

  /* ---------- 操作 ---------- */
  const pause = useCallback((id: string) => {
    void invoke("dl_pause", { id });
    setTasks((prev) => prev.map((x) => (x.id === id ? { ...x, status: "paused", speed: 0 } : x)));
  }, []);

  const cancel = useCallback((id: string) => {
    void invoke("dl_cancel", { id });
  }, []);

  const remove = useCallback((id: string) => {
    void invoke("dl_forget", { id });
    setTasks((prev) => prev.filter((x) => x.id !== id));
  }, []);

  const resume = useCallback(
    (task: Task) => {
      retryRef.current[task.id] = 0;
      setTasks((prev) => prev.map((x) => (x.id === task.id ? { ...x, status: "resolving", message: "" } : x)));
      void startTask(task.id, task.url, task.dest || undefined);
    },
    [startTask]
  );

  const open = useCallback((path: string, reveal: boolean) => {
    if (!path) return;
    void invoke(reveal ? "reveal_path" : "open_path", { path }).catch(() => undefined);
  }, []);

  const clearFinished = useCallback(() => {
    setTasks((prev) => {
      prev.filter((x) => x.status === "done" || x.status === "canceled").forEach((x) => {
        void invoke("dl_forget", { id: x.id });
      });
      return prev.filter((x) => x.status !== "done" && x.status !== "canceled");
    });
  }, []);

  const pickDir = useCallback(async () => {
    if (!isShell()) return;
    try {
      const picked = await openDialog({ directory: true, title: t("选择目录") });
      if (typeof picked !== "string") return;
      setDir(picked);
      try {
        localStorage.setItem(DIR_KEY, picked);
      } catch {
        /* 忽略 */
      }
    } catch {
      /* 取消 */
    }
  }, [t]);

  const winAction = useCallback(
    async (action: "minimize" | "maximize" | "close") => {
      if (!isShell()) return;
      try {
        if (action === "minimize") await invoke("win_minimize");
        else if (action === "close") await invoke("win_close");
        else await invoke("win_toggle_maximize");
      } catch (e) {
        notify("bad", t("窗口操作失败：{msg}", { msg: td(String(e)) }));
      }
    },
    [notify, t, td]
  );

  /* ---------- 派生数据 ---------- */
  const running = tasks.filter((x) => x.status === "running" || x.status === "resolving");
  const totalSpeed = running.reduce((sum, x) => sum + x.speed, 0);
  const counts = useMemo(() => {
    const map: Record<string, number> = { all: tasks.length, active: 0, done: 0 };
    for (const c of CATS) map[c] = 0;
    for (const x of tasks) {
      map[x.category] += 1;
      if (x.status === "running" || x.status === "resolving" || x.status === "queued" || x.status === "paused") {
        map.active += 1;
      }
      if (x.status === "done") map.done += 1;
    }
    return map;
  }, [tasks]);

  const visible = tasks.filter((x) => {
    if (filter === "all") return true;
    if (filter === "active") {
      return x.status === "running" || x.status === "resolving" || x.status === "queued" || x.status === "paused";
    }
    if (filter === "done") return x.status === "done";
    return x.category === filter;
  });

  const dirLabel = dir || defaultDir || t("默认下载目录");
  const catLabel = (c: Category) => t(CAT_ZH[c]);

  const statusText = (s: Status) => {
    switch (s) {
      case "queued":
        return t("等待中");
      case "resolving":
        return t("解析中…");
      case "running":
        return t("下载中");
      case "paused":
        return t("已暂停");
      case "done":
        return t("已完成");
      case "canceled":
        return t("已取消");
      default:
        return t("失败");
    }
  };

  const sideItem = (key: Filter, label: string) => (
    <button className={`side-item${filter === key ? " on" : ""}`} onClick={() => setFilter(key)}>
      <span className="side-label">{label}</span>
      <span className="side-count mono">{counts[key] ?? 0}</span>
    </button>
  );

  return (
    <div className="app">
      <header className="topbar"
        onMouseDown={(e) => {
          if (e.button !== 0) return;
          const el = e.target as HTMLElement;
          if (el.closest("button, input, a, select, .pref-group")) return;
          void import("@tauri-apps/api/core")
            .then(({ invoke }) => invoke("win_start_drag"))
            .catch(() => {});
        }}
        >
        <div className="brand"><i />SHADOWMOON <small>DOWNLOADER</small></div>
        <div className="now mono" title={dirLabel}>{dirLabel}</div>
        <div className="spacer" data-tauri-drag-region />
        <button className="icon-btn" onClick={() => void pickDir()}>{t("选择目录")}</button>
        <PreferenceControls />
        <div className="win-controls">
          <button className="wc" aria-label={t("最小化")} onClick={() => void winAction("minimize")}><MinIcon /></button>
          <button className="wc" aria-label={t("最大化")} onClick={() => void winAction("maximize")}><MaxIcon /></button>
          <button className="wc close" aria-label={t("关闭")} onClick={() => void winAction("close")}><CloseIcon /></button>
        </div>
      </header>

      <div className="main">
        <aside className="side">
          {sideItem("all", t("全部"))}
          {sideItem("active", t("下载中"))}
          {sideItem("done", t("已完成"))}
          <div className="side-sep" />
          <div className="side-title">{t("分类")}</div>
          {CATS.map((c) => sideItem(c, catLabel(c)))}
        </aside>

        <section className="content">
          <div className="toolbar">
            <textarea
              className="url-input mono"
              value={input}
              spellCheck={false}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  addFromInput();
                }
              }}
              placeholder={t("粘贴下载链接，一行一个")}
            />
            <div className="toolbar-side">
              <button className="btn primary" onClick={addFromInput}>{t("开始下载")}</button>
              <div className="btn-row">
                <button className="btn" onClick={() => void pasteClipboard()}>{t("粘贴")}</button>
                <button className="btn" onClick={() => void importFile()}>{t("导入文件")}</button>
              </div>
              <div className="conns">
                <span className="label">{t("线程")}</span>
                <span className="conns-hint mono">
                  {smart ? `${t("智能")} ≤ ${maxConns}` : maxConns}
                </span>
              </div>
            </div>
          </div>

          <div className="options">
            <label className="opt">
              <span className="label">{t("连接策略")}</span>
              <select
                className="sel"
                value={smart ? "smart" : "fixed"}
                onChange={(e) => setSmart(e.target.value === "smart")}
              >
                <option value="smart">{t("智能")}</option>
                <option value="fixed">{t("固定")}</option>
              </select>
            </label>

            <label className="opt">
              <span className="label">{smart ? t("上限") : t("连接数")}</span>
              <select
                className="sel"
                value={maxConns}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  setMaxConns(n);
                  try {
                    localStorage.setItem(CONN_KEY, String(n));
                  } catch {
                    /* 忽略 */
                  }
                }}
              >
                {CONN_CAPS.map((v) => (
                  <option key={v} value={v}>{v}</option>
                ))}
              </select>
            </label>
            <label className="opt">
              <span className="label">{t("全局限速")}</span>
              <select
                className="sel"
                value={limit}
                onChange={(e) => setLimit(Number(e.target.value))}
              >
                {LIMITS.map((v) => (
                  <option key={v} value={v}>
                    {v === 0 ? t("不限") : fmtSpeed(v)}
                  </option>
                ))}
              </select>
            </label>

            <label className="opt">
              <span className="label">{t("同时下载")}</span>
              <select
                className="sel"
                value={maxActive}
                onChange={(e) => setMaxActive(Number(e.target.value))}
              >
                {[1, 2, 3, 4, 5].map((v) => (
                  <option key={v} value={v}>{v}</option>
                ))}
              </select>
            </label>

            <label className="opt">
              <span className="label">{t("完成后")}</span>
              <select className="sel" value={after} onChange={(e) => setAfter(e.target.value as AfterDone)}>
                <option value="none">{t("不处理")}</option>
                <option value="open">{t("打开文件")}</option>
                <option value="folder">{t("打开目录")}</option>
              </select>
            </label>

            <label className="check">
              <input type="checkbox" checked={classify} onChange={(e) => setClassify(e.target.checked)} />
              <span>{t("按类型分目录")}</span>
            </label>

            <label className="check">
              <input type="checkbox" checked={capture} onChange={(e) => setCapture(e.target.checked)} />
              <span>{t("监视剪贴板")}</span>
            </label>

            <div className="spacer" />
            <button className="link" onClick={clearFinished}>{t("清空已完成")}</button>
          </div>

          {captured && (
            <div className="capture-bar">
              <span className="cap-tag">{t("捕获链接")}</span>
              <span className="cap-url mono" title={captured}>{captured}</span>
              <button
                className="mini gold"
                onClick={() => {
                  enqueue([captured]);
                  setCaptured("");
                }}
              >
                {t("下载")}
              </button>
              <button className="mini" onClick={() => setCaptured("")}>{t("忽略")}</button>
            </div>
          )}

          <div className="list">
            {visible.length === 0 ? (
              <div className="empty">
                <div className="empty-ico"><FolderOpenIcon /></div>
                <div className="dz-title">{t("没有任务")}</div>
                <div className="dz-sub">{t("把链接粘到上面就能开始")}</div>
              </div>
            ) : (
              visible.map((x) => {
                const pct = x.total > 0 ? Math.min(100, (x.done / x.total) * 100) : 0;
                const indet = x.total <= 0 && x.status === "running";
                return (
                  <div key={x.id} className={`task ${x.status}`}>
                    <div className="task-main">
                      <div className="task-title" title={x.url}>{x.name}</div>
                      <div className="task-url mono" title={x.url}>{x.url}</div>
                    </div>

                    <div className="task-actions">
                      {(x.status === "running" || x.status === "resolving") && (
                        <button className="mini" onClick={() => pause(x.id)}>{t("暂停")}</button>
                      )}
                      {(x.status === "paused" || x.status === "failed" || x.status === "queued") && (
                        <button className="mini gold" onClick={() => resume(x)}>
                          {x.status === "failed" ? t("重试") : x.status === "queued" ? t("开始") : t("继续")}
                        </button>
                      )}
                      {x.status === "done" && (
                        <>
                          <button className="mini gold" onClick={() => open(x.dest, false)}>{t("打开文件")}</button>
                          <button className="mini" onClick={() => open(x.dest, true)}>{t("在资源管理器中显示")}</button>
                        </>
                      )}
                      {(x.status === "running" || x.status === "paused" || x.status === "resolving" || x.status === "queued") && (
                        <button className="mini danger" onClick={() => cancel(x.id)}>{t("取消")}</button>
                      )}
                      {(x.status === "done" || x.status === "canceled" || x.status === "failed") && (
                        <button className="mini" onClick={() => remove(x.id)}>{t("移除")}</button>
                      )}
                    </div>

                    <div className="task-meta mono">
                      <span className={`badge ${x.status}`}>{statusText(x.status)}</span>
                      <span className="cat">{catLabel(x.category)}</span>
                      <span className="size">
                        {fmtSize(x.done)}{x.total > 0 ? ` / ${fmtSize(x.total)}` : ""}
                      </span>
                      <span className="speed">{fmtSpeed(x.speed)}</span>
                      <span className="left">
                        {x.status === "running" && x.total > 0
                          ? t("剩余 {time}", { time: fmtLeft(x.done, x.total, x.speed) })
                          : ""}
                      </span>
                    </div>

                    <div className={`bar${indet ? " indet" : ""}`}>
                      <i style={indet ? undefined : { width: `${pct}%` }} />
                    </div>

                    {x.chunks.length > 1 && (
                      <div className="segs" aria-hidden>
                        {x.chunks.map((st, i) => (
                          <i key={i} className={st === 2 ? "done" : st === 1 ? "live" : ""} />
                        ))}
                      </div>
                    )}

                    <div className="task-foot mono">
                      <span>
                        {x.smart
                          ? `${x.conns}/${x.maxConns} ${t("连接")}`
                          : t("{n} 连接", { n: x.conns })}
                        {x.chunkBytes > 0 && x.chunks.length > 1
                          ? ` · ${fmtSize(x.chunkBytes)}${t("/片")}`
                          : ""}
                        {" · "}
                        {x.chunks.length > 1
                          ? `${x.chunks.filter((v) => v === 2).length}/${x.chunks.length} ${t("段")}`
                          : x.total > 0
                            ? `${pct.toFixed(0)}%`
                            : ""}
                      </span>
                      {retryRef.current[x.id] > 0 && x.status !== "done" && (
                        <span className="retry">{t("重试 {n}/{max}", { n: retryRef.current[x.id], max: MAX_RETRY })}</span>
                      )}
                      {x.message && <span className="err" title={x.message}>{x.message}</span>}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>
      </div>

      <footer className="statusbar">
        <span className="mono">{t("{n} 个任务", { n: counts.active })}</span>
        <span className="mono">{t("总速度")} {fmtSpeed(totalSpeed)}</span>
        {limit > 0 && <span className="mono">{t("限速 {rate}", { rate: fmtSpeed(limit) })}</span>}
        <div className="spacer" />
        <span className="mono dim">{dirLabel}</span>
      </footer>

      {toast && (
        <div className="toast-wrap">
          <div className={`toast${toast.kind === "bad" ? " bad" : ""}`}>
            <b>{toast.kind === "bad" ? t("失败") : t("完成")}</b>
            {toast.text}
          </div>
        </div>
      )}
    </div>
  );
}
