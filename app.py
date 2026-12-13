"""
英语听说训练器 · 后端
第一步：提供自然 TTS（Edge TTS 神经网络嗓音），并返回每个词的时间点用于高亮。
跑法：  .venv\Scripts\python -m uvicorn app:app --port 8000
然后浏览器打开 http://localhost:8000
"""
import base64
import glob
import html
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import urllib.error
import urllib.request
import uuid
import wave
from pathlib import Path
from typing import Optional
from urllib.parse import urlsplit

import edge_tts
from fastapi import FastAPI, File, Form, UploadFile, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool
from yt_dlp import YoutubeDL
from yt_dlp.utils import download_range_func

BASE = Path(__file__).parent
MEDIA = BASE / "media"
MEDIA.mkdir(exist_ok=True)
STATIC = BASE / "static"
STATIC.mkdir(exist_ok=True)
app = FastAPI(title="英语听说训练器")

# 口音 + 性别 → 默认嗓音（用对话级新嗓音，比老的 Aria/Guy 自然很多）
VOICES = {
    ("en-US", "female"): "en-US-AvaNeural",
    ("en-US", "male"):   "en-US-AndrewNeural",
    ("en-GB", "female"): "en-GB-SoniaNeural",
    ("en-GB", "male"):   "en-GB-RyanNeural",
}

# 给前端选的精选自然嗓音
VOICE_LIST = {
    "en-US": [
        {"id": "en-US-AvaNeural",     "label": "Ava（女·自然）"},
        {"id": "en-US-EmmaNeural",    "label": "Emma（女·亲切）"},
        {"id": "en-US-AndrewNeural",  "label": "Andrew（男·自然）"},
        {"id": "en-US-BrianNeural",   "label": "Brian（男·随和）"},
    ],
    "en-GB": [
        {"id": "en-GB-SoniaNeural",   "label": "Sonia（女·自然）"},
        {"id": "en-GB-LibbyNeural",   "label": "Libby（女·年轻）"},
        {"id": "en-GB-RyanNeural",    "label": "Ryan（男·自然）"},
        {"id": "en-GB-ThomasNeural",  "label": "Thomas（男·沉稳）"},
    ],
}

class TTSReq(BaseModel):
    text: str
    accent: str = "en-US"        # en-US / en-GB
    gender: str = "female"        # female / male（无指定 voice 时的兜底）
    voice: Optional[str] = None   # 指定具体嗓音，优先于 accent/gender
    rate: float = 1.0             # 0.5 ~ 2.0

def rate_to_str(rate: float) -> str:
    # edge-tts 的语速是百分比字符串： 1.0->+0%  1.2->+20%  0.5->-50%
    pct = int(round((rate - 1.0) * 100))
    return f"{pct:+d}%"

async def synth(text: str, voice: str, rate: float):
    """合成音频，同时收集每个词的时间点（WordBoundary）。"""
    communicate = edge_tts.Communicate(text, voice, rate=rate_to_str(rate), boundary="WordBoundary")
    audio = bytearray()
    marks = []
    async for chunk in communicate.stream():
        if chunk["type"] == "audio":
            audio.extend(chunk["data"])
        elif chunk["type"] == "WordBoundary":
            # offset / duration 单位是 100 纳秒（tick），换算成秒
            marks.append({
                "t": chunk["offset"] / 1e7,
                "d": chunk["duration"] / 1e7,
                "w": chunk["text"],
            })
    return bytes(audio), marks

_cache: dict = {}   # (text, voice, rate) -> (audio, marks)，避免重复合成

@app.get("/api/voices")
async def api_voices():
    return VOICE_LIST

@app.post("/api/tts")
async def api_tts(req: TTSReq):
    voice = req.voice or VOICES.get((req.accent, req.gender), VOICES[("en-US", "female")])
    key = (req.text, voice, round(req.rate, 2))
    if key in _cache:
        audio, marks = _cache[key]
    else:
        audio, marks = await synth(req.text, voice, req.rate)
        if len(_cache) > 800:
            _cache.pop(next(iter(_cache)))
        _cache[key] = (audio, marks)
    return {
        "audio_b64": base64.b64encode(audio).decode("ascii"),
        "mime": "audio/mpeg",
        "marks": marks,
    }

# ===================== 视频提取与字幕精准断句 =====================
def _vtt_to_sec(t: str) -> float:
    t = t.replace(",", ".")
    h, m, s = t.split(":")
    return int(h) * 3600 + int(m) * 60 + float(s)


_ZWSP_RE = re.compile(r"[\u200b\u200c\u200d\ufeff]")
_INLINE_TS_RE = re.compile(r"<(\d+:\d+:\d+[.,]\d+)>")
_CUE_TS_RE = re.compile(r"(\d+:\d+:\d+[.,]\d+)\s*-->\s*(\d+:\d+:\d+[.,]\d+)")
_SENT_END_RE = re.compile(r'[.!?]+["\')\]]*$')
_CLAUSE_END_RE = re.compile(r'[,;:—–-]["\')\]]*$')
_ABBR_SET = {
    "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc",
    "no", "fig", "inc", "ltd", "co", "dept", "approx", "gov", "sen",
    "rep", "gen", "col", "lt", "sgt", "capt", "rev", "est", "vol",
    "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
}


def _clean_caption_text(s: str) -> str:
    s = html.unescape(s or "")
    s = _ZWSP_RE.sub("", s)
    return re.sub(r"\s+", " ", s).strip()


def _interp_words(text: str, start: float, end: float) -> list:
    """将一段文本拆成词，并按字符占比在 [start, end] 内线性插值估算每个词的起止时间。"""
    toks = text.split()
    if not toks:
        return []
    end = max(end, start)
    if len(toks) == 1:
        return [(start, end, toks[0])]
    total_chars = sum(len(t) for t in toks) or len(toks)
    dur = end - start
    out = []
    acc = 0
    for tok in toks:
        w_s = start + dur * (acc / total_chars)
        acc += len(tok)
        w_e = start + dur * (acc / total_chars)
        out.append((w_s, w_e, tok))
    return out


def _extract_inline_words(raw_line: str, cue_start: float, cue_end: float) -> list:
    """从带内联词级时间戳 (<HH:MM:SS.mmm><c>...</c>) 的字幕行提取 [(w_start, w_end, word)]。"""
    parts = _INLINE_TS_RE.split(raw_line)  # [seg0, ts1, seg1, ts2, seg2, ...]
    segments = []  # [(seg_start, clean_text, leading_space, trailing_space)]
    cur_t = cue_start
    for idx in range(0, len(parts), 2):
        raw_seg = re.sub(r"<[^>]+>", "", parts[idx])
        raw_seg = _ZWSP_RE.sub("", html.unescape(raw_seg))
        clean = re.sub(r"\s+", " ", raw_seg).strip()
        if clean:
            lead_sp = bool(raw_seg and raw_seg[0].isspace())
            trail_sp = bool(raw_seg and raw_seg[-1].isspace())
            segments.append((cur_t, clean, lead_sp, trail_sp))
        if idx + 1 < len(parts):
            cur_t = _vtt_to_sec(parts[idx + 1])

    words = []
    prev_trail_sp = True
    for i, (st, clean, lead_sp, trail_sp) in enumerate(segments):
        ed = segments[i + 1][0] if i + 1 < len(segments) else max(cue_end, st)
        ed = max(ed, st)
        seg_words = _interp_words(clean, st, ed)
        if words and seg_words and not lead_sp and not prev_trail_sp:
            # 极少数被 <c> 标签从词中间切开的片段，粘回前一个词并延长其结束时间
            ps, _, pw = words[-1]
            _, ne, nw = seg_words[0]
            words[-1] = (ps, max(ne, ps), pw + nw)
            words.extend(seg_words[1:])
        else:
            words.extend(seg_words)
        prev_trail_sp = trail_sp
    return words


def parse_vtt_words(path: str) -> list:
    """解析 VTT 字幕为统一词流 [(start, end, word)]：
    - 含内联词级时间戳（如 YouTube 自动字幕）：直接提取精确词级时间，并修复单字新行滚动叠词。
    - 普通 VTT（如 B站 CC / 人工字幕 / 其他平台）：按字符比例在 cue [start, end] 内线性插值。"""
    text = Path(path).read_text(encoding="utf-8", errors="ignore")
    words = []
    prev_lines = []
    prev_full = ""
    prev_end = -1.0

    for block in re.split(r"\r?\n\r?\n+", text):
        m = None
        tagged_raw, plain_clean = [], []
        for ln in block.splitlines():
            hit = _CUE_TS_RE.search(ln)
            if hit:
                m = hit
            elif ln.strip() and "WEBVTT" not in ln and not ln.strip().isdigit() \
                    and not ln.startswith(("Kind:", "Language:", "NOTE")):
                if _INLINE_TS_RE.search(ln):
                    tagged_raw.append(ln)
                else:
                    c = _clean_caption_text(re.sub(r"<[^>]+>", "", ln))
                    if c:
                        plain_clean.append(c)
        if not m:
            continue
        cue_s, cue_e = _vtt_to_sec(m.group(1)), _vtt_to_sec(m.group(2))
        adjacent = (prev_end >= 0) and (cue_s - prev_end <= 0.5)

        if tagged_raw:
            clean_lines = [_clean_caption_text(re.sub(r"<[^>]+>", "", l)) for l in tagged_raw]
            clean_lines = [c for c in clean_lines if c]
            joined = " ".join(clean_lines)
            if not joined or (adjacent and joined == prev_full):
                prev_end = max(prev_end, cue_e)
                continue
            for raw_l in tagged_raw:
                words.extend(_extract_inline_words(raw_l, cue_s, cue_e))
            prev_lines = clean_lines
            prev_full = joined
            prev_end = cue_e
        elif plain_clean:
            joined = " ".join(plain_clean)
            if adjacent and joined == prev_full:
                prev_end = max(prev_end, cue_e)
                continue
            # 去掉滚动字幕顶部重复上一条尾行的占位行（解决单字新行如 "coalition." 叠词 bug）
            if adjacent and prev_lines:
                while plain_clean and (plain_clean[0] == prev_lines[-1] or plain_clean[0] == prev_full):
                    plain_clean.pop(0)
            if not plain_clean:
                prev_end = max(prev_end, cue_e)
                continue
            new_text = " ".join(plain_clean)
            if adjacent and new_text == prev_full:
                prev_end = max(prev_end, cue_e)
                continue
            words.extend(_interp_words(new_text, cue_s, cue_e))
            prev_lines = plain_clean
            prev_full = new_text
            prev_end = cue_e
    return words


def _is_sentence_end(word: str, next_word: Optional[str]) -> bool:
    if not _SENT_END_RE.search(word):
        return False
    stripped_quotes = re.sub(r'["\')\]]+$', "", word)
    if stripped_quotes.endswith(("!", "?")):
        return True
    if stripped_quotes.endswith("..."):
        if not next_word:
            return True
        return bool(re.match(r'^["\'(\[]?[A-Z0-9]', next_word))
    # 普通句号：排除常见缩写（Mr./Dr./etc.）、单字母及点分缩写（U.S./a.m.）
    core = re.sub(r'[."\'()\]]+$', "", word).lstrip('"\'([').lower()
    if not core:
        return False
    if core in _ABBR_SET:
        return False
    if re.fullmatch(r"[a-z]", core) or re.fullmatch(r"(?:[a-z]\.)+[a-z]", core):
        return False
    return True


def words_to_sentences(words: list, offset: float = 0.0, soft_len: int = 180, hard_len: int = 260) -> list:
    """将词级时间戳流 [(start, end, word)] 按真实英文句界切分成句。
    - 识别行中句末标点，跳过缩写/点分缩写/小数/URL 中间点。
    - 对无标点超长段，超 soft_len 时优先在自然停顿 (>=0.45s) 或从句标点处断开，超 hard_len 兜底切分。"""
    sents = []
    cur = []
    cur_len = 0
    n = len(words)

    for i, item in enumerate(words):
        w_s, w_e, tok = item[0], item[1], _clean_caption_text(item[2])
        if not tok:
            continue
        cur.append((w_s, w_e, tok))
        cur_len += len(tok) + (1 if len(cur) > 1 else 0)

        nxt = words[i + 1] if i + 1 < n else None
        nxt_tok = _clean_caption_text(nxt[2]) if nxt else None
        gap = (nxt[0] - w_e) if nxt else 0.0

        should_split = _is_sentence_end(tok, nxt_tok)
        if not should_split and cur_len >= soft_len:
            if gap >= 0.45 or _CLAUSE_END_RE.search(tok) or cur_len >= hard_len:
                should_split = True

        if should_split:
            text = " ".join(w[2] for w in cur).strip()
            if text:
                st = round(max(0.0, cur[0][0] - offset), 2)
                ed = round(max(st, cur[-1][1] - offset), 2)
                sents.append({"text": text, "start": st, "end": ed})
            cur = []
            cur_len = 0

    if cur:
        text = " ".join(w[2] for w in cur).strip()
        if text:
            st = round(max(0.0, cur[0][0] - offset), 2)
            ed = round(max(st, cur[-1][1] - offset), 2)
            sents.append({"text": text, "start": st, "end": ed})
    return sents


def _pick_best_vtt(vtts: list) -> Optional[str]:
    """优先选择英文原字幕（en-orig > en-US/en-GB > en > 其他）。"""
    if not vtts:
        return None
    def _rank(p: str):
        name = os.path.basename(p).lower()
        if ".en-orig." in name:
            return (0, name)
        if ".en-us." in name or ".en-gb." in name:
            return (1, name)
        if ".en." in name:
            return (2, name)
        return (3, name)
    return sorted(vtts, key=_rank)[0]


def parse_vtt(path: str):
    """兼容旧接口：返回词级列表。"""
    return parse_vtt_words(path)


def cues_to_sentences(cues, offset: float = 0.0):
    """兼容旧接口：接受 [(start, end, text)] 统一转词流后精准断句。"""
    words = []
    for s, e, t in cues:
        clean = _clean_caption_text(t)
        if clean:
            words.extend(_interp_words(clean, s, e))
    return words_to_sentences(words, offset)

# 英文专用模型 base.en 比通用 base 又快又准；要再快设环境变量 WHISPER_MODEL=tiny.en
WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "base.en")
_whisper = None
def whisper_transcribe(path: str):
    global _whisper
    if _whisper is None:
        from faster_whisper import WhisperModel
        _whisper = WhisperModel(WHISPER_MODEL, device="cpu", compute_type="int8", cpu_threads=6)
    # beam_size=1（贪心）+ 不依赖上文，比默认 beam5 快约 2.4 倍，质量对清晰人声几乎无损
    # word_timestamps=True：拿到词级时间戳，再按句末标点重新断句（Whisper 原始段是按音频切的，会跨句）
    segments, _ = _whisper.transcribe(path, language="en", beam_size=1,
                                      condition_on_previous_text=False, word_timestamps=True)
    word_stream = []
    for seg in segments:
        for w in (seg.words or []):
            tok = _clean_caption_text(w.word)
            if tok:
                word_stream.append((float(w.start), float(w.end), tok))
    sents = words_to_sentences(word_stream, offset=0.0)
    if sents:
        return sents
    # 兜底：万一没拿到词级时间戳，退回按段返回（重跑一次）
    segs, _ = _whisper.transcribe(path, language="en", beam_size=1, condition_on_previous_text=False)
    return [{"text": s.text.strip(), "start": round(s.start, 2), "end": round(s.end, 2)}
            for s in segs if s.text.strip()]

# 正常浏览器请求头：绕过 B 站等站点对 yt-dlp 默认 UA 的风控（412 Precondition Failed）
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36")

def separate_vocals(audio_path: str) -> str:
    """用 Demucs 分离出人声(去背景音乐)，返回新的人声 mp3 路径。失败抛异常。CPU 慢，几分钟。"""
    outdir = MEDIA / "_demucs"
    subprocess.run(
        [sys.executable, "-m", "demucs", "--two-stems=vocals", "--mp3", "-o", str(outdir), audio_path],
        check=True, capture_output=True,
    )
    base = os.path.splitext(os.path.basename(audio_path))[0]
    found = glob.glob(str(outdir / "*" / base / "vocals.mp3"))   # outdir/<model>/<base>/vocals.mp3
    if not found:
        raise RuntimeError("Demucs 未产出人声文件")
    dest = MEDIA / (base + ".vocals.mp3")
    if dest.exists():
        dest.unlink()
    shutil.move(found[0], dest)
    shutil.rmtree(outdir, ignore_errors=True)   # 清掉 demucs 临时产物
    return str(dest)


def run_extract(url: str, start: Optional[float], end: Optional[float], vocals: bool = False):
    vid = uuid.uuid4().hex[:10]
    is_bili = "bilibili.com" in url or "b23.tv" in url
    host = (urlsplit(url).hostname or "").rstrip(".")
    is_youtube = host in ("youtube.com", "youtu.be") or host.endswith(".youtube.com")
    opts = {
        "format": "bestaudio/best",
        "outtmpl": str(MEDIA / f"{vid}.%(ext)s"),
        "writesubtitles": True,
        "writeautomaticsub": True,
        "subtitleslangs": ["en", "en-US", "en-GB", "en-orig"],
        "subtitlesformat": "vtt",
        "postprocessors": [{"key": "FFmpegExtractAudio", "preferredcodec": "mp3", "preferredquality": "128"}],
        "quiet": True, "no_warnings": True,
        "noplaylist": True,                      # 推文/合集只取指定的那条视频
        "concurrent_fragment_downloads": 10,     # HLS 分片并行下载：绕开 X 等站点的单连接限速
        "socket_timeout": 20, "retries": 3, "fragment_retries": 5,  # 网络差时快速重试/失败，不无限卡
        "http_headers": {
            "User-Agent": UA,
            "Accept-Language": "en-US,en;q=0.9,zh-CN;q=0.8",
            "Referer": "https://www.bilibili.com/" if is_bili else url,
        },
    }
    if is_youtube:
        # yt-dlp 默认只启用 Deno，同时允许使用本机已有的 Node.js。
        opts["js_runtimes"] = {"deno": {}, "node": {}}
    # 可选：从浏览器读 cookies（headers 仍被拦时设环境变量 YT_COOKIES_BROWSER=edge/chrome/firefox）
    cb = os.environ.get("YT_COOKIES_BROWSER")
    if cb:
        opts["cookiesfrombrowser"] = (cb,)
    # cookies.txt（B 站 412 等强反爬时最稳；浏览器加密锁库取不出时用这个）。
    # 零配置：项目根放 cookies.txt / bili_cookies.txt 就自动启用；也可用 YT_COOKIES_FILE 指定别处。
    cf = os.environ.get("YT_COOKIES_FILE")
    youtube_cookies = BASE / ".env" / "www.youtube.com_cookies.txt"
    if is_youtube and not cf and not cb and youtube_cookies.is_file():
        # 每次读取独立副本，避免 yt-dlp 回写登录文件。
        opts["cookiefile"] = io.StringIO(youtube_cookies.read_text(encoding="utf-8-sig"))
    elif not cf:
        for name in ("cookies.txt", "bili_cookies.txt"):
            cand = BASE / name
            if cand.exists():
                cf = str(cand); break
    if cf and os.path.exists(cf):
        opts["cookiefile"] = cf
    if start is not None and end is not None and end > start:
        opts["download_ranges"] = download_range_func(None, [(start, end)])
        opts["force_keyframes_at_cuts"] = True
    with YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=True)

    mp3 = glob.glob(str(MEDIA / f"{vid}*.mp3"))
    audio_file = os.path.basename(mp3[0]) if mp3 else None
    offset = start if (start is not None and end is not None) else 0.0

    vocals_ok = None
    if vocals and audio_file:                        # 去背景音：Demucs 分离人声，后续转写+播放都用人声
        try:
            voc = separate_vocals(str(MEDIA / audio_file))
            audio_file = os.path.basename(voc)
            vocals_ok = True
        except Exception:
            vocals_ok = False                        # 分离失败不致命，回退原音

    sentences, source = [], None
    vtts = glob.glob(str(MEDIA / f"{vid}*.vtt"))
    best_vtt = _pick_best_vtt(vtts)
    if best_vtt:
        vtt_words = parse_vtt_words(best_vtt)
        if start is not None and end is not None:   # 词级时间窗裁剪，避免带入窗外半句话
            vtt_words = [w for w in vtt_words if w[1] > start and w[0] < end]
        sentences = words_to_sentences(vtt_words, offset)
        if sentences:
            source = "subtitles"
    if not sentences and audio_file:                 # 没字幕 → Whisper 转写
        sentences = whisper_transcribe(str(MEDIA / audio_file))
        source = "whisper"

    return {
        "title": info.get("title", ""),
        "audio_url": f"/media/{audio_file}" if audio_file else None,
        "sentences": sentences,
        "source": source,
        "vocals": vocals_ok,        # True=已去背景音 / False=分离失败回退原音 / None=没要求
        "clip_start": start if (start is not None and end is not None) else None,
        "clip_end": end if (start is not None and end is not None) else None,
    }

class ExtractReq(BaseModel):
    url: str
    start: Optional[float] = None   # 秒
    end: Optional[float] = None
    vocals: bool = False            # 去除背景音（Demucs 人声分离）

@app.post("/api/extract")
def api_extract(req: ExtractReq):    # 用同步函数，FastAPI 自动丢线程池（yt-dlp/whisper 是阻塞的）
    try:
        return run_extract(req.url, req.start, req.end, req.vocals)
    except Exception as ex:
        return JSONResponse(status_code=400, content={"error": str(ex)})

# ---------- Azure 发音评测 ----------
ENV_DIR = BASE / ".env"
AZURE_KEY_FILE = ENV_DIR / "azure_key.txt"
_LEGACY_AZURE_KEY_FILE = BASE / "azure_key.txt"
AZURE_ENV_KEY = os.environ.get("AZURE_SPEECH_KEY")   # 环境变量优先；设了就锁定，面板不覆盖
AZURE_KEY = AZURE_ENV_KEY
AZURE_REGION = os.environ.get("AZURE_SPEECH_REGION", "eastasia")

def _load_azure_from_file():
    """环境变量没设时，优先从 .env/azure_key.txt（兼容旧路径根目录 azure_key.txt）读 key/region 到全局
    （第1行=key，可选第2行=region）。该文件含密钥，勿外发/提交 git。"""
    global AZURE_KEY, AZURE_REGION
    if AZURE_ENV_KEY:
        return
    for cand in (AZURE_KEY_FILE, _LEGACY_AZURE_KEY_FILE):
        if cand.is_file():
            lines = [l.strip() for l in cand.read_text(encoding="utf-8").splitlines() if l.strip()]
            if lines:
                AZURE_KEY = lines[0]
                if len(lines) > 1:
                    AZURE_REGION = lines[1]
                return

_load_azure_from_file()


def _wav_duration_sec(wav_path: str) -> Optional[float]:
    try:
        with wave.open(wav_path, "rb") as wf:
            rate = wf.getframerate() or 16000
            return round(wf.getnframes() / float(rate), 2)
    except Exception:
        return None


def _slice_ref_wav16k(audio_url: Optional[str], ref_start: Optional[float], ref_end: Optional[float]) -> Optional[str]:
    """从本地 media/ 安全裁切原句片段并转成 16k 单声道 WAV，用于双音轨对比评测。失败返回 None 静默降级。"""
    if not audio_url or not audio_url.startswith("/media/"):
        return None
    if ref_start is None or ref_end is None or ref_end <= ref_start or ref_start < 0:
        return None
    rel = audio_url[len("/media/"):].lstrip("/")
    if not rel or "/" in rel or "\\" in rel:
        return None
    media_root = MEDIA.resolve()
    try:
        src = (MEDIA / rel).resolve()
    except OSError:
        return None
    if src.parent != media_root or not src.is_file():
        return None
    dur = min(30.0, max(0.3, float(ref_end - ref_start) + 0.25))
    fout = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
    fout.close()
    try:
        subprocess.run(
            ["ffmpeg", "-y", "-ss", f"{float(ref_start):.3f}", "-t", f"{dur:.3f}",
             "-i", str(src), "-ar", "16000", "-ac", "1", "-f", "wav", fout.name],
            check=True, capture_output=True,
        )
        return fout.name
    except Exception:
        try:
            os.unlink(fout.name)
        except OSError:
            pass
        return None


def _to_wav16k(raw: bytes, suffix: str) -> str:
    """把上传的音频(webm/ogg/wav…)用 ffmpeg 转成 Azure 要的 16k 单声道 16bit PCM wav，返回临时文件路径。"""
    fin = tempfile.NamedTemporaryFile(suffix=suffix or ".bin", delete=False)
    fin.write(raw); fin.close()
    fout = tempfile.NamedTemporaryFile(suffix=".wav", delete=False); fout.close()
    try:
        subprocess.run(
            ["ffmpeg", "-y", "-i", fin.name, "-ar", "16000", "-ac", "1", "-f", "wav", fout.name],
            check=True, capture_output=True,
        )
    finally:
        try: os.unlink(fin.name)
        except OSError: pass
    return fout.name


def _assess(wav_path: str, reference_text: str, language: str) -> dict:
    """对 wav 跑 Azure 发音评测（音素粒度 + 漏读多读 + 韵律），返回结构化结果。阻塞调用，放线程池里跑。"""
    import azure.cognitiveservices.speech as speechsdk
    speech_config = speechsdk.SpeechConfig(subscription=AZURE_KEY, region=AZURE_REGION)
    audio_config = speechsdk.audio.AudioConfig(filename=wav_path)
    pa = speechsdk.PronunciationAssessmentConfig(
        reference_text=reference_text,
        grading_system=speechsdk.PronunciationAssessmentGradingSystem.HundredMark,
        granularity=speechsdk.PronunciationAssessmentGranularity.Phoneme,
        enable_miscue=True,
    )
    try:
        pa.enable_prosody_assessment()   # 韵律（语调/重音），个别区域不支持就跳过
    except Exception:
        pass
    recognizer = speechsdk.SpeechRecognizer(
        speech_config=speech_config, language=language, audio_config=audio_config)
    pa.apply_to(recognizer)
    result = recognizer.recognize_once()

    if result.reason == speechsdk.ResultReason.NoMatch:
        return {"ok": False, "error": "no_speech", "message": "没听到清晰的语音，请靠近麦克风重读。"}
    if result.reason == speechsdk.ResultReason.Canceled:
        det = result.cancellation_details
        return {"ok": False, "error": "canceled",
                "message": f"Azure 取消：{det.reason} {det.error_details or ''}".strip()}

    r = speechsdk.PronunciationAssessmentResult(result)
    words = []
    for w in (r.words or []):
        words.append({
            "word": w.word,
            "accuracy": round(w.accuracy_score, 1) if w.accuracy_score is not None else None,
            "error": w.error_type,   # None / Mispronunciation / Omission / Insertion
            "phonemes": [{"p": ph.phoneme, "score": round(ph.accuracy_score, 1)}
                         for ph in (w.phonemes or [])],
        })
    return {
        "ok": True,
        "recognized": result.text,
        "scores": {
            "pronunciation": round(r.pronunciation_score, 1) if r.pronunciation_score is not None else None,
            "accuracy": round(r.accuracy_score, 1) if r.accuracy_score is not None else None,
            "fluency": round(r.fluency_score, 1) if r.fluency_score is not None else None,
            "completeness": round(r.completeness_score, 1) if r.completeness_score is not None else None,
            "prosody": round(r.prosody_score, 1) if getattr(r, "prosody_score", None) is not None else None,
        },
        "words": words,
    }


@app.post("/api/assess")
async def api_assess(audio: UploadFile = File(...),
                     reference_text: str = Form(...),
                     accent: str = Form("en-US")):
    if not AZURE_KEY:
        return JSONResponse(status_code=503, content={
            "ok": False, "error": "not_configured",
            "message": "未配置 Azure 发音评测。设环境变量 AZURE_SPEECH_KEY / AZURE_SPEECH_REGION 后重启即可。"})
    raw = await audio.read()
    if not raw:
        return JSONResponse(status_code=400, content={"ok": False, "error": "empty", "message": "没收到音频。"})
    suffix = os.path.splitext(audio.filename or "")[1] or ".webm"
    language = accent if accent in ("en-US", "en-GB") else "en-US"
    wav = None
    try:
        wav = await run_in_threadpool(_to_wav16k, raw, suffix)
        user_sec = _wav_duration_sec(wav)
        res = await run_in_threadpool(_assess, wav, reference_text, language)
        if isinstance(res, dict) and res.get("ok"):
            res["engine"] = "azure"
            res["durations"] = {"ref_sec": None, "user_sec": user_sec}
        return res
    except subprocess.CalledProcessError as ex:
        return JSONResponse(status_code=400, content={
            "ok": False, "error": "transcode", "message": "音频转码失败：" + (ex.stderr or b"").decode("utf-8", "ignore")[-300:]})
    except Exception as ex:
        return JSONResponse(status_code=500, content={"ok": False, "error": "assess", "message": str(ex)})
    finally:
        if wav:
            try: os.unlink(wav)
            except OSError: pass


# ---------- AI 教练：OpenAI 兼容多模态音频评测（支持视频原声双音轨对比）----------
LLM_CONFIG_FILE = ENV_DIR / "llm_config.json"


def _get_llm_config() -> dict:
    """每次调用动态读取 .env/llm_config.json（改文件无需重启）；环境变量优先覆盖。"""
    file_cfg = {}
    if LLM_CONFIG_FILE.is_file():
        try:
            loaded = json.loads(LLM_CONFIG_FILE.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                file_cfg = loaded
        except Exception:
            file_cfg = {}
    env_url = (os.environ.get("LLM_BASE_URL") or "").strip()
    env_key = (os.environ.get("LLM_API_KEY") or "").strip()
    env_model = (os.environ.get("LLM_MODEL") or "").strip()
    env_timeout = (os.environ.get("LLM_TIMEOUT") or "").strip()

    base_url = (env_url or str(file_cfg.get("base_url") or "")).strip().rstrip("/")
    api_key = (env_key or str(file_cfg.get("api_key") or "")).strip()
    model = (env_model or str(file_cfg.get("model") or "")).strip()
    try:
        timeout = float(env_timeout or file_cfg.get("timeout") or 60)
        timeout = max(10.0, min(180.0, timeout))
    except (TypeError, ValueError):
        timeout = 60.0

    return {
        "base_url": base_url,
        "api_key": api_key,
        "model": model,
        "timeout": timeout,
        "configured": bool(base_url and model),
        "locked": bool(env_url or env_key or env_model),
    }


@app.get("/api/config/llm")
async def get_llm_config():
    cfg = _get_llm_config()
    return {
        "configured": cfg["configured"],
        "base_url": cfg["base_url"],
        "model": cfg["model"],
        "timeout": cfg["timeout"],
        "locked": cfg["locked"],
    }


@app.post("/api/config/llm")
async def set_llm_config(request: Request):
    cfg = _get_llm_config()
    if cfg["locked"]:
        return JSONResponse(status_code=409, content={
            "ok": False, "message": "已通过环境变量 LLM_* 配置，配置文件不覆盖它。"})
    try:
        data = await request.json()
    except Exception:
        data = {}
    base_url = (data.get("base_url") or "").strip().rstrip("/")
    api_key = (data.get("api_key") or "").strip()
    model = (data.get("model") or "").strip()
    timeout = data.get("timeout", 60)
    if not base_url or not model:
        return JSONResponse(status_code=400, content={"ok": False, "message": "base_url 和 model 不能为空。"})
    payload = {"base_url": base_url, "api_key": api_key, "model": model, "timeout": timeout}
    try:
        LLM_CONFIG_FILE.parent.mkdir(parents=True, exist_ok=True)
        LLM_CONFIG_FILE.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except OSError as ex:
        return JSONResponse(status_code=500, content={"ok": False, "message": "写入 .env/llm_config.json 失败：" + str(ex)})
    return {"ok": True, "configured": True, "base_url": base_url, "model": model}


def _extract_json_object(raw_text: str) -> Optional[dict]:
    """从模型文本中提取首个合法 JSON 对象（兼容 ```json ... ``` 围栏与前后杂字）。"""
    s = (raw_text or "").strip()
    if not s:
        return None
    fence = re.search(r"```(?:json)?\s*(\{[\s\S]*?\})\s*```", s, re.IGNORECASE)
    if fence:
        try:
            obj = json.loads(fence.group(1))
            if isinstance(obj, dict):
                return obj
        except Exception:
            pass
    try:
        obj = json.loads(s)
        if isinstance(obj, dict):
            return obj
    except Exception:
        pass
    start = s.find("{")
    end = s.rfind("}")
    if start >= 0 and end > start:
        try:
            obj = json.loads(s[start:end + 1])
            if isinstance(obj, dict):
                return obj
        except Exception:
            pass
    return None


def _clamp_score(v) -> Optional[float]:
    if v is None or isinstance(v, bool):
        return None
    try:
        fv = float(v)
        if math.isnan(fv) or math.isinf(fv):
            return None
        return round(max(0.0, min(100.0, fv)), 1)
    except (TypeError, ValueError):
        return None


def _normalize_error_type(val) -> Optional[str]:
    low = str(val or "").strip().lower()
    if not low or low in ("none", "ok", "correct", "null"):
        return None
    if "omit" in low or "miss" in low or "skip" in low:
        return "Omission"
    if "insert" in low or "extra" in low or "add" in low:
        return "Insertion"
    return "Mispronunciation"


def _normalize_llm_assessment(parsed: dict, reference_text: str, compared_with_ref: bool,
                              ref_sec: Optional[float], user_sec: Optional[float]) -> dict:
    raw_scores = parsed.get("scores") if isinstance(parsed.get("scores"), dict) else {}
    acc = _clamp_score(raw_scores.get("accuracy"))
    flu = _clamp_score(raw_scores.get("fluency"))
    comp = _clamp_score(raw_scores.get("completeness"))
    pros = _clamp_score(raw_scores.get("prosody"))
    pron = _clamp_score(raw_scores.get("pronunciation"))
    valid_dims = [x for x in (acc, flu, comp, pros) if x is not None]
    if pron is None and valid_dims:
        pron = round(sum(valid_dims) / len(valid_dims), 1)
    if acc is None:
        acc = pron

    # 规整逐词列表：对齐参考原文词序列，防止前端错位
    raw_words = parsed.get("words") if isinstance(parsed.get("words"), list) else []
    norm_fn = lambda w: re.sub(r"[^a-z0-9']", "", (w or "").lower())
    parsed_items = []
    for item in raw_words:
        if not isinstance(item, dict):
            continue
        wtxt = str(item.get("word") or "").strip()
        if not wtxt:
            continue
        err = _normalize_error_type(item.get("error"))
        wacc = _clamp_score(item.get("accuracy"))
        tip = str(item.get("tip") or "").strip()
        if err == "Omission" and wacc is None:
            wacc = 0.0
        parsed_items.append({
            "word": wtxt, "norm": norm_fn(wtxt),
            "accuracy": wacc, "error": err, "tip": tip,
        })

    ref_tokens = re.findall(r"[A-Za-z0-9']+", reference_text or "")
    aligned_words = []
    pi = 0
    for rtok in ref_tokens:
        rnorm = norm_fn(rtok)
        # 吸收前面可能的多读 Insertion
        while pi < len(parsed_items) and parsed_items[pi]["error"] == "Insertion":
            ins = parsed_items[pi]
            aligned_words.append({
                "word": ins["word"], "accuracy": ins["accuracy"],
                "error": "Insertion", "tip": ins["tip"], "phonemes": [],
            })
            pi += 1
        hit = None
        for look in range(pi, min(len(parsed_items), pi + 3)):
            if parsed_items[look]["norm"] == rnorm:
                hit = look
                break
        if hit is not None:
            # 跳过之间未匹配的项（若标为 Insertion 则保留）
            for k in range(pi, hit):
                if parsed_items[k]["error"] == "Insertion":
                    ins = parsed_items[k]
                    aligned_words.append({
                        "word": ins["word"], "accuracy": ins["accuracy"],
                        "error": "Insertion", "tip": ins["tip"], "phonemes": [],
                    })
            m = parsed_items[hit]
            aligned_words.append({
                "word": rtok,
                "accuracy": m["accuracy"] if m["accuracy"] is not None else (0.0 if m["error"] == "Omission" else acc),
                "error": m["error"],
                "tip": m["tip"],
                "phonemes": [],
            })
            pi = hit + 1
        else:
            aligned_words.append({
                "word": rtok, "accuracy": acc, "error": None, "tip": "", "phonemes": [],
            })
    while pi < len(parsed_items):
        if parsed_items[pi]["error"] == "Insertion":
            ins = parsed_items[pi]
            aligned_words.append({
                "word": ins["word"], "accuracy": ins["accuracy"],
                "error": "Insertion", "tip": ins["tip"], "phonemes": [],
            })
        pi += 1

    raw_coach = parsed.get("coach") if isinstance(parsed.get("coach"), dict) else {}
    summary = str(raw_coach.get("summary") or "").strip()
    raw_issues = raw_coach.get("issues") if isinstance(raw_coach.get("issues"), list) else []
    issues = [str(x).strip() for x in raw_issues if str(x or "").strip()][:4]
    linking_guide = str(raw_coach.get("linking_guide") or "").strip()

    return {
        "ok": True,
        "engine": "llm",
        "compared_with_ref": compared_with_ref,
        "durations": {"ref_sec": ref_sec, "user_sec": user_sec},
        "recognized": str(parsed.get("recognized") or "").strip(),
        "scores": {
            "pronunciation": pron,
            "accuracy": acc,
            "fluency": flu,
            "completeness": comp,
            "prosody": pros,
        },
        "words": aligned_words,
        "coach": {
            "summary": summary,
            "issues": issues,
            "linking_guide": linking_guide,
        },
    }


def _assess_llm(user_wav: str, reference_text: str, accent: str, ref_wav: Optional[str] = None) -> dict:
    """将用户录音（+ 可选视频原声参考片段）发送到 OpenAI 兼容多模态端点，返回结构化评分与中文教练点评。"""
    cfg = _get_llm_config()
    if not cfg["configured"]:
        return {"ok": False, "error": "not_configured",
                "message": "未配置 AI 教练模型。请在 .env/llm_config.json 中配置 base_url、api_key、model。"}

    user_sec = _wav_duration_sec(user_wav)
    ref_sec = _wav_duration_sec(ref_wav) if ref_wav else None
    compared_with_ref = bool(ref_wav)

    user_b64 = base64.b64encode(Path(user_wav).read_bytes()).decode("ascii")
    ref_b64 = base64.b64encode(Path(ref_wav).read_bytes()).decode("ascii") if ref_wav else None

    system_prompt = (
        "You are a strict, perceptive English pronunciation & shadowing coach for Chinese learners.\n"
        "You MUST evaluate directly from the actual audio waveform(s) you hear — NEVER copy reference_text blindly.\n"
        "If no real audio is audible or you only see a placeholder like '[attachment audio/wav]', "
        "return ONLY: {\"audio_received\": false, \"recognized\": \"\"}.\n"
        "If the learner's recording is silent or unintelligible noise, return ONLY: "
        "{\"audio_received\": true, \"recognized\": \"\"}.\n\n"
        "Scoring rubric (strict, realistic — do NOT inflate scores):\n"
        "- 90-100: Near-native clarity, accurate stress, natural linking & intonation.\n"
        "- 75-89: Clear and intelligible, with minor accent, stress, ending-consonant, or flat-rhythm flaws.\n"
        "- 60-74: Noticeable mispronunciations, skipped/swallowed words, or hesitant pauses.\n"
        "- <60: Heavy omissions, major mispronunciations, or mostly unintelligible.\n\n"
        "Output ONLY a single valid JSON object (no markdown fences, no extra prose) with this exact schema:\n"
        "{\n"
        "  \"audio_received\": true,\n"
        "  \"recognized\": \"exact verbatim transcription of what the learner ACTUALLY spoke (include stumbles/wrong words, omit skipped words)\",\n"
        "  \"scores\": {\n"
        "    \"pronunciation\": 0-100,\n"
        "    \"accuracy\": 0-100,\n"
        "    \"fluency\": 0-100,\n"
        "    \"completeness\": 0-100,\n"
        "    \"prosody\": 0-100\n"
        "  },\n"
        "  \"words\": [\n"
        "    {\"word\": \"each word from reference_text in order (plus any Insertion)\", \"accuracy\": 0-100, "
        "\"error\": \"None\"|\"Mispronunciation\"|\"Omission\"|\"Insertion\", "
        "\"tip\": \"简短中文纠音提示（仅对 accuracy<80 或有错的词填写，发音好的词留空字符串）\"}\n"
        "  ],\n"
        "  \"coach\": {\n"
        "    \"summary\": \"一句简练中文总评（语速、清晰度、自然度）\",\n"
        "    \"issues\": [\"最值得优先改的 2-3 条具体中文建议，每条 1-2 句，指出具体词的重音/口型/吞音/语调或连读差异\"],\n"
        "    \"linking_guide\": \"对原句做轻量重音/连读/停顿标注（用大写标重读音节、‿标连读、/标自然停顿、↗↘标关键语调）\"\n"
        "  }\n"
        "}"
    )

    if compared_with_ref and ref_b64:
        user_content = [
            {
                "type": "text",
                "text": (
                    f"Reference text: {reference_text}\n"
                    f"Target accent: {accent}\n"
                    f"Reference clip duration: {ref_sec}s; Learner recording duration: {user_sec}s.\n"
                    "Audio 1 is the NATIVE REFERENCE clip from the video:"
                ),
            },
            {"type": "input_audio", "input_audio": {"data": ref_b64, "format": "wav"}},
            {
                "type": "text",
                "text": (
                    "Audio 2 is the LEARNER'S SHADOWING recording. "
                    "Listen carefully to BOTH Audio 1 and Audio 2. First transcribe what the learner actually spoke in Audio 2, "
                    "then compare Audio 2 directly against Audio 1's intonation, stress, linking/reduction, and pacing. "
                    "Return ONLY the strict JSON object:"
                ),
            },
            {"type": "input_audio", "input_audio": {"data": user_b64, "format": "wav"}},
        ]
    else:
        user_content = [
            {
                "type": "text",
                "text": (
                    f"Reference text: {reference_text}\n"
                    f"Target accent: {accent}\n"
                    f"Learner recording duration: {user_sec}s.\n"
                    "Listen carefully to the learner's recording below, transcribe faithfully what they actually spoke, "
                    "and evaluate pronunciation, stress, fluency, completeness, and prosody. Return ONLY the strict JSON object:"
                ),
            },
            {"type": "input_audio", "input_audio": {"data": user_b64, "format": "wav"}},
        ]

    payload = {
        "model": cfg["model"],
        "temperature": 0.2,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_content},
        ],
    }

    headers = {"Content-Type": "application/json"}
    if cfg["api_key"]:
        headers["Authorization"] = f"Bearer {cfg['api_key']}"

    req = urllib.request.Request(
        f"{cfg['base_url']}/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=cfg["timeout"]) as resp:
            raw_body = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as ex:
        err_txt = ex.read().decode("utf-8", "replace")[:300]
        return {"ok": False, "error": "llm_http",
                "message": f"AI 教练服务返回 HTTP {ex.code}：{err_txt}"}
    except urllib.error.URLError as ex:
        return {"ok": False, "error": "llm_connection",
                "message": f"连不上本地 AI 教练端点（{cfg['base_url']}）：{ex.reason}。请确认本地服务已启动，或切到 Azure / 基础引擎。"}
    except TimeoutError:
        return {"ok": False, "error": "llm_timeout",
                "message": "AI 教练评分超时，请稍后重试或切回 Azure / 基础引擎。"}
    except Exception as ex:
        return {"ok": False, "error": "llm_error", "message": f"AI 教练调用失败：{ex}"}

    try:
        resp_json = json.loads(raw_body)
        content = ""
        if resp_json.get("choices"):
            content = (resp_json["choices"][0].get("message", {}).get("content") or "").strip()
    except Exception as ex:
        return {"ok": False, "error": "llm_parse", "message": f"AI 教练响应格式异常：{ex}"}

    low_content = content.lower()
    if "[attachment audio/" in low_content or "cannot access the audio" in low_content or "can't access the audio" in low_content or "can’t access the audio" in low_content:
        return {"ok": False, "error": "audio_unsupported",
                "message": f"模型 {cfg['model']} 未收到真实音频数据（可能路由到了不支持音频的模型）。请确认 {cfg['model']} 支持原生音频输入（input_audio）。"}

    parsed = _extract_json_object(content)
    if not parsed:
        return {"ok": False, "error": "llm_parse",
                "message": "AI 教练未返回规范的 JSON 评分结果，请重试一次。"}

    if parsed.get("audio_received") is False:
        return {"ok": False, "error": "audio_unsupported",
                "message": f"模型 {cfg['model']} 反馈未收到音频，请检查本地网关的音频透传与模型组成员配置。"}

    if not str(parsed.get("recognized") or "").strip():
        return {"ok": False, "error": "no_speech",
                "message": "没听到清晰的语音，请靠近麦克风重读。"}

    return _normalize_llm_assessment(parsed, reference_text, compared_with_ref, ref_sec, user_sec)


@app.post("/api/assess-llm")
async def api_assess_llm(audio: UploadFile = File(...),
                         reference_text: str = Form(...),
                         accent: str = Form("en-US"),
                         audio_url: Optional[str] = Form(None),
                         ref_start: Optional[float] = Form(None),
                         ref_end: Optional[float] = Form(None)):
    cfg = _get_llm_config()
    if not cfg["configured"]:
        return JSONResponse(status_code=503, content={
            "ok": False, "error": "not_configured",
            "message": "未配置 AI 教练模型。请在 .env/llm_config.json 中配置 base_url、api_key、model。"})
    raw = await audio.read()
    if not raw:
        return JSONResponse(status_code=400, content={"ok": False, "error": "empty", "message": "没收到音频。"})
    suffix = os.path.splitext(audio.filename or "")[1] or ".webm"
    language = accent if accent in ("en-US", "en-GB") else "en-US"
    user_wav = None
    ref_wav = None
    try:
        user_wav = await run_in_threadpool(_to_wav16k, raw, suffix)
        if audio_url and ref_start is not None and ref_end is not None:
            ref_wav = await run_in_threadpool(_slice_ref_wav16k, audio_url, ref_start, ref_end)
        return await run_in_threadpool(_assess_llm, user_wav, reference_text, language, ref_wav)
    except subprocess.CalledProcessError as ex:
        return JSONResponse(status_code=400, content={
            "ok": False, "error": "transcode",
            "message": "音频转码失败：" + (ex.stderr or b"").decode("utf-8", "ignore")[-300:]})
    except Exception as ex:
        return JSONResponse(status_code=500, content={"ok": False, "error": "assess_llm", "message": str(ex)})
    finally:
        for p in (user_wav, ref_wav):
            if p:
                try:
                    os.unlink(p)
                except OSError:
                    pass


# ---------- Azure key 设置面板（App 内填 key，存了即时生效、无需重启）----------
@app.get("/api/config/azure")
async def get_azure_config():
    tail = AZURE_KEY[-4:] if (AZURE_KEY and len(AZURE_KEY) >= 4) else ""
    return {"configured": bool(AZURE_KEY), "region": AZURE_REGION,
            "key_tail": tail, "locked": bool(AZURE_ENV_KEY)}


@app.post("/api/config/azure")
async def set_azure_config(request: Request):
    """把 key/region 写进 .env/azure_key.txt 并更新全局，立刻生效。环境变量配过的话拒绝覆盖。"""
    global AZURE_KEY, AZURE_REGION
    if AZURE_ENV_KEY:
        return JSONResponse(status_code=409, content={
            "ok": False, "message": "已用环境变量 AZURE_SPEECH_KEY 配置，设置面板不覆盖它。"})
    try:
        data = await request.json()
    except Exception:
        data = {}
    key = (data.get("key") or "").strip()
    region = (data.get("region") or "").strip() or "southeastasia"
    if not key:
        return JSONResponse(status_code=400, content={"ok": False, "message": "key 不能为空。"})
    try:
        AZURE_KEY_FILE.parent.mkdir(parents=True, exist_ok=True)
        AZURE_KEY_FILE.write_text(key + "\n" + region + "\n", encoding="utf-8")
    except OSError as ex:
        return JSONResponse(status_code=500, content={"ok": False, "message": "写入 .env/azure_key.txt 失败：" + str(ex)})
    AZURE_KEY = key
    AZURE_REGION = region
    return {"ok": True, "configured": True, "region": region, "key_tail": key[-4:] if len(key) >= 4 else ""}


# ---------- 基础识别（本地 Whisper，免费离线；跟读没配 Azure 时的兜底，不依赖 Google）----------
def _transcribe_text(wav_path: str) -> str:
    """对一小段录音做本地转写，返回整段文字（用于跟读"基础"引擎的文字匹配）。"""
    global _whisper
    if _whisper is None:
        from faster_whisper import WhisperModel
        _whisper = WhisperModel(WHISPER_MODEL, device="cpu", compute_type="int8", cpu_threads=6)
    segs, _ = _whisper.transcribe(wav_path, language="en", beam_size=1, condition_on_previous_text=False)
    return " ".join(s.text.strip() for s in segs).strip()


@app.post("/api/transcribe")
async def api_transcribe(audio: UploadFile = File(...)):
    raw = await audio.read()
    if not raw:
        return JSONResponse(status_code=400, content={"ok": False, "message": "没收到音频。"})
    suffix = os.path.splitext(audio.filename or "")[1] or ".webm"
    wav = None
    try:
        wav = await run_in_threadpool(_to_wav16k, raw, suffix)
        user_sec = _wav_duration_sec(wav)
        text = await run_in_threadpool(_transcribe_text, wav)
        return {"ok": True, "text": text, "durations": {"ref_sec": None, "user_sec": user_sec}}
    except subprocess.CalledProcessError as ex:
        return JSONResponse(status_code=400, content={
            "ok": False, "message": "音频转码失败：" + (ex.stderr or b"").decode("utf-8", "ignore")[-300:]})
    except Exception as ex:
        return JSONResponse(status_code=500, content={"ok": False, "message": "本地识别失败：" + str(ex)})
    finally:
        if wav:
            try: os.unlink(wav)
            except OSError: pass


# ---------- 上传 PDF / Word 提取文字 ----------
def _clean_doc_text(t: str) -> str:
    """整理提取出的文本：去 PDF 断词换行、段内换行合成空格、保留段落分隔（每段一行）。
    这样前端 splitSentences 只按句末标点切句，不会被 PDF 的行内换行错切。"""
    t = t.replace("\r", "\n")
    t = re.sub(r"-\n(\w)", r"\1", t)                 # 修 PDF 常见的断词换行 exam-\nple -> example
    out = []
    for para in re.split(r"\n\s*\n+", t):            # 空行分段
        line = " ".join(s.strip() for s in para.split("\n") if s.strip())
        line = re.sub(r"[ \t]{2,}", " ", line).strip()
        if line:
            out.append(line)
    return "\n".join(out)


def _extract_doc_text(raw: bytes, filename: str) -> str:
    import io
    ext = os.path.splitext(filename or "")[1].lower()
    if ext == ".pdf":
        from pypdf import PdfReader
        reader = PdfReader(io.BytesIO(raw))
        return "\n\n".join((p.extract_text() or "") for p in reader.pages).strip()
    if ext == ".docx":
        import docx
        d = docx.Document(io.BytesIO(raw))
        return "\n".join(p.text for p in d.paragraphs if p.text.strip()).strip()
    if ext == ".doc":
        raise ValueError("doc_old")
    raise ValueError("unsupported")


@app.post("/api/extract-doc")
async def api_extract_doc(doc: UploadFile = File(...)):
    raw = await doc.read()
    if not raw:
        return JSONResponse(status_code=400, content={"ok": False, "message": "没收到文件。"})
    name = doc.filename or ""
    ext = os.path.splitext(name)[1].lower()
    try:
        text = await run_in_threadpool(_extract_doc_text, raw, name)
    except ValueError as ve:
        msg = ("旧版 .doc 暂不支持，请用 Word 另存为 .docx 或导出 PDF 再上传。"
               if str(ve) == "doc_old" else "只支持 PDF 和 .docx 文件。")
        return JSONResponse(status_code=400, content={"ok": False, "message": msg})
    except Exception as ex:
        return JSONResponse(status_code=500, content={"ok": False, "message": "解析失败：" + str(ex)})
    text = _clean_doc_text(text)
    if not text:
        msg = ("这个 PDF 没有可提取的文字（多半是扫描/图片版），需要 OCR 才能识别，暂未支持。"
               if ext == ".pdf" else "文档里没提取到文字。")
        return JSONResponse(status_code=400, content={"ok": False, "message": msg})
    return {"ok": True, "text": text, "chars": len(text)}


# ---------- 盲听免空格：按真实英文词切（答案词优先消歧）----------
# 和"把字母对齐到答案"无关：用词频做动态规划断词，歧义处偏向答案里出现过的词，
# 所以打对的能拿全分，听错的也切成可读真词，不会把 long day 毁成 longd ay。
_WS_READY = False
_WS_TOTAL = 1

def _ws_prepare():
    global _WS_READY, _WS_TOTAL
    if not _WS_READY:
        from wordsegment import load as _load, UNIGRAMS
        _load()
        _WS_TOTAL = sum(UNIGRAMS.values()) or 1
        _WS_READY = True


def word_break(text: str, answer: str, maxlen: int = 20):
    from wordsegment import UNIGRAMS
    _ws_prepare()
    s = "".join(c for c in text.lower() if c.isalpha())   # 只留字母：忽略用户打的空格/标点（含手误的空格）
    if not s:
        return []
    ans = {}
    for tok in re.findall(r"[a-z']+", answer.lower()):
        ans[tok.replace("'", "")] = tok                   # 去撇号做键，值=原词（带撇号，回显时还原，如 youre->you're）

    def cost(w: str) -> float:
        if w in ans:
            return 0.5                                    # 答案里的词：强烈偏向，消歧
        c = UNIGRAMS.get(w)
        if c:
            return -math.log10(c / _WS_TOTAL)             # 常见词：词频越高越便宜
        return 12 + len(w)                                # 未知词重罚：逼着切成已知词

    n = len(s)
    best = [0.0] + [float("inf")] * n
    back = [0] * (n + 1)
    for i in range(1, n + 1):
        for j in range(max(0, i - maxlen), i):
            v = best[j] + cost(s[j:i])
            if v < best[i]:
                best[i] = v
                back[i] = j
    out, i = [], n
    while i > 0:
        j = back[i]
        w = s[j:i]
        out.append(ans.get(w, w))
        i = j
    return out[::-1]


class SegReq(BaseModel):
    text: str
    answer: str = ""


@app.post("/api/segment")
async def api_segment(req: SegReq):
    words = await run_in_threadpool(word_break, req.text, req.answer)
    return {"words": words}


# ---------- 音标：本地 CMU 词典→IPA（离线、覆盖广、不依赖国外词典 API）----------
_e2ipa = None
@app.get("/api/ipa")
async def api_ipa(word: str = ""):
    """查单词音标。本地 eng_to_ipa（含 CMU 词典，规则/不规则/人名/缩写都覆盖）。
    查不到的生僻/合成词返回空串，前端再退到在线词典兜底。"""
    global _e2ipa
    w = (word or "").strip()
    if not w:
        return {"ipa": ""}
    try:
        if _e2ipa is None:
            import eng_to_ipa as _e2ipa
        res = _e2ipa.convert(w)
    except Exception:
        return {"ipa": ""}
    ok = bool(res) and "*" not in res and res.strip().lower() != w.lower()
    return {"ipa": res if ok else ""}


@app.get("/api/health")
async def health():
    llm_cfg = _get_llm_config()
    return {
        "ok": True,
        "azure": bool(AZURE_KEY),
        "region": AZURE_REGION,
        "llm": llm_cfg["configured"],
        "llm_model": llm_cfg["model"] if llm_cfg["configured"] else "",
    }


# ---------- 练习历史持久化 + 视频孤儿媒体文件清理（零数据库，JSON 落盘）----------
HISTORY_FILE = MEDIA / "history.json"
HISTORY_LIMIT = 50
_hist_lock = threading.Lock()
_VID_RE = re.compile(r"^/media/([a-f0-9]{8,16})(?:\.vocals)?\.mp3$")


def _read_history_unlocked() -> list:
    if not HISTORY_FILE.is_file():
        return []
    try:
        raw = json.loads(HISTORY_FILE.read_text(encoding="utf-8"))
        if not isinstance(raw, list):
            return []
        entries = [e for e in raw if isinstance(e, dict) and e.get("id") is not None]
        entries.sort(key=lambda e: e.get("updatedAt") or 0, reverse=True)
        return entries
    except Exception:
        return []


def _write_history_unlocked(entries: list) -> list:
    entries.sort(key=lambda e: e.get("updatedAt") or 0, reverse=True)
    kept = entries[:HISTORY_LIMIT]
    dropped = entries[HISTORY_LIMIT:]
    tmp = tempfile.NamedTemporaryFile("w", dir=str(MEDIA), suffix=".tmp", delete=False, encoding="utf-8")
    try:
        json.dump(kept, tmp, ensure_ascii=False)
        tmp.close()
        os.replace(tmp.name, HISTORY_FILE)
    except Exception:
        tmp.close()
        try:
            os.unlink(tmp.name)
        except OSError:
            pass
        raise
    for old in dropped:
        if old.get("source") == "video":
            _cleanup_orphan_media(old.get("audioUrl"), kept)
    return kept


def _cleanup_orphan_media(audio_url: Optional[str], remaining_entries: list) -> int:
    """当某条视频历史被删除且无其他历史引用同一 vid 时，清理 media/<vid>* 音频与字幕文件。"""
    m = _VID_RE.match((audio_url or "").strip())
    if not m:
        return 0
    vid = m.group(1)
    for e in remaining_entries:
        em = _VID_RE.match((e.get("audioUrl") or "").strip())
        if em and em.group(1) == vid:
            return 0
    removed = 0
    media_root = MEDIA.resolve()
    for p in MEDIA.glob(f"{vid}*"):
        try:
            rp = p.resolve()
            if rp.parent == media_root and rp.is_file() and rp.name != "history.json" \
                    and rp.suffix.lower() in {".mp3", ".vtt", ".m4a", ".webm", ".opus", ".wav"}:
                rp.unlink()
                removed += 1
        except OSError:
            pass
    return removed


def _valid_entry(e: object) -> bool:
    return (isinstance(e, dict) and e.get("id") is not None
            and isinstance(e.get("sentences"), list) and len(e["sentences"]) > 0)


@app.get("/api/history")
async def api_get_history():
    def _op():
        with _hist_lock:
            return _read_history_unlocked()
    entries = await run_in_threadpool(_op)
    return {"ok": True, "entries": entries}


@app.post("/api/history")
async def api_save_history(request: Request):
    """支持单条保存 {"entry": {...}} 或首次迁移批量合并 {"entries": [...]}。"""
    try:
        body = await request.json()
    except Exception:
        return JSONResponse(status_code=400, content={"ok": False, "message": "无效的 JSON"})
    if not isinstance(body, dict):
        return JSONResponse(status_code=400, content={"ok": False, "message": "请求格式错误"})

    incoming = []
    if isinstance(body.get("entries"), list):
        incoming = [e for e in body["entries"] if _valid_entry(e)]
    elif _valid_entry(body.get("entry")):
        incoming = [body["entry"]]
    elif _valid_entry(body):
        incoming = [body]

    def _op():
        with _hist_lock:
            cur = _read_history_unlocked()
            if not incoming:
                return cur
            by_id = {str(e["id"]): e for e in cur}
            for item in incoming:
                k = str(item["id"])
                prev = by_id.get(k)
                if prev is None or (item.get("updatedAt") or 0) >= (prev.get("updatedAt") or 0):
                    by_id[k] = item
            return _write_history_unlocked(list(by_id.values()))

    entries = await run_in_threadpool(_op)
    return {"ok": True, "entries": entries}


@app.delete("/api/history/{entry_id}")
async def api_delete_history(entry_id: str):
    def _op():
        with _hist_lock:
            cur = _read_history_unlocked()
            target = None
            kept = []
            for e in cur:
                if str(e.get("id")) == str(entry_id) and target is None:
                    target = e
                else:
                    kept.append(e)
            removed_files = 0
            if target is not None:
                kept = _write_history_unlocked(kept)
                if target.get("source") == "video":
                    removed_files = _cleanup_orphan_media(target.get("audioUrl"), kept)
            return target is not None, kept, removed_files

    deleted, entries, removed_files = await run_in_threadpool(_op)
    return {"ok": True, "deleted": deleted, "removed_files": removed_files, "entries": entries}


@app.post("/api/history/{entry_id}/resplit")
async def api_resplit_history(entry_id: str):
    """用新版 VTT 词级断句引擎重新切分已保存的视频历史（无需重新下载视频）。"""
    def _op():
        with _hist_lock:
            entries = _read_history_unlocked()
            idx = next((i for i, e in enumerate(entries) if str(e.get("id")) == str(entry_id)), -1)
            if idx < 0:
                return 404, {"ok": False, "message": "未找到这条历史记录。"}
            entry = entries[idx]
            if entry.get("source") != "video":
                return 400, {"ok": False, "message": "仅视频素材支持从本地字幕重新断句。"}
            m = _VID_RE.match((entry.get("audioUrl") or "").strip())
            if not m:
                return 400, {"ok": False, "message": "未找到对应的本地音频标识。"}
            vid = m.group(1)
            vtts = glob.glob(str(MEDIA / f"{vid}*.vtt"))
            best_vtt = _pick_best_vtt(vtts)
            if not best_vtt:
                return 404, {"ok": False, "message": "本地未找到对应的 .vtt 字幕文件（可能原视频走的是 Whisper 转写）。"}

            vtt_words = parse_vtt_words(best_vtt)
            if not vtt_words:
                return 400, {"ok": False, "message": "本地字幕文件为空或无法解析。"}

            clip_start = entry.get("clipStart")
            clip_end = entry.get("clipEnd")
            if clip_start is not None and clip_end is not None and clip_end > clip_start:
                vtt_words = [w for w in vtt_words if w[1] > clip_start and w[0] < clip_end]
                offset = float(clip_start)
            else:
                orig_timing = entry.get("timing") or []
                orig_max = max((t.get("end") or 0 for t in orig_timing if isinstance(t, dict)), default=0)
                vtt_max = vtt_words[-1][1]
                if orig_max > 0 and vtt_max > orig_max + 30:
                    return 400, {"ok": False, "message": "该历史是局部裁剪片段且未记录裁剪时间窗，请用原视频链接重新提取。"}
                offset = 0.0

            new_sents = words_to_sentences(vtt_words, offset)
            if not new_sents:
                return 400, {"ok": False, "message": "重新断句未产出有效句子。"}

            entry["sentences"] = [s["text"] for s in new_sents]
            entry["timing"] = [{"start": s["start"], "end": s["end"]} for s in new_sents]
            entry["total"] = len(new_sents)
            max_idx = max(0, len(new_sents) - 1)
            idx_by = entry.get("idxBy") or {}
            entry["idxBy"] = {
                "blind": min(idx_by.get("blind", 0) or 0, max_idx),
                "listen": min(idx_by.get("listen", 0) or 0, max_idx),
                "shadow": min(idx_by.get("shadow", 0) or 0, max_idx),
            }
            entry["idx"] = entry["idxBy"]["blind"]
            entry["updatedAt"] = int(entry.get("updatedAt") or 0) + 1
            entries[idx] = entry
            _write_history_unlocked(entries)
            return 200, {"ok": True, "entry": entry}

    status, payload = await run_in_threadpool(_op)
    if status != 200:
        return JSONResponse(status_code=status, content=payload)
    return payload


@app.get("/media/history.json", include_in_schema=False)
async def _block_raw_history():
    return JSONResponse(status_code=404, content={"detail": "Not Found"})


# 仅公开首页、前端静态目录和练习媒体，避免把 .env、密钥等项目文件暴露为静态资源。
@app.get("/")
@app.get("/index.html", include_in_schema=False)
async def index():
    return FileResponse(BASE / "index.html")

app.mount("/static", StaticFiles(directory=str(STATIC)), name="static")
app.mount("/media", StaticFiles(directory=str(MEDIA)), name="media")
