# DSH Desktop

DeepSeek Harness 桌面版 —— 用 Electron 给 DSH 的 Web UI 套一层原生桌面壳。

> ⚠️ 这是一个**第三方封装**，非 deepseek-ai 官方产品。DSH 版权归 [deepseek-ai](https://github.com/deepseek-ai/deepseek-harness) 所有（MIT）。

## 原理

DSH 的"网页版"本质是 **本地 Node 服务（`dsh web`，默认 `127.0.0.1:3080`）+ 浏览器渲染的 UI**。
本应用不修改 DSH 任何代码，只负责：

1. 检测 `127.0.0.1:3080` 是否已有 DSH 服务在运行；有则直接复用；
2. 没有则以子进程拉起 `dsh web`（通过 `ELECTRON_RUN_AS_NODE` 复用 Electron 自带的 Node，不依赖系统 PATH）；
3. 等端口就绪后打开原生窗口加载 UI；关窗即清理子进程并退出。

## 前置要求

- **Node.js ≥ 18**（仅开发/构建时需要；打包后的安装程序无需 Node）
- **已配置好的 DSH 环境**：首次使用需先跑过一次 `dsh web` 完成 profile 初始化与模型配置（或直接复用你现有的 DSH 配置目录）

## 使用（开发版）

```bash
npm install      # 安装 electron 与 @deepseek-ai/dsh（首次需下载 Electron，较慢）
npm start        # 打开桌面窗口
```

自定义端口：`$env:DSH_PORT=9000; npm start`（PowerShell）

自动化验证（不开窗口，只验证后端能起来）：

```bash
npm run smoke
```

## 打包成安装程序

```bash
npm run dist          # 打包当前平台
npm run dist:win      # Windows 安装包 (NSIS .exe)
npm run dist:mac      # macOS (.dmg)
npm run dist:linux    # Linux (AppImage)
```

产物输出到 `dist/`。配置见 `package.json` 的 `build` 字段（appId、productName、target 等）。

## CI 自动构建

推送 `v*` tag 或手动触发 [GitHub Actions](.github/workflows/build.yml) 后，会在 Windows / macOS / Linux 三个 runner 上自动构建安装包：
- tag 推送 → 自动发布到 GitHub Release
- 手动触发（workflow_dispatch）→ 仅上传构建产物（artifacts）

## 项目结构

| 文件/目录 | 作用 |
|---|---|
| `main.js` | Electron 主进程：子进程管理、端口探测、窗口生命周期 |
| `package.json` | 依赖、脚本与 electron-builder 配置 |
| `.github/workflows/build.yml` | CI 三平台自动打包 |
| `LICENSE` | MIT |

## 常见问题

**Q: 打包后的安装程序能否脱离 Node 运行？**
能。`@deepseek-ai/dsh` 及其全部依赖通过 electron-builder 的 `extraResources` 放进应用包的 `resources/node_modules`（真实文件系统），dsh 后端由应用内置的 Node（Electron 自带，`--expose-internals`）启动。

**Q: 为什么不用 asar 打包 dsh 依赖？**
Node 的 ESM loader 无法从 `app.asar` 内解析模块（asar 支持仅对 CJS/fs 层生效），而 dsh 的 cordis-loader 用动态 `import()` 加载插件，因此依赖必须放在 asar 外的真实目录。这正是 `extraResources` 的用途。
