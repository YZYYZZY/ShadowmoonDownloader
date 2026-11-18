import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  BACKEND_EN,
  COMMON_EN,
  getPrefs,
  localeTag,
  setLocale,
  setTheme,
  subscribe,
  translate,
  translateDynamic,
  type Dict,
  type ThemeMode,
  type Vars,
} from "../../../../packages/i18n/prefs";

/** Downloader 专属文案 */
const DOWNLOADER_EN: Dict = {
  // 输入区
  "粘贴下载链接，一行一个": "Paste links, one per line",
  "开始下载": "Start",
  "从剪贴板粘贴": "Paste from clipboard",
  "粘贴失败": "Clipboard read failed",
  "执行失败：{msg}": "Failed: {msg}",
  "请先粘贴链接": "Paste a link first",
  "只看 http / https 链接": "Only http / https links are accepted",
  "清空输入": "Clear",

  // 设置
  "保存到": "Save to",
  "选择目录": "Choose folder",
  "并发连接": "Connections",
  "个": "",
  "默认下载目录": "Default downloads folder",

  // 任务状态
  "等待中": "Queued",
  "下载中": "Downloading",
  "已暂停": "Paused",
  "已完成": "Done",
  "已取消": "Canceled",
  "失败": "Failed",
  "继续": "Resume",
  "暂停": "Pause",
  "取消": "Cancel",
  "移除": "Remove",
  "打开文件": "Open file",
  "在资源管理器中显示": "Show in Explorer",
  "重试": "Retry",
  "清空已完成": "Clear finished",
  "没有任务": "No downloads yet",
  "把链接粘到上面就能开始": "Paste a link above to start",
  "队列": "Queue",
  "{n} 个任务": "{n} tasks",
  "总速度": "Total speed",
  "剩余 {time}": "{time} left",
  "解析中…": "Resolving…",
  "无法获取文件大小": "Server did not report a file size",
  "服务器不支持分段下载，已用单连接": "Server does not support ranges — single connection",
  "窗口操作失败：{msg}": "Window action failed: {msg}",
  "关闭": "Close",
  "完成": "Done",
  "预览模式：下载需要桌面外壳": "Preview mode: downloading needs the desktop shell",
  // v0.2 任务管理与分类
  "全部": "All",
  "分类": "Categories",
  "连接数": "Connections",
  "全局限速": "Speed limit",
  "不限": "Unlimited",
  "同时下载": "Parallel",
  "完成后": "When done",
  "不处理": "Do nothing",
  "打开目录": "Open folder",
  "按类型分目录": "Save by type",
  "监视剪贴板": "Watch clipboard",
  "捕获链接": "Captured",
  "下载": "Download",
  "忽略": "Ignore",
  "开始": "Start",
  "重试 {n}/{max}": "Retry {n}/{max}",
  "限速 {rate}": "Limit {rate}",
  "导入文件": "Import",
  "从文件导入链接": "Import links",
  "文件里没有可用链接": "No links in that file",
  "导入 {n} 个链接": "Imported {n} links",
  "粘贴": "Paste",
  "视频": "Video",
  "音乐": "Music",
  "文档": "Docs",
  "压缩包": "Archives",
  "程序": "Apps",
  "图片": "Images",
  "其他": "Other",
  "{n} 连接": "{n} conns",
  "连接策略": "Threads",
  "智能": "Smart",
  "固定": "Fixed",
  "上限": "Max",
  "连接": "conns",
  "线程": "Threads",
  "/片": "/chunk",
  "段": "segments",
  // v0.2 任务管理与分类
};

const EN: Dict = { ...COMMON_EN, ...DOWNLOADER_EN };

export function useI18n() {
  const prefs = useSyncExternalStore(subscribe, getPrefs, getPrefs);
  const t = useCallback((zh: string, vars?: Vars) => translate(zh, vars, prefs.locale, EN), [prefs.locale]);
  const td = useCallback((text: string) => translateDynamic(text, prefs.locale, BACKEND_EN), [prefs.locale]);
  return { ...prefs, t, td, tag: localeTag(prefs.locale) };
}

/* ---------------- 偏好控件 ---------------- */

const NEXT_THEME: Record<ThemeMode, ThemeMode> = {
  dark: "light",
  light: "system",
  system: "dark",
};

function MoonIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" />
    </svg>
  );
}

function SunIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </svg>
  );
}

function SystemIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <rect x="3" y="4" width="18" height="13" rx="1" />
      <path d="M8 21h8M12 17v4" />
    </svg>
  );
}

function SlidersIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="17" r="2" />
    </svg>
  );
}

export function PreferencePanel({ variant = "inline" }: { variant?: "inline" | "popover" }) {
  const { theme, locale, t } = useI18n();
  const themes: ThemeMode[] = ["dark", "light", "system"];
  return (
    <div className={variant === "popover" ? "pref-pop" : "pref-inline"}>
      <div className="pref-section">
        <span className="grow">{t("外观")}</span>
        <div className="pref-seg">
          {themes.map((m) => (
            <button key={m} className={theme === m ? "on" : ""} onClick={() => setTheme(m)}>
              {m === "dark" ? t("黑夜") : m === "light" ? t("白昼") : t("跟随系统")}
            </button>
          ))}
        </div>
      </div>
      <div className="pref-section">
        <span className="grow">{t("语言")}</span>
        <div className="pref-seg">
          <button className={locale === "zh" ? "on" : ""} onClick={() => setLocale("zh")}>中文</button>
          <button className={locale === "en" ? "on" : ""} onClick={() => setLocale("en")}>English</button>
        </div>
      </div>
    </div>
  );
}

export function PreferenceControls() {
  const { theme, locale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const label = theme === "dark" ? t("外观：黑夜") : theme === "light" ? t("外观：白昼") : t("外观：跟随系统");

  return (
    <div className="pref-group" ref={ref}>
      <button className="pref-btn" title={label} aria-label={label} onClick={() => setTheme(NEXT_THEME[theme])}>
        {theme === "dark" ? <MoonIcon /> : theme === "light" ? <SunIcon /> : <SystemIcon />}
      </button>
      <button
        className="pref-btn mono"
        title={t("切换语言")}
        aria-label={t("切换语言")}
        onClick={() => setLocale(locale === "zh" ? "en" : "zh")}
      >
        {locale === "zh" ? "中" : "EN"}
      </button>
      <button className="pref-btn" title={t("外观")} aria-label={t("外观")} onClick={() => setOpen((v) => !v)}>
        <SlidersIcon />
      </button>
      {open && <PreferencePanel variant="popover" />}
    </div>
  );
}
