# Plan 0001: 跟读模式接入「AI 教练」多模态音频评分引擎（支持视频原声双音轨对比）

- **状态**: 已实施（详见 `docs/rfcs/0003-llm-audio-coach-assessment.md`）
- **日期**: 2026-12-13
- **拟涉及范围**: `app.py`、`index.html`、`static/style.css`、`static/app.js`、`AGENTS.md`、`docs/SETUP.md`（实施完成后归档至 `docs/rfcs/0003-llm-audio-coach-assessment.md`）

---

## 1. 背景与目标（Goal）

当前跟读模式（`shadow`）提供两套评分引擎：
- **`Azure 精准`**：基于微软声学强制对齐与音素级打分，客观稳定但只输出数值、无中文纠音解释，且受 Free F0 每月 5 小时额度限制。
- **`基础(免费无限)`**：基于本地 Whisper 纯文字匹配，无法评估发音、重音、连读与语调。

本项目支持接入兼容 OpenAI `chat/completions` 协议的多模态音频端点（支持原生 `input_audio` WAV 输入）。本次设计旨在新增第 3 套评分引擎——**「AI 教练」**：
1. 完整兼容现有四维分数与逐词标色 UI，同时提供**中文口语私教级纠音建议**（重音、吞音、元音/辅音口型、连读与节奏）；
2. 在**视频素材**跟读场景下，默认启用**「视频原句真人原声 vs 用户跟读录音」双音轨对比评测**，让大模型直接对照原播客/视频的真实语调、弱读与停顿节奏给出针对性指导；
3. 在**纯文本素材**（无视频原声）场景下，自动降级为「用户录音 + 目标文本 + 口音偏好」单音轨评测。

---

## 2. GitHub 同类项目调研与设计借鉴

在敲定最终方案前，调研了 GitHub 上代表性的影子跟读（Shadowing）、多模态音频评测与口语教练开源项目：

### 2.1 代表项目梳理

| 类别 | 项目 | 核心特点 | 对本项目的启发 |
|---|---|---|---|
| **跟读与原声对照** | [Dthurow/SpeechShadowing](https://github.com/Dthurow/SpeechShadowing) | 桌面端跟读训练，主打**原声与用户录音前后连播对比（Back-to-Back A/B Replay）**与静音自动切句 | 让学习者亲耳听出语调与节奏差，比干看分数更直观 |
| **本地录音与回放** | [vikonix/Mimora](https://github.com/vikonix/Mimora) / [alisolphp/EchoTalk](https://github.com/alisolphp/EchoTalk) | 离线/PWA 影子跟读，支持**本地录音回放、原声对比、单句练习遍数计数**及 LLM 教练分析 | 保留当次录音回听，并记录单句重复练习的进步正反馈 |
| **YouTube 跟读平台** | [yo-WASSUP/Good-Scriber](https://github.com/yo-WASSUP/Good-Scriber) | YouTube 链接切句精听 + 跟读打分（准确度/流利度/完整度 + 问题词高亮） | 与本项目定位相近，验证了“视频原句 + 多维打分”主链路 |
| **声学 + LLM 教练** | [pwenker/pronunciation_trainer](https://github.com/pwenker/pronunciation_trainer) / [shreyansh-singh74/TalkFlow](https://github.com/shreyansh-singh74/TalkFlow) | 强调纯 ASR 文字匹配会“脑补纠错”掩盖发音缺陷，采用音频直接特征 + LLM 生成口型/纠音指导 | 印证了必须传原始 WAV 音频，并在 Prompt 中禁止看答案脑补 |
| **官方多模态范式** | [openai/openai-cookbook](https://github.com/openai/openai-cookbook)（Audio） | 官方 `input_audio` 多模态评测范式，评估语速、停顿、重音与清晰度 | 直接采用标准 `chat/completions` `input_audio` WAV 协议 |
| **自托管声学引擎** | [OpenPronounce/OpenPronounce](https://github.com/OpenPronounce/OpenPronounce) | 开源自托管发音评分引擎（类似开源版 Azure） | 可作为远期离线替代 Azure 的备选方案，当前阶段无需引入重模型 |

> **差异化优势**：多数开源项目仅把**用户单条录音**送给大模型，而本项目在视频素材场景下直接将**「原句真人原声 + 用户录音」双音轨**一并喂给多模态音频模型，实现真正的声学对照点评。

### 2.2 本次吸收落地的 3 项高性价比借鉴设计

1. **「听我的录音」+「原声 ↔ 我 A/B 对比连播」**：录音上传评分后不再丢弃音频 `blob`，保留为当前句的临时 `blob URL`（切句/换素材时自动 `revokeObjectURL` 释放），在评分结果顶部提供 `▶ 听我的录音` 与 `⇄ 原声/我 对比听`（先播原句、间隔 `0.4s` 紧接播用户录音），**Azure / AI 教练 / 基础三套引擎均可共享**。
2. **同句重录进步正反馈**：前端内存按句子记录本次练习的遍数与上一遍综合得分，同句反复打磨时在得分旁展示轻量变化标签（如 `第 2 遍 · 较上次 +7 分`）。
3. **原声 vs 录音时长/节奏直观对比**：后端直接由 16kHz 16-bit PCM WAV 音频字节长度算出精确时长（零额外 `ffmpeg` 开销），在结果中返回并展示如 `原声 4.2s · 你 5.1s`，一眼看出语速偏慢或停顿过多的问题。

---

## 3. 三个评分引擎的分工定位

| 引擎 | 底层能力 | 核心优势 | 适用场景 |
|---|---|---|---|
| **Azure 精准** | 微软声学强制对齐 | 音素级 0–100 客观稳定打分 | 精细抠单个音素准确度 |
| **AI 教练（新增）** | OpenAI 协议多模态音频模型 | 原生听音 + **视频原声双音轨对比** + 中文实操纠音与连读指导，不耗 Azure 额度 | 日常跟读纠音、模仿真实语调与连读节奏 |
| **基础(免费无限)** | 本地 Whisper 离线转写 | 零网络/零外部服务依赖 | 离线环境或快速核对漏词 |

---

## 4. 总体架构与双音轨对比流程

```mermaid
flowchart LR
  subgraph Frontend["前端跟读模式 (static/app.js)"]
    EngineSel["引擎切换 (Azure 精准 / AI 教练 / 基础)"]
    Rec["MediaRecorder 录制用户跟读音频"]
    Post["POST /api/assess-llm\n(audio + reference_text + accent\n+ 可选 audio_url / start / end)"]
    Render["复用四维得分卡 + 逐词中文 Tip\n+ 新增 AI 教练点评卡片"]
  end

  subgraph Backend["后端服务 (app.py)"]
    UserWav["ffmpeg 转码用户录音\n→ 16kHz 单声道 WAV (Audio B)"]
    RefCheck{"是否为视频素材且\n有合法本地 media 音频?"}
    RefWav["ffmpeg 按 [start, end] 裁切原声\n→ 16kHz 单声道 WAV (Audio A)"]
    Prompt["组装多模态消息\n(System 严尺 Prompt + Audio A + Audio B)"]
    LLM["OpenAI 协议多模态端点\n(base_url + model 配置于 .env/llm_config.json)"]
    Parse["JSON 剥壳 / 校验 / 兜底规整"]
  end

  EngineSel --> Rec --> Post --> UserWav --> RefCheck
  RefCheck -->|"是 (视频素材)"| RefWav --> Prompt
  RefCheck -->|"否 (纯文本素材)"| Prompt
  Prompt --> LLM --> Parse --> Render
```

---

## 5. 配置管理与安全边界（`.env/llm_config.json`）

延续本仓库将密钥与环境配置集中放在 git-ignored `.env/` 目录下的约束（与 `.env/azure_key.txt`、`.env/www.youtube.com_cookies.txt` 保持一致）：

- **配置文件路径**：`.env/llm_config.json`（已被 `.gitignore` 中的 `.env` 忽略，**绝不提交入库**）。
- **配置结构示例**：
  ```json
  {
    "base_url": "http://127.0.0.1:8080/v1",
    "api_key": "<YOUR_API_KEY>",
    "model": "gpt-4o-audio-preview",
    "timeout": 45
  }
  ```
- **环境变量优先级**：若设置了 `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` / `LLM_TIMEOUT`，则环境变量优先覆盖文件配置；启动时自动加载，同时允许动态读取或提供 `GET /api/config/llm`（仅返回 `configured`、`base_url`、`model`，绝不回显 `api_key`）。
- **健康检查扩展**：`GET /api/health` 新增 `"llm": bool(...)` 字段，便于前端判断当前是否已配置 AI 教练引擎。

---

## 6. 后端接口与实现设计（`app.py`）

### 6.1 新增接口：`POST /api/assess-llm`

- **请求类型**：`multipart/form-data`
- **请求字段**：
  - `audio`（必填）：用户录制的跟读音频（`webm` / `ogg` / `wav`）。
  - `reference_text`（必填）：当前练习句的英文原文。
  - `accent`（选填，默认 `en-US`）：目标口音参考（`en-US` / `en-GB`）。
  - `audio_url`（选填，视频素材传入）：如 `/media/12c0168817.mp3`。
  - `ref_start` / `ref_end`（选填，视频素材传入，单位秒）：当前句在视频原声中的起止时间。

### 6.2 视频原声安全裁切（`_slice_ref_wav16k`） 与时长计算

- **路径安全校验**：仅允许 `/media/<filename>` 格式，且通过 `Path.resolve()` 严格校验文件位于 `MEDIA.resolve()` 目录内，防止任意路径读取。
- **裁切范围保护**：
  - 起止区间合法性校验（`0 <= ref_start < ref_end`），单句原声最长限制在 `30` 秒以内（防止异常时间戳导致超大音频 payload）；
  - 使用 `ffmpeg -y -ss <start> -t <dur> -i <media_mp3> -ar 16000 -ac 1 -f wav <tmp_wav>` 极速裁切（耗时约 `20–50ms`）；
  - 若原声裁切失败（如媒体文件已被删），**不阻断评分**，自动静默退化为单音轨模式（仅传用户录音）。
- **精确时长计算（零额外开销）**：利用 Python 标准库 `wave` 模块读取 16kHz PCM WAV 帧数/采样率，直接算出 `user_sec`（用户录音时长）与 `ref_sec`（原声片段时长，纯文本素材为 `null`），一并返回前端用于节奏对比。
- **临时文件清理**：所有临时 WAV 文件统一在 `finally` 块中 `os.unlink`，确保不留磁盘垃圾。

### 6.3 发送给多模态音频模型的多模态消息格式

- **视频双音轨模式（存在原声 WAV）**：
  - `content` 数组顺序明确标注两段音频角色：
    1. `{"type": "text", "text": "Reference text: ...\nAudio 1 is the native reference clip from the video:"}`
    2. `{"type": "input_audio", "input_audio": {"data": "<ref_b64>", "format": "wav"}}`
    3. `{"type": "text", "text": "Audio 2 is the learner's shadowing recording. Compare Audio 2 directly against Audio 1 and the reference text:"}`
    4. `{"type": "input_audio", "input_audio": {"data": "<user_b64>", "format": "wav"}}`
- **文本单音轨模式（无原声）**：
  - 只传 `reference_text` + 目标口音（`en-US` / `en-GB`）+ 用户的 `input_audio`。

### 6.4 Prompt 防坑与严格输出 Schema

为避免大模型常见通病（看答案脑补转写、老好人一律打 95 分、输出长篇大论），System Prompt 强制约定：
1. **忠实听写**：必须先独立听写用户真实说出的内容（保留漏词、错词、重复、卡顿），严禁抄写 `reference_text` 充当 `recognized`。
2. **明确分档标尺**：
   - `90–100`：清晰自然，重音/连读/语调接近原声或母语者；
   - `75–89`：整体清晰可懂，有局部口音、重音偏差或节奏偏平；
   - `60–74`：多处明显误读、漏词或卡顿，影响理解流畅度；
   - `< 60`：大段漏读、严重听不清或基本未跟上。
3. **双音轨对比指令**（视频素材开启）：明确要求对比原声与用户录音在**语调升降、重读词、弱读连读、停顿位置**上的具体差异，用简练中文给出最值得优先改进的 **2–3 条**建议。
4. **严格返回 JSON（无 Markdown 围栏）**：

```json
{
  "ok": true,
  "engine": "llm",
  "compared_with_ref": true,
  "durations": {
    "ref_sec": 4.2,
    "user_sec": 5.1
  },
  "recognized": "模型实际听到的用户朗读文本",
  "scores": {
    "pronunciation": 84.0,
    "accuracy": 86.0,
    "fluency": 82.0,
    "completeness": 95.0,
    "prosody": 79.0
  },
  "words": [
    {
      "word": "conversation",
      "accuracy": 65.0,
      "error": "Mispronunciation",
      "tip": "重音应落在第三音节 -sa-，你的重音偏靠前"
    }
  ],
  "coach": {
    "summary": "整体清晰流畅，但对比原声，句中转折语调和结尾连读还略显生硬。",
    "issues": [
      "though 对比原声少了一点轻微上扬的转折语调，收尾略急。",
      "picking back up 读得偏分散，原声是顺滑连成 pickin' back‿up。"
    ],
    "linking_guide": "Almost 4 years later, though↗, / the conver-SA-tion about pausing..."
  }
}
```

### 6.5 后端解析容错与错误处理

- **JSON 剥壳与规整**：若模型偶尔包裹 ` ```json ... ``` `，后端正则提取首个完整 JSON 对象；对 `scores` 数值夹紧到 `[0, 100]`、`error` 规范化为 `None / Mispronunciation / Omission / Insertion`。
- **异常分级提示**：
  - 未配置 `.env/llm_config.json` → 返回 `503` + `error: "not_configured"`；
  - 无法连接配置的端点或超时 → 返回明确中文提示（检查本地/远端多模态服务是否启动，或一键切回 Azure / 基础引擎）；
  - 模型回复提示“无法访问音频”（防止代理路由到非音频模型）→ 后端识别并明确报错提示检查模型音频能力配置。

---

## 7. 前端界面与交互设计（`index.html` / `static/style.css` / `static/app.js`）

1. **三段式评分引擎切换**：
   - `#engSeg` 更新为：`Azure 精准` | `AI 教练` | `基础(免费无限)`。
   - 选择结果持久化到 `localStorage`（`et_assess_engine`），刷新后保持上次偏好。
2. **录音保留与「原声 ↔ 我 A/B 对比连播」（三引擎通用）**：
   - 录音结束后保留本次 `blob` 的临时 `ObjectURL`（`lastRecUrl`，切句/切模式/重新录音/返回首页时自动 `URL.revokeObjectURL` 释放并停播）。
   - 在评分结果上方提供紧凑回放条：`▶ 听我的录音` 与 `⇄ 原声/我 对比听`（先播当前句原声或 TTS，播完停顿 `400ms` 自动接播用户录音，支持随时中断）。
3. **同句重录进步正反馈（三引擎通用）**：
   - 前端维护当前句的练习记录 `shadowAttempts`（切句或换素材时重置计数），从第 2 遍起在综合得分旁展示 `第 N 遍 · 较上次 +X 分`（绿色上升 / 灰色持平 / 柔和提示下降）。
4. **录音请求分支**：
   - `assessEngine === 'llm'` 时调用 `sendAssessLLM(blob)`：
     - 录音结束提示：`AI 教练听音点评中……（对比原声分析发音与连读，约 3–6 秒）`（视频素材）或 `AI 教练听音点评中……（约 3–6 秒）`（纯文本）。
     - 若当前为视频素材，表单附带 `audio_url`、`ref_start`、`ref_end`。
5. **结果区复用 + 增量渲染（`renderAssess` 统一扩展）**：
   - **顶部徽标与时长对比**：当 `data.compared_with_ref === true` 时展示 `已对比视频原声`；存在 `data.durations` 时并排显示 `原声 4.2s · 你 5.1s`（纯文本显示 `你的录音 5.1s`）。
   - **综合分 + 四维分 + 识别到 + 逐词标色 chips**：完全复用现有视觉规范；
   - **点词详情框（`#phbox`）**：
     - Azure 引擎下点击词 chip 展示音素列表；
     - AI 教练引擎下点击词 chip 展示该词的中文纠音 `tip`，并可顺手点词发音听标准音对比。
   - **「AI 教练点评」卡片（`.coach-box`）**：
     - 柔和浅蓝底卡片，依次展示：一句话总评 `summary`、要点列表 `issues`（2–3 条）、以及等宽/高亮排版的节奏连读参考 `linking_guide`。

---

## 8. 校验方案（Verification Plan）

### 8.1 自动化测试

1. **后端接口单测（`TestClient` + Mock OpenAI 响应）**：
   - 验证 `.env/llm_config.json` 加载、`GET /api/health` 返回 `"llm": true` 且不泄露 `api_key`；
   - 验证视频素材下 `_slice_ref_wav16k` 正确裁切原声、准确返回 `durations.ref_sec` 与 `durations.user_sec`，并向 LLM payload 传入 **2 个 `input_audio` 块**；
   - 验证纯文本素材下向 LLM payload 传入 **1 个 `input_audio` 块**且 `durations.ref_sec` 为 `null`；
   - 验证路径穿越 `audio_url="/media/../../app.py"` 被拒绝且安全退化；
   - 验证 Markdown 围栏 JSON 剥壳、分数夹紧与超时/断连友好错误码。
2. **本地真实端点端到端集成测试**：
   - 使用真实视频片段（如 `media/12c0168817.mp3` 第 1 句作为原声 + 变速/微调音频模拟学习者录音）实测 `POST /api/assess-llm` 直连已配置的 OpenAI 协议多模态音频端点，校验返回合法 JSON 结构、`compared_with_ref === true` 及合理中文点评。
3. **前端状态机回归测试（Node VM）**：
   - 验证三引擎切换与持久化、视频/文本表单字段拼装、`renderAssess` 渲染 AI 教练卡片、时长对比与点击词 `tip` 展开；
   - 验证「听我的录音」与「原声/我 A/B 对比连播」播放链路与 `revokeObjectURL` 清理、同句重录遍数与分差计算、Azure / 基础引擎零回归。

### 8.2 人工验收清单

1. 在 `AI Pause Policy` 跟读模式切换到 **`AI 教练`**，按 `Space` 录音跟读一句（可故意漏读或读错一个词），确认 ~5 秒内返回综合分、四维分、时长对比、漏读/误读标色，且「AI 教练点评」准确指出问题并与视频原声做了对比。
2. 点击评分结果顶部的 **`▶ 听我的录音`** 与 **`⇄ 原声/我 对比听`**，确认能清晰回放自己的录音并连贯完成原声→自己 A/B 对比；再重录第 2 遍，确认正确显示 `第 2 遍 · 较上次 ±X 分`。
3. 切到纯文本素材测试 `AI 教练`，确认无原声时自动退化为单音轨点评且无报错。
4. 切回 `Azure 精准` 与 `基础(免费无限)`，确认原有评分功能完全不受影响且同样可使用录音回听与进步提示。
