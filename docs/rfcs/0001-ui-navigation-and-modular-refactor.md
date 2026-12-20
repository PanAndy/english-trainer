# RFC 0001: 交互动线重构与零构建模块化升级

- **状态**: 已实施（Implemented）
- **日期**: 2026-12-13
- **涉及范围**: `app.py`、`index.html`、`static/style.css`、`static/app.js`、`AGENTS.md`

---

## 1. 背景与动机（Motivation）

项目初期采用单文件 `index.html`（~1,430 行）+ `FastAPI` 后端（`app.py`）实现了盲听、听力、跟读、连读四种听说训练模式，具备**零构建步骤（No build step）、零前端第三方依赖、零数据库**的轻量优势。随着日常练习深入（尤其是 20 分钟以上长视频播客与多页 PDF 文档场景），暴露出以下体验与维护痛点：

1. **三屏纵向滚屏动线割裂**：输入页、练习页、历史记录页以三个 `100vh` 纵向拼接并启用了 `scroll-snap-type: y proximity`，首屏看不到历史记录，练习页内缺少显式的「返回 / 换素材」入口。
2. **连读模式缺少进度与沉浸阅读控制**：长音频连读无时间进度条、暂停后重播会回到开头（早期已先行修复），且长文滚动时顶部控制栏容易滚出视野。
3. **控件未按素材与模式收敛**：视频素材播放真人原声时仍常驻无提示的「美音 / 英音」切换；连读模式下仍显示单句「循环」按钮。
4. **单音轨抢占导致连读无法无损查词**：全局共用单一 `HTMLAudioElement` 实例，点词发音会覆盖主音频源与播放进度；连读模式单击跳播与查生词音标缺乏共存机制。
5. **长篇纯文本 / PDF 连读首次合成耗时长**：上百句纯文本一次性拼成整段请求 `/api/tts`（Edge TTS），首包等待久且易触达单次合成长度限制。
6. **键盘盲操快捷键不统一**：盲听与跟读具备部分快捷键，但听力与连读缺少键盘控制，盲听输入框内也缺少免鼠标重听快捷键。
7. **历史记录仅存浏览器 `localStorage` 且删记录不清理磁盘**：换浏览器即丢失进度，删除视频历史时 `media/<vid>*` 下的 `.mp3` / `.vtt` 成为孤儿文件持续占用磁盘；同时前端单文件膨胀至 1,400+ 行。

---

## 2. 设计原则（Design Principles）

- **坚守零构建与零数据库**：不引入 React/Vue、Node/npm 构建链或 SQLite/外部数据库；直接采用浏览器原生加载的静态目录拆分（`index.html` + `static/style.css` + `static/app.js`）与后端原子写入的 `media/history.json`。
- **安全边界不退化**：仅静态挂载 `/static` 与 `/media` 子目录，绝不暴露仓库根目录下的 `azure_key.txt`、`cookies.txt`、`.env`，并屏蔽 `/media/history.json` 的静态直读。
- **存量数据零丢失**：前端首次启动自动将浏览器 `localStorage`（`et_history`）中的存量记录与进度合并迁移至后端 `media/history.json`，同时保留 `localStorage` 作为离线镜像兜底。

---

## 3. 架构与交互设计（Architecture & Detailed Design）

### 3.1 双视图导航动线（`#homeView` ↔ `#trainerView`）

移除原有的三屏纵向滚屏与全局 `scroll-snap-type`，改为显式双视图切换：

```mermaid
flowchart LR
  subgraph HomeView["首页视图 (#homeView)"]
    InputCard["新建练习卡片 (文本 / PDF / Word / 视频提取)"]
    ResumeBtn["继续刚才的练习 → (有活跃会话时展示)"]
    HistCard["历史记录卡片 (同屏直达 + 分页 + 删除联动清盘)"]
  end

  subgraph TrainerView["专注练习视图 (#trainerView)"]
    TopNav["顶栏 (← 换素材 + 素材类型徽标 + 标题)"]
    ModeTabs["四模式切换 (盲听 / 听力 / 跟读 / 连读)"]
    CtxControls["按需控制栏 (播放 + 条件口音 + 语速 + 条件循环)"]
    FlowDeck["连读沉浸区 (固定头 + 进度条 + 自动跟随/手动接管滚动视口)"]
    WordPop["独立查词音标浮层 (wordPlayer 独立音轨)"]
  end

  InputCard -->|"拆句 / 视频提取成功"| TrainerView
  HistCard -->|"点击任意历史条目"| TrainerView
  ResumeBtn -->|"原地恢复当前会话"| TrainerView
  TopNav -->|"← 换素材 (自动暂停并落盘进度)"| HomeView
```

### 3.2 连读沉浸视口：固定控制头 + 智能跟随滚动状态机

- **布局隔离**：在连读模式下（`#trainerView.flow-mode`），卡片高度锁定在单屏视口内（`max-height: calc(100dvh - 52px)`），上方顶栏、模式 Tab、控制栏与音频进度条（`#flowBar`）固定不动；下方正文 `#sentence` 作为独立滚动容器（`overflow-y: auto; overscroll-behavior: contain`）。
- **播放进度与暂停续播**：通过 `player._scope`（`flow` / `seg`）与 `state.flowTime` 精确维护连读播放会话，支持暂停原地续播、跨 Tab 切回恢复进度、拖动 `#flowSeek` 实时预览对应句与一键 `↺` 从头重播；音频未完成 `loadedmetadata` 时通过 `pendingSeek` 延迟安全定位。
- **自动跟随与滑鼠接管自动归位**：
  - **默认跟随**：高亮句/词推进时，自动平滑滚动容器，使当前朗读行保持在视口上 `32%` 的舒适阅读线（同词行内不重复触发动画，避免抖动）。
  - **手动接管**：监听 `wheel`、`touchmove`、右侧原生滚动条 `pointerdown + scroll` 及翻页键，用户主动滚屏时立即中断程序平滑滚动并让出控制权，右下角浮现「回到播放位置」胶囊按钮。
  - **2.5 秒无操作自动归位**：停止滚屏操作 `2500ms` 后自动平滑滚回当前播放高亮处并恢复跟随（若检测到用户正在拖选文本复制则自动顺延，不打断选词）。

### 3.3 双音轨隔离与连读双击查词

- 拆分两个独立的 `Audio` 实例：
  - `player`：专职负责单句朗读、视频原声片段与连读长音频。
  - `wordPlayer`：专职负责点词发音与音标弹层重听。
- **连读单击与双击解耦**：
  - **单击** `.fw`（180ms 轻量防抖，且无文本选区时）：跳到对应句/词时间戳继续连读。
  - **双击**正文任意英文单词：取消单击跳播计时器，自动暂停 `player`（完全保留 `player.src`、`player.currentTime` 与进度条总时长），弹出 `#pop` 展示本地 CMU 词典音标并由 `wordPlayer` 播报标准音；查完按 `Space` 即可原地无缝续播。

### 3.4 长篇纯文本 / PDF 分段流式连读（Chunked Flow TTS）

- 纯文本连读统一构建 `flowChunks`（每段上限 `8` 句或 `~750` 字符，统一以 `1.0x` 基准合成，语速由 `player.playbackRate` 实时控制）：
  - **短文本**自动合为 `1` 段，与整段合成等价。
  - **长文本/PDF** 首段（`< 1s`）合成完毕即刻开播并激活总进度条（未合成段按字符速率预估时长，合成后自动替换为真实 `duration`），同时后台预取下一段 `ci + 1`；当前段 `ended` 时无缝切入下一段，并支持跨段拖动进度条或点击任意单词即刻跳转加载目标段。

### 3.5 按需控件与四模式键盘快捷键

- **按需控件收敛**：
  - `#loopBtn`（单句循环）：仅在 `盲听 / 听力 / 跟读` 显示，`连读` 隐藏。
  - `#accentWrap`（美音/英音）：纯文本素材全程显示；视频素材在 `盲听 / 连读` 隐藏，在 `听力 / 跟读` 保留并附带 `查词/评测` 说明标签。
- **全局快捷键矩阵**（焦点在文本输入框时自动避让；焦点在滑块上时保留 `Space` 播/停）：

| 模式 | `Space` | `←` / `→` | `Enter` | 专属快捷键 |
|---|---|---|---|---|
| **盲听 (`blind`)** | 框外：播放 / 暂停 | 框外：上 / 下一句 | 框内：对比答案 → 下一句 | 框内 `Ctrl/Cmd + Space` 重听/暂停 |
| **听力 (`listen`)** | 播放 / 暂停 | 上一句 / 下一句 | 下一句 | 单击单词查音标 |
| **跟读 (`shadow`)** | 开始 / 停止录音 | 上一句 / 下一句 | 下一句 | `R` 键播放/暂停示范音 |
| **连读 (`flow`)** | 播放 / 暂停连读 | 快退 5s / 快进 5s | — | 双击任意单词查音标 |

### 3.6 后端历史持久化与孤儿媒体文件清理

- 新增 `media/history.json`（保留最近 50 条，通过临时文件 + `os.replace` 原子落盘，线程锁保护并发读写）：
  - `GET /api/history`：按 `updatedAt` 倒序返回历史记录。
  - `POST /api/history`：支持单条进度更新（含 `idxBy`、`flowTime`、`mode`）与首次 `entries` 批量合并迁移。
  - `DELETE /api/history/{entry_id}`：删除指定记录；当被删记录为 `video` 素材且剩余历史中无其他记录引用同一 `vid` 时，自动清理 `media/<vid>*` 下的 `.mp3` / `.vtt` 等媒体文件（严格正则校验 `^[a-f0-9]{8,16}` 与 `MEDIA.resolve()` 父目录边界，防止路径穿越）。

---

## 4. 目录结构变更对照

```text
english-trainer/
├── app.py               # [MODIFY] 新增 /api/history CRUD、孤儿媒体清理与 /static 挂载
├── index.html           # [MODIFY] 精简为 ~157 行双视图语义化 HTML (#homeView + #trainerView)
├── static/
│   ├── style.css        # [NEW] 独立样式表（双视图、连读固定头+独立滚动视口、快捷键样式）
│   └── app.js           # [NEW] 模块化前端逻辑（双音轨、分段连读 TTS、滚动状态机、快捷键、历史同步）
├── AGENTS.md            # [MODIFY] 更新静态文件结构说明
└── docs/
    └── rfcs/
        └── 0001-ui-navigation-and-modular-refactor.md  # [NEW] 本设计留存文档
```

---

## 5. 校验方式（Verification）

1. **静态与安全边界校验**：
   - `GET /`、`GET /static/style.css`、`GET /static/app.js` 返回 `200`；
   - `GET /azure_key.txt`、`GET /app.py`、`GET /.env`、`GET /media/history.json` 均返回 `404`；
   - `GET /media/<vid>.mp3` 带 `Range` 请求头返回 `206 Partial Content`。
2. **历史与磁盘清理校验**：
   - 浏览器存量 `localStorage` 首次打开自动合并至 `POST /api/history`；
   - 多条记录共享同一 `vid` 时删除其一不误删音频，最后一条引用删除后自动清理对应 `.mp3` / `.vtt`。
3. **前端交互状态机回归校验**：
   - `node --check static/app.js` 语法检查通过；
   - 覆盖双视图切换与 `flowTime` 记忆、按需控件显隐、连读暂停原地续播、进度条拖拽、双击查词 `wordPlayer` 音轨隔离、24+ 句长文本分段接力播放与跨段跳转、正文跟随滚动及滑鼠接管 2.5 秒自动恢复、四模式全局快捷键。
