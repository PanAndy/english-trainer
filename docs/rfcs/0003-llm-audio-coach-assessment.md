# RFC 0003: 跟读模式「AI 教练」双音轨多模态评分与 A/B 对比回放

- **状态**: 已实施（Implemented）
- **日期**: 2026-12-13
- **涉及范围**: `app.py`、`index.html`、`static/style.css`、`static/app.js`、`AGENTS.md`、`docs/SETUP.md`、`docs/plans/0001-llm-audio-coach-assessment.md`

---

## 1. 背景与问题（Problem / Motivation）

此前跟读模式（`shadow`）仅提供两套评分引擎，在日常影子跟读中存在 4 个核心痛点：

1. **缺少中文纠音解释与连读指导**：`Azure 精准` 仅输出数值分与音素符号，学习者知道扣分却不知道口型、重音与连读该怎么改；且 Free F0 每月 5 小时额度有限。
2. **未利用视频素材自带的真人原声参照**：练播客/YouTube 视频时，本地 `media/` 已经缓存了高质量真人原声，但评分只传了参考文本，未将原句真实语调与弱读节奏纳入对比。
3. **听不到自己刚才录了什么**：录完打分后录音 Blob 立即丢弃，学习者无法回放自己的声音，更无法与原声前后 A/B 对比听出语调差。
4. **缺少语速/时长与同句进步反馈**：反复练同一句时看不到分差变化，也看不到与原声的时长/语速差距；且当句中包含数字（如 `"Almost 4 years later"`）时，旧前端按数组下标逐词上色会出现偏移。

---

## 2. 设计与变更（Design & Changes）

基于调研设计文档 `docs/plans/0001-llm-audio-coach-assessment.md`，引入第 3 套评分引擎 **「AI 教练」**，并将 3 项通用跟读 UX 能力（录音回放与 A/B 对比、同句进步对比、原声/录音时长对比）共享给全部 3 套引擎。

```mermaid
flowchart TD
  Rec["用户录音 (webm/ogg)"] --> Blob["保留前端 Blob URL\n(仅本句有效, 切句/重录 revoke)"]
  Blob --> Eng{"评分引擎"}
  Eng -->|"Azure 精准"| Az["POST /api/assess"]
  Eng -->|"基础(免费无限)"| Wh["POST /api/transcribe"]
  Eng -->|"AI 教练"| LLM["POST /api/assess-llm"]

  LLM --> Convert["ffmpeg 转用户录音\n16kHz mono PCM WAV"]
  LLM --> Check{"视频素材且含\naudio_url + ref_start/end?"}
  Check -->|"是"| Slice["ffmpeg 切原句参考音频\n(严格校验 media/ 路径, <=30s)"]
  Check -->|"否 (纯文本)"| Single["单音轨模式\ncompared_with_ref=false"]
  Slice --> Dual["双音轨模式\nAudio 1 原声 + Audio 2 录音"]
  Dual --> API["OpenAI /chat/completions\ninput_audio (wav base64)"]
  Single --> API
  API --> Norm["JSON 提取 + 分数夹紧\n+ reference_text 逐词对齐"]
  Norm --> UI["统一评分卡片 + 中文教练卡\n+ 时长/进步徽章 + A/B 对比回放条"]
  Az --> UI
  Wh --> UI
```

### 2.1 后端变更（`app.py`）

坚持**零新增第三方依赖**（仅复用 Python 标准库 `urllib.request`、`wave` 与现有 `ffmpeg`）：

- **配置管理（热读取）**：
  - 新增 `LLM_CONFIG_FILE = ENV_DIR / "llm_config.json"`，通过 `_get_llm_config()` 每次请求现读，支持环境变量 `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` / `LLM_TIMEOUT` 覆盖。
  - 新增 `GET /api/config/llm`（不泄露 `api_key`，仅返回 `configured`、`base_url`、`model`、`timeout`）与 `POST /api/config/llm`（写入 `.env/llm_config.json`）。
  - 扩展 `GET /api/health` 返回 `"llm"`（bool）与 `"llm_model"`。
- **视频原句安全切片（`_slice_ref_wav16k`）**：
  - 严格校验 `audio_url` 必须以 `/media/` 开头、仅取纯文件名并验证 `resolved.parent == MEDIA.resolve()`，防止路径穿越；
  - 前后各留 `0.12s` 余量，切片上限 `30s`，输出 16kHz 单声道 WAV；切片失败自动降级为单音轨评测而不中断请求。
- **多模态双音轨评测（`_assess_llm` & `POST /api/assess-llm`）**：
  - 视频素材发送 2 段 `input_audio`（`Audio 1` 原声 + `Audio 2` 用户录音），纯文本发送 1 段；
  - 健壮解析输出：支持剥离 Markdown JSON fence、夹紧 0–100 分数、规范化 `error` 枚举、按 `reference_text` 逐词顺序对齐补齐 `words[]` 与中文 `tip`；
  - 显式检测不支持音频或网关把音频降级成占位符（如 `[attachment audio/wav]`）的情况并返回友好中文提示；
  - 补充 `durations: {ref_sec, user_sec}`（标准库 `wave` 计算）并同步为 `/api/assess`、`/api/transcribe` 补上 `user_sec`。

### 2.2 前端变更（`index.html`、`static/style.css`、`static/app.js`）

- **三引擎切换与持久化**：
  - `index.html` 在 `#engSeg` 新增 `<button data-eng="llm">AI 教练</button>`；CSS/JS 静态资源版本升级至 `?v=4`。
  - `static/app.js` 使用 `localStorage['et_assess_engine']` 持久化引擎选择（默认 `azure`，跨刷新保留）。
- **第 3 条独立音频轨与 A/B 对比回放**：
  - 新增 `recPlayer = new Audio()`，与主播放轨 `player`、查词轨 `wordPlayer` 完全隔离；
  - 在 `player` 的 `ended` 与 `timeupdate`（`_stopAt` 到点）中增加一次性回调 `player._onSegDone`，实现 **「⇄ 原声/我 对比听」**（播放原句 → 间隔 `400ms` → 自动播放用户录音），支持随时打断；
  - 切句、重录、切模式、回首页时统一调用 `clearLastRec()` 停止回放并 `URL.revokeObjectURL()` 防止内存泄漏。
- **统一评分卡片升级**：
  - **数字不偏移逐词上色**：`renderAssess()` 改为顺序归一化匹配（`rCursor` 前瞻窗口），彻底修复 `"Almost 4 years later"` 等含数字句子的标色偏移；
  - **AI 教练中文点评卡**：展示 `已对比视频原声` / `纯文本单音轨` 标识、总评、重点改进清单与 `linking_guide` 连读重音标示；点击任意词片直接展示中文 `tip` 并通过 `wordPlayer` 朗读标准读音；
  - **语速时长与同句进步对比**：渲染 `原声 X.Xs · 你 Y.Ys` 徽章，以及基于内存 `shadowAttempts` Map 记录的 `第 N 遍 · 较上次 ±X 分` 徽章（全 3 套引擎共享）。

---

## 3. 影响分析（Impact Analysis）

- **向后兼容性**：
  - 原有 `POST /api/assess`、`POST /api/transcribe`、`GET /api/health` 仅做向后兼容字段新增（`durations`、`llm`、`llm_model`），不影响旧调用方；
  - 未配置 `.env/llm_config.json` 时，`/api/health` 返回 `"llm": false`，选择「AI 教练」会展示温和配置提示并保留录音回放，不影响 `Azure 精准` 与 `基础(免费无限)` 的原有使用。
- **依赖与部署**：
  - `requirements.txt` 零变更，不触碰任何 pinned 依赖（`ctranslate2==4.4.0`、`numpy==1.26.4`）。
- **安全与隐私**：
  - `.env/llm_config.json` 位于 `.gitignore` 已忽略的 `.env/` 目录内，代码不记录密钥，API 不回传 `api_key`；
  - `audio_url` 路径穿越防护已通过专项单测覆盖。
- **性能与延迟**：
  - 本地 `ffmpeg` 切片与 `wave` 时长读取耗时 `< 150ms`；多模态双音轨大模型推理耗时约 `5–25s`（默认超时 `60s`），仅在用户主动切换至「AI 教练」时触发，不影响其他模式。

---

## 4. 验证与测试（Verification）

### 4.1 自动化测试（Mock 单元 + 前端 VM + 全量历史回归）

| 测试脚本 | 覆盖点 | 结果 |
|---|---|---|
| `node --check static/app.js` | 前端语法检查 | 通过 |
| `test_llm_assess_unit.py` | `.env/llm_config.json` 热加载、`/api/health` 与 `/api/config/llm` 不泄露密钥、视频双音轨切片与 2 块 `input_audio`、纯文本单音轨降级、路径穿越拦截、无音频能力占位符检测 | **5/5 通过** |
| `test_frontend_llm_coach.mjs` | 三引擎持久化、含数字句逐词上色不偏移、教练卡片/词片中文提示、`wordPlayer` 标准读音、A/B 对比自动衔接（`_stopAt -> 400ms -> recPlayer`）、同句进步分差与 `revokeObjectURL` 清理 | **全部通过** |
| `test_backend_refactor.py` | 静态路由安全、Range 206、History CRUD 与孤儿清理回归 | **3/3 通过** |
| `test_frontend_refactor.mjs` | 双视图导航、查词双音轨、连读长文本分段流式 TTS 回归 | **6/6 通过** |
| `test_vtt_split.py` | VTT 词级解析、全平台断句与 `/resplit` 回归 | **全部通过** |

### 4.2 真实多模态音频端点双音轨端到端测试

使用本地真实播客音频 `media/12c0168817.mp3` 第 1 句（`0.04s–5.48s`）作为原声参考，人为截断末尾 5 词（`it a lot of credence`）模拟漏读录音，调用 `POST /api/assess-llm` 直连支持 `input_audio` 的 OpenAI 协议多模态端点：

- **耗时**：`25.10s`，HTTP `200`，`ok: true`，`compared_with_ref: true`
- **时长对比**：`durations: { ref_sec: 5.69, user_sec: 4.88 }`
- **精准漏词检出**：准确识别录音在 `gave` 处截断，标记 `gave`（`78` / `Mispronunciation`，提示词尾 `/v/` 不完整）及 `it / a / lot / of / credence`（全部 `0` / `Omission`，其中 `credence` 给出 `/ˈkriːdəns/` 重音与句末降调建议）
- **教练输出**：生成中文总评、3 条按优先级排序的纠音建议与完整连读重音标示（`When PEOple STARted CALLing for‿an A-I PAUSE...`）。
