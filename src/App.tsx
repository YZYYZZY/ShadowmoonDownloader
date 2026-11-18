import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { PreferenceControls, useI18n } from "./lib/i18n";
import { fmtSize, isShell } from "./lib/format";
import { CloseIcon, FolderOpenIcon, MaxIcon, MinIcon } from "./components/icons";

type Status = "queued" | "resolving" | "running" | "paused" | "done" | "failed" | "canceled";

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
}

interface Progress {
  id: string;
  done: number;
  total: number;
  speed: number;
  conns: number;
  status: string;
  message: string;
}

type Toast = { kind: "ok" | "bad"; text: string } | null;

const DIR_KEY = "shadowmoon.downloader.dir";
const CONN_KEY = "shadowmoon.downloader.conns";
const DEMO_TASKS: Task[] = [
  {
    id: "demo-1",
    url: "https://mirrors.example.com/ubuntu-24.04.iso",
    name: "ubuntu-24.04.iso",
    dest: "C:/Users/ASUS/Downloads/Shadowmoon/ubuntu-24.04.iso",
    done: 1_842_000_000,
    total: 5_368_709_120,
    speed: 12_400_000,
    conns: 8,
    status: "running",
    message: "",
  },
  {
    id: "demo-2",
    url: "https://cdn.example.com/纪录片·山海 第01集.mp4",
    name: "纪录片·山海 第01集.mp4",
    dest: "C:/Users/ASUS/Downloads/Shadowmoon/纪录片·山海 第01集.mp4",
    done: 486_000_000,
    total: 486_000_000,
    speed: 0,
    conns: 8,
    status: "done",
    message: "",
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

function loadNum(key: string, fallback: number): number {
  try {
    const raw = Number(localStorage.getItem(key));
    return Number.isFinite(raw) && raw > 0 ? raw : fallback;
  } catch {
    return fallback;
  }
}

export default function App() {
  const { t, td } = useI18n();
  const demo = !isShell();

  const [input, setInput] = useState("");
  const [tasks, setTasks] = useState<Task[]>(() => (isShell() ? [] : DEMO_TASKS));
  const [dir, setDir] = useState(() => {
    try {
      return localStorage.getItem(DIR_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const [conns, setConns] = useState(() => loadNum(CONN_KEY, 8));
  const [defaultDir, setDefaultDir] = useState("");
  const [toast, setToast] = useState<Toast>(null);
  const seq = useRef(0);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(id);
  }, [toast]);

  const notify = useCallback((kind: "ok" | "bad", text: string) => setToast({ kind, text }), []);

  useEffect(() => {
    if (!isShell()) return;
    void invoke<string>("default_dir").then(setDefaultDir).catch(() => undefined);
  }, []);

  /* 进度事件 */
  useEffect(() => {
    if (!isShell()) return;
    let off: (() => void) | undefined;
    listen<Progress>("dl:progress", (e) => {
      const p = e.payload;
      setTasks((prev) =>
        prev.map((t) =>
          t.id === p.id
            ? {
                ...t,
                done: p.done,
                total: p.total || t.total,
                speed: p.status === "running" ? p.speed : 0,
                conns: p.conns || t.conns,
                status: p.status as Status,
                message: p.message,
              }
            : t
        )
      );
    })
      .then((fn) => {
        off = fn;
      })
      .catch(() => undefined);
    return () => off?.();
  }, []);

  const startTask = useCallback(
    async (id: string, url: string, resumePath?: string) => {
      try {
        const dest = await invoke<string>("dl_start", {
          id,
          url,
          dir,
          conns,
          resumePath: resumePath ?? null,
        });
        setTasks((prev) =>
          prev.map((x) =>
            x.id === id
              ? { ...x, dest, status: x.status === "resolving" ? "running" : x.status }
              : x
          )
        );
      } catch (e) {
        setTasks((prev) =>
          prev.map((x) =>
            x.id === id ? { ...x, status: "failed", speed: 0, message: td(String(e)) } : x
          )
        );
      }
    },
    [conns, dir, td]
  );

  const addAll = useCallback(() => {
    if (demo) {
      notify("bad", t("预览模式：下载需要桌面外壳"));
      return;
    }
    const urls = input
      .split(/[\s\n]+/)
      .map((u) => u.trim())
      .filter((u) => u.startsWith("http://") || u.startsWith("https://"));
    if (urls.length === 0) {
      notify("bad", t("请先粘贴链接"));
      return;
    }
    setInput("");
    for (const url of urls) {
      const id = `t${Date.now()}-${++seq.current}`;
      const name = decodeURIComponent(url.split("/").pop()?.split("?")[0] ?? url);
      setTasks((prev) => [
        ...prev,
        {
          id,
          url,
          name: name || url,
          dest: "",
          done: 0,
          total: 0,
          speed: 0,
          conns,
          status: "resolving",
          message: "",
        },
      ]);
      void startTask(id, url);
    }
  }, [conns, demo, input, notify, startTask, t]);

  const pasteClipboard = useCallback(async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        notify("bad", t("请先粘贴链接"));
        return;
      }
      setInput((prev) => (prev ? `${prev}\n${text.trim()}` : text.trim()));
    } catch {
      notify("bad", t("粘贴失败"));
    }
  }, [notify, t]);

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

  const setConnections = useCallback((n: number) => {
    setConns(n);
    try {
      localStorage.setItem(CONN_KEY, String(n));
    } catch {
      /* 忽略 */
    }
  }, []);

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
      setTasks((prev) =>
        prev.map((x) => (x.id === task.id ? { ...x, status: "running", message: "" } : x))
      );
      void startTask(task.id, task.url, task.dest || undefined);
    },
    [startTask]
  );

  const open = useCallback(
    (path: string, reveal: boolean) => {
      if (!path) return;
      void invoke(reveal ? "reveal_path" : "open_path", { path }).catch(() => undefined);
    },
    []
  );

  const clearFinished = useCallback(() => {
    setTasks((prev) => {
      const drop = prev.filter((x) => x.status === "done" || x.status === "canceled");
      drop.forEach((x) => void invoke("dl_forget", { id: x.id }));
      return prev.filter((x) => x.status !== "done" && x.status !== "canceled");
    });
  }, []);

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

  const running = tasks.filter((x) => x.status === "running" || x.status === "resolving");
  const totalSpeed = running.reduce((sum, x) => sum + x.speed, 0);
  const active = tasks.filter((x) => x.status !== "done" && x.status !== "canceled").length;

  const dirLabel = useMemo(() => {
    if (dir) return dir;
    return defaultDir || t("默认下载目录");
  }, [defaultDir, dir, t]);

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

  return (
    <div className="app">
      <header className="topbar">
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

      <section className="input-pane">
        <textarea
          className="url-input mono"
          value={input}
          spellCheck={false}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              addAll();
            }
          }}
          placeholder={t("粘贴下载链接，一行一个")}
        />
        <div className="input-side">
          <button className="btn primary" onClick={addAll}>{t("开始下载")}</button>
          <button className="btn" onClick={() => void pasteClipboard()}>{t("从剪贴板粘贴")}</button>
          {input && (
            <button className="link" onClick={() => setInput("")}>{t("清空输入")}</button>
          )}
          <div className="conns">
            <span className="label">{t("并发连接")}</span>
            <input
              type="range"
              min={1}
              max={16}
              step={1}
              value={conns}
              onChange={(e) => setConnections(Number(e.target.value))}
            />
            <b className="mono">{conns}</b>
          </div>
        </div>
      </section>

      <section className="list">
        <div className="list-head">
          <span className="label">{t("队列")}</span>
          <span className="mono n">{t("{n} 个任务", { n: tasks.length })}</span>
          <div className="spacer" />
          <button className="link" onClick={clearFinished}>{t("清空已完成")}</button>
        </div>

        {tasks.length === 0 ? (
          <div className="empty">
            <div className="empty-ico"><FolderOpenIcon /></div>
            <div className="dz-title">{t("没有任务")}</div>
            <div className="dz-sub">{t("把链接粘到上面就能开始")}</div>
          </div>
        ) : (
          <div className="tasks">
            {tasks.map((x) => {
              const pct = x.total > 0 ? Math.min(100, (x.done / x.total) * 100) : 0;
              const indet = x.total <= 0 && x.status === "running";
              return (
                <div key={x.id} className={`task ${x.status}`}>
                  <div className="task-main">
                    <div className="task-title" title={x.url}>{x.name}</div>
                    <div className="task-url mono" title={x.url}>{x.url}</div>
                  </div>

                  <div className="task-meta mono">
                    <span className={`badge ${x.status}`}>{statusText(x.status)}</span>
                    <span className="size">
                      {fmtSize(x.done)}
                      {x.total > 0 ? ` / ${fmtSize(x.total)}` : ""}
                    </span>
                    <span className="speed">{fmtSpeed(x.speed)}</span>
                    <span className="left">
                      {x.status === "running" && x.total > 0
                        ? t("剩余 {time}", { time: fmtLeft(x.done, x.total, x.speed) })
                        : ""}
                    </span>
                  </div>

                  <div className="task-actions">
                    {(x.status === "running" || x.status === "resolving") && (
                      <button className="mini" onClick={() => pause(x.id)}>{t("暂停")}</button>
                    )}
                    {(x.status === "paused" || x.status === "failed") && (
                      <button className="mini gold" onClick={() => resume(x)}>{x.status === "failed" ? t("重试") : t("继续")}</button>
                    )}
                    {x.status === "done" && (
                      <>
                        <button className="mini gold" onClick={() => open(x.dest, false)}>{t("打开文件")}</button>
                        <button className="mini" onClick={() => open(x.dest, true)}>{t("在资源管理器中显示")}</button>
                      </>
                    )}
                    {(x.status === "running" || x.status === "paused" || x.status === "resolving") && (
                      <button className="mini danger" onClick={() => cancel(x.id)}>{t("取消")}</button>
                    )}
                    {(x.status === "done" || x.status === "canceled" || x.status === "failed") && (
                      <button className="mini" onClick={() => remove(x.id)}>{t("移除")}</button>
                    )}
                  </div>

                  <div className={`bar${indet ? " indet" : ""}`}>
                    <i style={indet ? undefined : { width: `${pct}%` }} />
                  </div>

                  <div className="task-foot mono">
                    <span>{x.conns > 1 ? `${x.conns} × ` : ""}{x.total > 0 ? `${pct.toFixed(0)}%` : ""}</span>
                    {x.message && <span className="err" title={x.message}>{x.message}</span>}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <footer className="statusbar">
        <span className="mono">{active > 0 ? t("{n} 个任务", { n: active }) : "—"}</span>
        <span className="mono">{t("总速度")} {fmtSpeed(totalSpeed)}</span>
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
