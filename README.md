# Peanuts DS

实时听题、自动作答的桌面面试辅助工具。你负责听题和临场发挥，它负责转写、检索、生成回答，并在需要时把问答框挂到屏幕边上。

面向真实技术面试场景：系统音频 / 麦克风转写、多模型流式回答、知识库引用、截图审题；桌面端提供托盘、共享隐身、Boss Key、可穿透悬浮窗；手机连接同一局域网即可打开专用答题视图，随时查看当前问题与答案。

<p align="center">
  <img src="https://img.shields.io/badge/license-CC%20BY--NC%204.0-284B63" alt="License" />
  <img src="https://img.shields.io/badge/python-3.10+-2A9D8F" alt="Python" />
  <img src="https://img.shields.io/badge/node-26+-E76F51" alt="Node" />
  <img src="https://img.shields.io/badge/react-18-264653" alt="React" />
  <img src="https://img.shields.io/badge/fastapi-WebSocket%20Streaming-F4A261" alt="FastAPI" />
  <img src="https://img.shields.io/badge/electron-47848F" alt="Electron" />
</p>

<p align="center">
  <img src="docs/screenshots/assist-demo.gif" alt="面试主流程演示 GIF：实时听题、自动作答、共享隐身、知识库引用" width="100%" />
  <br />
  <sub>仓库内原始视频文件保留在 <code>docs/screenshots/assist-demo.webm</code>。</sub>
</p>

## 功能亮点

| 场景 | 能力 |
| --- | --- |
| **实时面试** | 系统音频 / 麦克风转写，自动识别问题，多模型并行流式回答 |
| **手机伴侣** | 同一 WiFi 扫码打开答题视图，可添加到主屏幕（PWA）；中途加入也能看到正在生成的答案与实时转写 |
| **押题准备** | 按岗位 JD 结合简历生成 8–12 道预测面试题与回答要点，支持历史报告 |
| **卡壳补位** | 截图审题、识图模型分析、知识库引用本地笔记、剪贴板一键提问 |
| **桌面协同** | 共享隐身、Boss Key、托盘图标三态、鼠标可穿透悬浮窗、置顶看门狗 |
| **复盘与提升** | 面试复盘、模拟面试、知识点能力分析、求职看板、Offer 对比 |

## 面试主流程

1. 选择系统音频或麦克风，点击开始。
2. 左侧实时转写持续落字，系统自动识别“值得回答”的问题。
3. 右侧答案区按当前模型配置流式生成正式回答。
4. 需要审图时，可粘贴截图，把题目、代码片段或页面内容交给模型分析。
5. 开启知识库后，答案上方会显示引用角标，关联你的本地笔记或资料。
6. 空间紧张时，可用 `⌘⇧J / Ctrl+Shift+J` 折叠左侧实时转录面板，让回答区铺满。
7. 手机扫码进入答题视图后，答案会与桌面端同步刷新；桌面端悬浮窗默认鼠标穿透，`Ctrl/Cmd+1` 可切换。

## 主界面速览

<p align="center">
  <img src="docs/screenshots/assist-mode.png" alt="实时辅助主界面" width="100%" />
</p>

## 能力雷达

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>实时辅助</h3>
      <p>ASR 转写、自动识别问题、流式回答、截图审题、知识库引用、模型健康与 Token 统计；支持剪切板监听（默认关闭，点击提示条才提问）。</p>
    </td>
    <td width="50%" valign="top">
      <h3>手机答题视图</h3>
      <p>局域网扫码即可在手机上查看当前问题与答案；PWA 独立窗口、令牌持久化、晚加入自动补齐进行中内容，支持上滑暂停跟随、回底恢复。</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>桌面协同</h3>
      <p>共享隐身、Boss Key、托盘图标三态（显示 / 隐身 / 伪装）、可穿透悬浮窗、置顶看门狗、显示器热插拔恢复；<code>Ctrl/Cmd+1</code> 切换悬浮窗鼠标穿透。</p>
    </td>
    <td width="50%" valign="top">
      <h3>押题与训练</h3>
      <p>押题报告按 JD + 简历生成预测题与要点；模拟面试、面试复盘、问答记录、能力分析和薄弱点沉淀，把“答过的问题”变成“会讲的话题”。</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>求职材料</h3>
      <p>简历上传与摘要、JD 对照优化、求职看板、Offer 对比，把面试前后动作收在一个工具里。</p>
    </td>
    <td width="50%" valign="top">
      <h3>稳定性</h3>
      <p>音频设备热插拔自愈、失效音频流自动重开、后端启动就绪探针、应用内更新与摘要校验。</p>
    </td>
  </tr>
</table>

## 模块画廊

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/knowledge-map.png" alt="能力分析" /></td>
    <td width="50%"><img src="docs/screenshots/resume-optimizer.png" alt="简历优化" /></td>
  </tr>
  <tr>
    <td align="center"><strong>能力分析</strong><br /><sub>知识点趋势、问答沉淀、薄弱项复盘</sub></td>
    <td align="center"><strong>简历优化</strong><br /><sub>把简历和 JD 放到一起，输出更像“能投出去”的版本</sub></td>
  </tr>
</table>

## 功能总览

| 模块 | 现在能做什么 |
| --- | --- |
| **实时辅助** | ASR 转写 → 问题识别 → 多模型回答 → 截图审题 / 知识库引用；已完成答案可改写或用浏览器朗读，Whisper 闲置引擎切换后自动回收 |
| **手机答题视图** | 局域网扫码打开 `?view=answer`，可安装为 PWA；可手动触发电脑截屏审题，自动屏幕感知默认关闭 |
| **押题报告** | 输入岗位 JD，结合简历、已配置模型与启用时的知识库生成 8–12 道预测题（每题 3–5 要点），支持历史列表、查看与删除，保留最近 50 份 |
| **知识库** | 上传 `.md` / `.docx` / `.pdf`（优先 Markdown，召回质量更稳），支持检索测试、文档预览 / 全文阅读、最近命中和回答引用 |
| **面试复盘** | 录制真实问答、ASR 纠错、逐题分析、整场总结 |
| **模拟面试** | 基于岗位 / JD / 简历快照出题（可注入知识库上下文），支持文字 / WAV 语音回答、分维度点评、证据、参考答案、整场报告导出 Markdown、练习重点、历史会话恢复与弱项复练 |
| **能力分析** | 知识点标签、历史问答记录、薄弱点趋势 |
| **简历优化** | 上传简历，对照 JD 给出优化建议和改写方向 |
| **求职看板** | 表格 / Kanban、状态标签、拖拽排序、Offer 对比 |
| **桌面端** | 托盘三态、悬浮窗鼠标穿透与不透明度快捷切换、Boss Key、显示器热插拔恢复、音频设备自愈、应用内更新 |
| **设置中心** | 模型管理、STT 引擎、回答风格预设与提示词模板预览、主题、快捷键、截图区域、剪贴板监听等配置 |

## 技术结构

```mermaid
sequenceDiagram
    participant Entry as start.py / quick-start.py
    participant Client as Electron / Browser / 手机浏览器
    participant UI as React + Vite + Zustand
    participant API as FastAPI + WebSocket
    participant Capture as 音频 / 截图采集
    participant STT as STT 引擎
    participant LLM as LLM 路由
    participant KB as 知识库检索
    participant DB as SQLite / 本地存储

    Entry->>Client: 启动桌面模式或浏览器模式
    Client->>UI: 加载实时辅助 / 复盘 / 看板 / 答题视图等模块
    UI->>API: 读取配置、设备列表、历史数据
    API->>DB: 读取 config / resume / knowledge / jobs
    DB-->>API: 返回本地状态
    API-->>UI: REST 初始化结果

    UI->>API: 建立 WebSocket 会话
    UI->>API: 开始面试 / 截图审题 / 请求回答
    API->>Capture: 采集系统音频、麦克风或屏幕区域
    Capture->>STT: 音频流转写
    STT-->>API: 实时转录文本
    API->>KB: 按问题检索本地笔记
    KB->>DB: 读取索引与命中文档
    DB-->>KB: 返回相关片段
    KB-->>API: 返回引用结果
    API->>LLM: 组合转写、截图、知识库上下文
    LLM-->>API: 流式回答 / 复盘分析 / 简历建议 / 押题报告
    API->>DB: 持久化问答、配置、知识点与求职数据
    API-->>UI: 推送转录、答案、引用、状态更新
```

### 技术栈

| 层 | 技术 |
| --- | --- |
| **前端** | React 18 · TypeScript · Vite · Zustand · Tailwind CSS · Playwright |
| **后端** | Python 3.10+ · FastAPI · Uvicorn · WebSocket |
| **语音识别** | faster-whisper · 豆包 (Volcengine) · 通用 ASR (OpenAI-compatible) |
| **LLM** | OpenAI 兼容接口 · 多模型并行 · Think 推理 · 识图 |
| **存储** | SQLite · 本地简历历史 · 知识库索引 |
| **桌面** | Electron · electron-builder / NSIS |

## 快速开始

### 1. 准备环境

- Python `3.10+`
- Node.js `26+`

### 2. 安装依赖

```bash
git clone https://github.com/Checkzsy/interview-assistant.git
cd interview-assistant

pip install -r backend/requirements.txt

cd frontend
npm install
npm run build
cd ..

cp backend/config.example.json backend/config.json
```

### 3. 配置模型

- 编辑 `backend/config.json`
- 填入你要使用的模型 API Key / Base URL / 模型名
- 如果要启用识图、知识库、豆包语音识别，也在这里一并配置

参考文档：

- [配置说明](docs/配置说明.md)
- [使用说明](docs/使用说明.md)
- [API 密钥与模型](docs/API密钥与模型.md)
- [音频配置](docs/音频配置.md)
- [豆包语音识别](docs/豆包语音识别.md)

### 4. 启动应用

Windows 下最简单的方式：

```bat
启动.bat
```

双击即可——脚本会自动定位项目目录、安装依赖并拉起桌面应用，命令行窗口在加载完成后自动隐藏。

命令行方式：

```bash
python quick-start.py           # 一键启动：装依赖 + 桌面模式（推荐）
python start.py                 # 桌面模式（Electron 窗口）
python start.py --mode network  # 浏览器模式，默认 http://localhost:18080
```

补充说明：

- 首次启动如果前端尚未构建，`start.py` 会自动安装并构建前端，因此本机需要 Node.js `26+`。
- `python quick-start.py --skip-install` 适合已经构建过前端、想快速打开桌面模式的场景。
- 只想在浏览器里体验时，可直接用 `--mode network`；手机连接同一局域网后可直接访问对应地址（默认需要令牌，见启动日志中的二维码/链接）。
- **AMD 显卡（ROCm）用户**：本地 Whisper 的设备探测已按 ctranslate2 实际支持情况修正，无需额外配置；如遇 STT 加载异常，确认 faster-whisper / ctranslate2 已正确安装即可。

## 手机答题视图

- 桌面端设置页 / 主界面提供局域网二维码，手机扫码即可打开答题视图。
- 支持「添加到主屏幕」以独立窗口打开（PWA），令牌会同时保存在会话与本地存储，重新打开无需重新扫码。
- 手机中途加入也能立即看到正在生成的答案与实时转写；上滑可暂停自动跟随，回到底部恢复。
- 手机端不加载包含模型密钥的完整配置，只复用问答流。

## 打包与发布 Windows 安装包

本地构建命令：

```bash
cd frontend
npm ci
npm run build

cd ../desktop
npm ci
npm run dist
```

输出目录为 `desktop/dist/`，其中包含 NSIS `.exe` 安装包。Git push 本身不会生成或上传 EXE。

### 发布 EXE

正式发布由 `.github/workflows/release-windows.yml` 执行。发布前：

1. 将 `desktop/package.json` 的 `version` 更新为稳定的 `X.Y.Z`。
2. 提交版本变更。
3. 创建并推送完全匹配的 tag：

```bash
git tag vX.Y.Z
git push origin vX.Y.Z
```

Windows workflow 会校验 tag 与 `desktop/package.json` 版本一致，在 `windows-latest` 上构建前端、PyInstaller 后端和 NSIS 安装包，执行打包内容与后端启动冒烟校验，并把 `.exe` 发布到对应 GitHub Release。预发布 tag（例如 `v1.3.0-beta`）会被拒绝。

### 应用内更新

已安装的桌面版会在启动约 5 秒后检查 GitHub 最新稳定 Release。发现更高版本且 Release 含 `.exe` 时，应用只提示一次“发现新版本”桌面 Toast；同一版本重启不会重复提示。用户仍需打开设置页，在“检查更新”卡片中手动下载并确认安装，应用不会自动下载或静默安装。

更新器下载完成后，按设置页「静默安装」开关决定安装方式，并优雅退出旧应用：

- **开启（默认）**：以 `/S --updated --force-run` 静默升级到当前安装位置，装完自动重启。
- **关闭**：弹出安装向导，可改选安装位置；装到新位置时先卸载旧位置再安装。

两种方式下运行时数据都不受影响（见下节）。网络检查失败不会阻断正常启动。

### 安装覆盖与数据保留

升级身份由 `appId` 与包名决定：`appId` 固定为 `com.interviewassistant.desktop`，包名固定为 `interview-assistant-desktop`（`userData` 目录名），NSIS 为 `oneClick: false`、`perMachine: false`。`productName`（当前为 `Peanuts DS`）只影响安装目录、开始菜单与安装包文件名，可以随版本更名。在该身份不变且版本号递增时，新版 EXE 会按同一 per-user 安装身份升级原安装，而不是创建并存安装。安装向导会从注册表 `InstallLocation` 读到已有安装目录并作为默认值，因此「同位置升级」是默认路径。

运行时数据与配置（包括快捷键）写入 Electron `userData` 目录，不写入安装目录，因此升级和换安装位置都保留这些数据：卸载器始终带 `--updated`，且项目未定义 `DELETE_APP_DATA_ON_UNINSTALL`，`config.json` 与五个 SQLite 库不会随旧安装目录一起删除。首次发布或修改安装配置后，请按 [`docs/release/windows-upgrade-checklist.md`](docs/release/windows-upgrade-checklist.md) 在真实 Windows 环境验证覆盖安装和数据保留；静态测试不能替代该验证。

### 当前打包边界

- 使用 electron-builder / NSIS，默认 per-user 安装。
- Electron 壳、前端 `dist` 和后端可执行文件会进入安装包。
- 安装包内置 PyInstaller 打好的独立后端 `resources/backend/backend.exe`，目标机器无需 Python。
- 安装包同时内置 faster-whisper 的 `base` 模型（约 145MB，`resources/backend/_internal/assets/whisper-base`），首次使用 STT 无需联网；`small` / `medium` / `large-v3` 不内置，仍按需从 Hugging Face 下载。
- 模型权重不入库：构建时由 `backend/scripts/bundle_whisper_base.py stage` 下载到 `backend/assets/whisper-base/`（已 gitignore），再由现有 `--add-data` 打进后端；打包后 workflow 会校验产物并做一次离线冒烟转写，缺模型直接失败，不会发布出只有壳的安装包。
- 打包链会先执行 `npm run build:backend`（PyInstaller），再把产物放入 `resources/backend`。
- 构建机需要安装后端依赖和 PyInstaller；脚本会排除与项目无关的重型依赖（torch/pandas/scipy 等）。
- 安装包未做 Authenticode 签名，Windows SmartScreen 可能提示风险。
- 若只需验证目录布局，可在 `desktop/` 执行 `npm run dist:dir`。

## 开发

```bash
cd frontend && npm run dev
cd backend && python -m uvicorn main:app --host 127.0.0.1 --port 18080 --reload

cd frontend && npm test
python -m pytest backend/tests -q
```

开发模式提示：本地直接跑后端时默认不启用鉴权，`npm run dev` 的 Vite 代理可以直接访问
`http://localhost:18080`。只有 `python start.py --mode network`、`IA_AUTH_ENABLE=1`
或设置了 `IA_AUTH_TOKEN` 时，才会要求局域网请求携带 token。

## README 素材更新

```bash
cd frontend
npx playwright install chromium   # 首次执行需要
npm run screenshots:readme
npm run demo:readme
```

生成结果会输出到 `docs/screenshots/`：

- `assist-demo.webm`：主流程原始视频素材
- `assist-demo-poster.png`：视频封面
- `assist-demo.gif`：README 顶部实际使用的 GIF 演示
- `assist-mode.png`：实时辅助界面
- `knowledge-map.png`：能力分析
- `resume-optimizer.png`：简历优化

更多说明见 [docs/screenshots/README.md](docs/screenshots/README.md)。

## 项目结构

```text
interview-assistant/
├── start.py
├── quick-start.py
├── backend/
│   ├── main.py
│   ├── api/
│   ├── core/
│   ├── services/
│   └── tests/
├── frontend/
│   ├── src/
│   ├── scripts/
│   └── package.json
├── desktop/
└── docs/
```

## 常见问题

- **Node / npm 报错**：请确认 Node.js 版本为 `26+`；Windows 下若用 fnm 管理 Node，脚本已自动优先使用 `npm.cmd` / `npx.cmd`（规避 `WinError 193`）。
- **双击 启动.bat 无反应**：确认双击后弹出的控制台内容；若提示找不到 python，请将 Python 加入 PATH 后重试。
- **Electron 下载慢**：可先设置 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`，再进入 `desktop/` 执行 `npm install`。
- **macOS 下 sounddevice 安装失败**：先执行 `brew install portaudio`。
- **Whisper 模型下载慢**：`base` 已内置在安装包中，无需下载；只有在切换 `small` / `medium` / `large-v3` 时才需要联网，可设置 `export HF_ENDPOINT=https://hf-mirror.com`。
- **端口冲突**：可改用 `python start.py --port 9090`。
- **手机打不开答题页**：确认手机与电脑在同一 WiFi，使用设置页展示的局域网地址（带 token）；公司网络隔离客户端互访时会失败。

## 开源协议与免责

- **协议**：[CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/)
- **免责**：项目仅供学习研究，请勿用于学术不端、违规考试或其他不合规场景；使用后果自行承担。

## 致谢

本项目基于开源项目 [powAu3/interview-assistant](https://github.com/powAu3/interview-assistant)（CC BY-NC 4.0）二次开发与增强，感谢上游作者的贡献。

## 赞赏

若喜欢本项目可以请我喝一杯咖啡：

<p align="center">
  <img src="docs/assets/wechat-pay.png" alt="微信赞赏码" width="260" />
</p>
