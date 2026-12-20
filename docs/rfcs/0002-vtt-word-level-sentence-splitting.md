# RFC 0002: 视频字幕词级解析与全平台精准断句

- **状态**: 已实施（Implemented）
- **日期**: 2026-12-13
- **涉及范围**: `app.py`、`index.html`、`static/style.css`、`static/app.js`

---

## 1. 背景与问题（Problem Statement）

在分析 YouTube 真实自动字幕（`12c0168817.en-orig.vtt` 与 `12c0168817.en.vtt`）的切句结果时，定位出旧版 `parse_vtt()` + `cues_to_sentences()` 存在 4 个核心缺陷：

1. **行中句号被无视导致跨句粘连**：旧断句正则仅检查每条 cue 的行尾 `$`（`r'[.!?]["\')]?\s*$'`），对出现在 cue 行中间的句号（如 `accelerating out of control. The period`）完全不触发断句。
2. **`len > 160` 机械硬切导致半句腰斩**：错过行中句号后字符数累加超过 160 字触发强行截断，产生头尾皆残的假句子。
3. **YouTube 内联词级时间戳被丢弃且单字新行产生叠词**：
   - 旧逻辑直接剥离了 YouTube VTT 自带的 `<HH:MM:SS.mmm><c>` 词级时间戳，失去精确的句界对齐能力；
   - 当滚动字幕某条 cue 的新行仅含 **1 个词**（如 `coalition.`、`safety.`、`slowdown.`）时，该行不含内联时间戳标签，导致旧逻辑回退保留了顶部重复占位行，并与紧邻的 10ms 过渡块叠加产生大量叠词（22 分钟样本中实测 16 处）。
4. **缺少文本清洗与缩写边界保护**：未清理零宽空格（`\u200b`，样本 `.en.vtt` 含 72 处）与 HTML 实体；未排除 `Mr. / Dr. / U.S. / 3.5` 等缩写与小数；无字幕走 Whisper 通道存在同类问题。

---

## 2. 修复方案（Architecture & Design）

采用**按字幕内容特征自动分级（而非硬编码判断平台域名）+ 统一词流断句引擎**架构，同时兼顾 YouTube 精确词级时间戳与 B站 / YouTube 人工字幕 / X / Whisper 等全部视频来源：

```mermaid
flowchart TD
  VTT["输入 .vtt 字幕文件"] --> Clean["清洗 HTML 实体 / 零宽空格 / 滚动双行去重"]
  Clean --> Detect{"该 cue 是否含内联时间戳\n(<HH:MM:SS.mmm>)?"}
  Detect -->|"是 (YouTube 自动字幕)"| Exact["提取每个词的真实起止时间\n(精确到 0.01s)"]
  Detect -->|"否 (B站 / 人工字幕 / 通用 VTT)"| Interp["按词字符位置在 cue [start, end] 内\n线性插值估算词起止时间"]
  Exact --> Stream["统一词流 [(start, end, word)]"]
  Interp --> Stream
  Whisper["无字幕走 Whisper\n(word_timestamps=True)"] --> Stream
  Stream --> Split["统一精准断句器 words_to_sentences()"]
  Split --> Output["输出 [{text, start, end}, ...]"]
```

### 2.1 分级词级解析 `parse_vtt_words()`（`app.py`）

- **滚动双行去重修复**：记录上一条有效 cue 的尾行文本 `prev_lines` 与结束时间 `prev_end`；对紧邻（间隔 `<= 0.5s`）的纯文本块，剥离顶部与 `prev_lines[-1]` / `prev_full` 相同的占位重复行，彻底消除 10ms 过渡块与单字新行叠词。
- **精确词级时间戳提取（`_extract_inline_words`）**：按 `<HH:MM:SS.mmm>` 切分每个词的时间边界；同时兼容 `en-orig.vtt`（空格在词前）与 `en.vtt`（空格在词后）及词内 `<c>` 标签拆分。
- **通用 VTT 线性插值（`_interp_words`）**：对无内联时间戳的普通 VTT（B站 CC、人工字幕等），按字符占比在 cue `[start, end]` 内线性估算每个词的时间边界。
- **字幕优先级（`_pick_best_vtt`）**：显式按 `en-orig > en-US/en-GB > en > 其他` 选优。

### 2.2 统一精准断句器 `words_to_sentences()`（VTT 与 Whisper 共用）

- **真句末判定（`_is_sentence_end`）**：
  - 匹配词尾 `. ! ?`（允许尾随引号/括号 `"' ) ]`）；
  - 跳过常见英文缩写（`mr./mrs./ms./dr./prof./st./vs./etc./inc./ltd.` 等）、单字母及点分缩写（`U.S.`、`a.m.`、`p.m.`）；
  - 词中点号（小数 `3.5`、域名 `patreon.com/aidailybrief`）不在词尾天然不误断，而句尾网址如 `sponsors@aidailybrief.ai.` 末尾句号可正常断句。
- **无标点长段优雅兜底**：软阈值 `180` 字优先在自然停顿间隙（`gap >= 0.45s`）或从句标点（`, ; : —`）处切分，硬上限 `260` 字兜底。
- **词级时间窗裁剪**：指定 `start / end` 裁剪区间时，在词级执行 `w_end > start and w_start < end`，避免带入窗外半句话。

### 2.3 存量视频本地 VTT 一键重新断句

- 新增 `POST /api/history/{entry_id}/resplit`（`app.py`）：根据视频历史条目的 `audioUrl` 定位本地 `media/<vid>*.vtt`，零重新下载即刻用新版断句引擎重算 `sentences` 与 `timing`；自动夹紧 `idxBy` 索引并保留 `flowTime` 连读进度（对缺少裁剪窗口记录的旧局部片段做安全校验并给出清晰提示）。
- 新提取视频自动落盘 `clipStart / clipEnd`；练习页顶栏为视频素材新增轻量「**重新断句**」按钮（`index.html`、`static/style.css`、`static/app.js`）。

---

## 3. 影响评估（Impact Analysis）

- **向后兼容**：`/api/extract` 响应主体结构 `sentences: [{text, start, end}]` 完全兼容，无破坏性变更。
- **全模式受益**：盲听 / 听力 / 跟读单句语义完整且起止时间紧贴语音边界；连读高亮按完整自然句逐句推进，点击跳播更精准。
- **多平台兼容**：YouTube 自动字幕获 0.01s 级词边界对齐；B站 / 人工字幕等无内联时间戳 VTT 同步修掉行中句号粘连问题；Whisper 转写路径同步消除缩写误断与 160 字硬切。
- **存量数据安全**：旧历史记录不会静默变更，用户按需点「重新断句」即可几十毫秒完成升级。
- **性能开销**：22 分钟（5,800 行、4,447 词）VTT 完整解析与断句仅耗时 `~29ms`，零新增依赖。

---

## 4. 校验结果（Verification）

- **真实 YouTube VTT（`12c0168817.en-orig.vtt`）**：`4,447` 词精准切分为 `226` 个完整句（耗时 `29.2ms`），原截图跨句粘连/腰斩段精准切为两句完整自然句（`[510.1s–517.34s]` 与 `[517.34s–525.07s]`），全片 `0` 处滚动叠词，所有时间戳单调合法。
- **零宽字符清洗（`12c0168817.en.vtt`）**：输出含 `0` 个 `\u200b`。
- **普通 VTT（模拟 B站 / 人工字幕）**：行中句号正常断句、HTML 实体解码、缩写/小数/URL 不误断、线性插值时间戳严格落在 `[cue_start, cue_end]` 内。
- **无标点长段 & 时间窗裁剪 & `POST /api/history/{id}/resplit`**：全部通过自动化回归测试，原有前后端重构测试套件同步全量通过。
