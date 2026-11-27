# Shadowmoon Downloader

> 智能并发，最高 128 线程

单线程下载大文件太慢，多连接分段能跑满带宽——但并发高了反而会拖垮对端，所以做成自适应。

属于 **Shadowmoon** 桌面应用家族。每个应用都能单独使用，接入协作总线后可与其它应用联动 ——
散是满天星，聚是一个整体。

## 功能

- 多连接分段下载，可配置到 128 线程
- 断点续传与暂停恢复
- 批量粘贴 URL，排队下载
- 进度、速度、剩余时间实时显示

## 技术栈

- **外壳**：Tauri 2（Windows 原生窗口 + WebView2）
- **前端**：React 19 + TypeScript + Vite
- **后端**：Rust

网络层在 Rust 侧实现（分段 HTTP Range 请求），前端只做队列与展示。

## 开发

```bash
npm install

npm run dev        # 前端开发服务器，默认 http://localhost:1428
npm run tauri dev  # 启动桌面外壳（会自己拉起上面的 dev server）
```

后端测试：

```bash
cd src-tauri
cargo test
```

## 打包

```bash
npm run tauri build
```

产物在 `src-tauri/target/release/bundle/` 下（NSIS 安装包）。

## 许可

[MIT](LICENSE)
