// ===== 全局状态 =====
const ACCENT_VOICE = { 'en-US':'en-US-AvaNeural', 'en-GB':'en-GB-SoniaNeural' };
const state = {
  sentences:[], idx:0, idxBy:{blind:0,listen:0,shadow:0},
  accent:'en-US', voice:'en-US-AvaNeural', rate:1.0,
  mode:'blind', source:'text', title:'', histId:null,
  timing:null, audioUrl:null, clipStart:null, clipEnd:null,
  loop:false, flowTime:null
};

let blindChecked = false;   // 当前句盲听是否已比对（Enter：未比对→比对 / 已比对→下一句）
let loopTimer = null;       // 单句循环播放等待计时器
let loopBlocked = false;    // 录音期间同步封锁循环重播

// ===== 英文断句（兼容软折行、常见缩写、单字母缩写与小数） =====
function splitSentences(text){
  text = text.replace(/\r/g,'');
  const lines = text.split('\n'), blocks=[];
  for(const raw of lines){
    const line = raw.trim();
    if(!line) continue;
    if(!blocks.length){ blocks.push(line); continue; }
    const prev = blocks[blocks.length-1];
    const prevEnds = /[.!?]["')\]]?$/.test(prev);
    const startsNew = /^[A-Z0-9"'(\[]/.test(line) || /^[A-Za-z][\w'.\- ]{0,20}:/.test(line);
    if(prevEnds || startsNew) blocks.push(line);
    else blocks[blocks.length-1] = prev + ' ' + line;
  }
  const ABBR = new Set(['mr','mrs','ms','dr','prof','sr','jr','st','vs','etc','no','fig','inc','ltd','co','dept','approx','jan','feb','mar','apr','jun','jul','aug','sep','sept','oct','nov','dec']);
  const out=[];
  for(const block of blocks){
    let start=0; const re=/[.!?]+["')\]]?/g; let m;
    while((m=re.exec(block))){
      const endIdx=m.index+m[0].length;
      const after=block.slice(endIdx);
      const realBoundary = /^\s+["'(\[]?[A-Z0-9]/.test(after) || /^\s*$/.test(after);
      if(!realBoundary) continue;
      const before=block.slice(start, m.index+1);
      const lw=((before.match(/(\S+)$/)||[''])[0]).replace(/[.!?]+$/,'').toLowerCase();
      const isAbbr = ABBR.has(lw) || /^[a-z]$/.test(lw) || /^([a-z]\.)+[a-z]?$/.test(lw);
      const numDot = /\d/.test(block[m.index-1]||'') && /\d/.test(block[endIdx]||'');
      if(isAbbr || numDot) continue;
      out.push(block.slice(start,endIdx).trim()); start=endIdx;
    }
    const tail=block.slice(start).trim(); if(tail) out.push(tail);
  }
  return out.filter(Boolean);
}

// ===== TTS 缓存与浏览器兜底嗓音 =====
let voices=[];
const loadVoices=()=>{ voices = (typeof speechSynthesis!=='undefined' && speechSynthesis.getVoices) ? speechSynthesis.getVoices() : []; };
loadVoices();
if(typeof speechSynthesis!=='undefined') speechSynthesis.onvoiceschanged=loadVoices;

function pickVoice(lang){
  return voices.find(v=>v.lang===lang)
    || voices.find(v=>v.lang&&v.lang.replace('_','-')===lang)
    || voices.find(v=>v.lang&&v.lang.startsWith(lang.slice(0,2))) || null;
}
function browserSpeak(text,rate){
  if(typeof speechSynthesis==='undefined') return;
  speechSynthesis.cancel();
  const u=new SpeechSynthesisUtterance(text); u.lang=state.accent; u.rate=rate;
  const v=pickVoice(state.accent); if(v) u.voice=v;
  speechSynthesis.speak(u);
}

// 三音轨隔离：player 专管句子/连读主音频；wordPlayer 专管查词发音；recPlayer 专管回听用户录音
const player = new Audio();
const wordPlayer = new Audio();
const recPlayer = new Audio();
const ttsCache = new Map(), ttsInflight = new Map();

function b64url(b64,mime){
  const bin=atob(b64), u8=new Uint8Array(bin.length);
  for(let i=0;i<bin.length;i++) u8[i]=bin.charCodeAt(i);
  return URL.createObjectURL(new Blob([u8],{type:mime}));
}
function ttsKey(text,rate,voice=state.voice){ return voice+'|'+rate+'|'+text; }
async function ttsFetch(text,rate,voice=state.voice){
  const key=ttsKey(text,rate,voice);
  if(ttsCache.has(key)) return ttsCache.get(key);
  if(ttsInflight.has(key)) return ttsInflight.get(key);
  const p=(async()=>{
    const res=await fetch('/api/tts',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({text,voice,rate})});
    if(!res.ok) throw new Error('tts');
    const data=await res.json();
    const marks=data.marks||[];
    const lastM=marks.length ? marks[marks.length-1] : null;
    const approxDur = lastM ? (lastM.t + (lastM.d||0.2) + 0.18) : 0;
    const val={ url:b64url(data.audio_b64,data.mime), marks, approxDur };
    ttsCache.set(key,val); return val;
  })();
  ttsInflight.set(key,p);
  try{ return await p; } finally{ ttsInflight.delete(key); }
}
function prefetch(text){ if(text) ttsFetch(text,state.rate).catch(()=>{}); }

// ===== 主播放器定位、进度条与分段连读状态 =====
let hlSpans=[], hlTimes=[], hlPrev=-1, rafId=null;
let pendingSeek=null, playGen=0, wordGen=0, flowPrepGen=0;
let flowLoading=false, flowSeeking=false, flowSeekDirty=false;
let flowChunks=[], flowChunkIdx=0;   // 文本连读分段列表（短文本=1段，长文本=多段流式接力）

const FLOW_RESUME_MS = 2500;
let flowManualScroll=false, flowManualTimer=null, flowScrollbarActive=false, lastFlowTargetTop=-1;
let flowClickTimer=null;

function setPlayerTime(t){
  if(!Number.isFinite(t) || t<0) t=0;
  if(player.readyState>=1){
    pendingSeek=null;
    try{ player.currentTime=Math.min(t, player.duration>0 ? player.duration : t); }catch(e){}
  } else {
    pendingSeek=t;
  }
}

player.addEventListener('loadedmetadata',()=>{
  if(state.mode==='flow' && state.source!=='video' && player._scope==='flow' && flowChunks[flowChunkIdx]){
    if(Number.isFinite(player.duration) && player.duration>0){
      flowChunks[flowChunkIdx].realDur = player.duration;
    }
  }
  if(pendingSeek!=null){
    const t=pendingSeek; pendingSeek=null;
    try{ player.currentTime=Math.min(t, player.duration>0 ? player.duration : t); }catch(e){}
  }
  if(state.mode==='flow') syncFlowBar();
});
player.addEventListener('durationchange',()=>{
  if(state.mode==='flow' && state.source!=='video' && player._scope==='flow' && flowChunks[flowChunkIdx]){
    if(Number.isFinite(player.duration) && player.duration>0) flowChunks[flowChunkIdx].realDur = player.duration;
  }
  if(state.mode==='flow') syncFlowBar();
});
player.addEventListener('seeked',()=>{
  if(state.mode==='flow' && player._scope==='flow' && !flowSeeking) syncFlowBar();
});

function fmtClock(sec){
  if(!Number.isFinite(sec) || sec<0) sec=0;
  const s=Math.floor(sec), h=Math.floor(s/3600), m=Math.floor((s%3600)/60), r=s%60;
  const pad=n=>n<10?'0'+n:''+n;
  return h>0 ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
}

function chunkDur(c){ return c ? (c.realDur || c.estDur || 0) : 0; }
function chunkOffset(ci){
  let sum=0;
  for(let i=0;i<ci && i<flowChunks.length;i++) sum+=chunkDur(flowChunks[i]);
  return sum;
}
function getTextFlowTotalDur(){
  let sum=0;
  for(const c of flowChunks) sum+=chunkDur(c);
  return sum;
}
function findChunkAtTime(globalT){
  if(!flowChunks.length) return { ci:0, localT:0 };
  let acc=0;
  for(let i=0;i<flowChunks.length;i++){
    const d=chunkDur(flowChunks[i]);
    if(globalT < acc + d || i===flowChunks.length-1){
      return { ci:i, localT:Math.max(0, Math.min(d || globalT, globalT - acc)) };
    }
    acc+=d;
  }
  return { ci:0, localT:0 };
}

function getFlowDuration(){
  if(state.source==='video'){
    if(player._kind==='video' && Number.isFinite(player.duration) && player.duration>0) return player.duration;
    if(state.timing && state.timing.length) return state.timing[state.timing.length-1].end || 0;
    return 0;
  }
  if(flowChunks.length===1 && player._scope==='flow' && Number.isFinite(player.duration) && player.duration>0){
    flowChunks[0].realDur = player.duration;
    return player.duration;
  }
  if(flowChunks.length>0){
    // 至少首段已就绪才开启总时长显示，避免未合成前误拖空白音轨
    if(!flowChunks[0].url && player._scope!=='flow') return 0;
    return getTextFlowTotalDur();
  }
  return 0;
}

function getFlowCurrentTime(){
  if(player._scope!=='flow') return state.flowTime || 0;
  const local = pendingSeek!=null ? pendingSeek : (player.currentTime || 0);
  if(state.source==='video') return local;
  return chunkOffset(flowChunkIdx) + local;
}

function syncFlowBar(ctOverride){
  if(state.mode!=='flow') return;
  const seek=document.getElementById('flowSeek');
  const curEl=document.getElementById('flowCur'), durEl=document.getElementById('flowDur');
  const dur=getFlowDuration();
  let ct = ctOverride!=null ? ctOverride : getFlowCurrentTime();
  if(!Number.isFinite(ct) || ct<0) ct=0;
  if(dur>0 && ct>dur) ct=dur;
  seek.disabled = !(dur>0);
  if(!flowSeeking){
    seek.value = dur>0 ? Math.round((ct/dur)*1000) : 0;
    const curTxt=fmtClock(ct);
    if(curEl.textContent!==curTxt) curEl.textContent=curTxt;
  }
  const durTxt = (flowLoading && !(dur>0)) ? '加载中…' : (dur>0 ? fmtClock(dur) : '--:--');
  if(durEl.textContent!==durTxt) durEl.textContent=durTxt;
}

// ===== 连读滚动跟随 + 鼠标滑动接管 & 2.5s 自动归位 =====
function updateFollowBtn(){
  const btn=document.getElementById('flowFollowBtn');
  if(!btn) return;
  btn.style.display = (state.mode==='flow' && flowManualScroll && hlPrev>=0) ? 'inline-flex' : 'none';
}
function clearFlowManualScroll(){
  flowManualScroll=false; flowScrollbarActive=false; lastFlowTargetTop=-1;
  if(flowManualTimer){ clearTimeout(flowManualTimer); flowManualTimer=null; }
  updateFollowBtn();
}
function scrollFlowToActive(behavior='smooth', force=false){
  if(state.mode!=='flow' || flowManualScroll) return;
  if(hlPrev<0 || !hlSpans[hlPrev]) return;
  const box=document.getElementById('sentence'), sp=hlSpans[hlPrev];
  if(!box || box.scrollHeight<=box.clientHeight) return;
  const boxRect=box.getBoundingClientRect(), spRect=sp.getBoundingClientRect();
  const maxTop=Math.max(0, box.scrollHeight-box.clientHeight);
  const idealOffset=box.clientHeight*0.32;
  const target=Math.max(0, Math.min(maxTop, Math.round(box.scrollTop + (spRect.top - boxRect.top) - idealOffset)));
  if(!force && lastFlowTargetTop>=0 && Math.abs(target-lastFlowTargetTop)<12) return;
  lastFlowTargetTop=target;
  if(Math.abs(box.scrollTop-target)<2) return;
  if(typeof box.scrollTo==='function') box.scrollTo({ top:target, behavior });
  else box.scrollTop=target;
}
function resumeFlowAutoScroll(behavior='smooth'){
  clearFlowManualScroll();
  scrollFlowToActive(behavior, true);
}
function armFlowResumeTimer(){
  if(flowManualTimer) clearTimeout(flowManualTimer);
  flowManualTimer=setTimeout(()=>{
    flowManualTimer=null;
    if(state.mode!=='flow' || !flowManualScroll) return;
    if(window.getSelection && window.getSelection().toString().trim()){
      armFlowResumeTimer(); return;
    }
    flowScrollbarActive=false;
    if(hlPrev>=0 && hlSpans[hlPrev]) resumeFlowAutoScroll('smooth');
    else clearFlowManualScroll();
  }, FLOW_RESUME_MS);
}
function enterFlowManualScroll(cancelSmooth=false){
  if(state.mode!=='flow') return;
  const box=document.getElementById('sentence');
  if(!box || box.scrollHeight<=box.clientHeight) return;
  if(cancelSmooth && !flowManualScroll){
    const cur=box.scrollTop;
    if(typeof box.scrollTo==='function') box.scrollTo({ top:cur, behavior:'auto' });
    else box.scrollTop=cur;
  }
  flowManualScroll=true; lastFlowTargetTop=-1;
  updateFollowBtn();
  armFlowResumeTimer();
}

// ===== 高亮驱动 =====
function clearCurHighlight(){
  if(hlPrev>=0 && hlSpans[hlPrev]) hlSpans[hlPrev].classList.remove('cur');
  else hlSpans.forEach(s=>s.classList.remove('cur'));
  hlPrev=-1;
  updateFollowBtn();
}
function stopHighlight(){
  if(rafId) cancelAnimationFrame(rafId);
  rafId=null;
  clearCurHighlight();
  hlSpans=[]; hlTimes=[];
}
function updateFlowSentenceCounter(spanIdx){
  if(state.mode!=='flow') return;
  const n=state.sentences.length, el=document.getElementById('progress');
  const sp=spanIdx>=0 ? hlSpans[spanIdx] : null;
  const si=sp && sp.dataset.si!=null ? +sp.dataset.si : -1;
  el.textContent = si>=0 ? `全文 · 第 ${si+1} / ${n} 句` : `全文 · ${n} 句`;
}

function setHighlightIndex(idx){
  if(idx===hlPrev) return idx;
  if(hlPrev>=0 && hlSpans[hlPrev]) hlSpans[hlPrev].classList.remove('cur');
  if(idx>=0 && hlSpans[idx]) hlSpans[idx].classList.add('cur');
  hlPrev=idx;
  updateFlowSentenceCounter(idx);
  if(state.mode==='flow' && idx>=0){
    if(flowSeeking){ clearFlowManualScroll(); scrollFlowToActive('auto', true); }
    else if(flowManualScroll) updateFollowBtn();
    else scrollFlowToActive('smooth', false);
  }
  return idx;
}

function applyHighlightAt(globalCt){
  if(!hlSpans.length) return -1;
  if(state.source==='video' || !flowChunks.length){
    if(!hlTimes.length) return -1;
    let idx=-1;
    for(let i=0;i<hlTimes.length;i++){ if(hlTimes[i]<=globalCt+0.02) idx=i; else break; }
    return setHighlightIndex(idx);
  }
  // 文本连读（支持多段映射；未合成段按比例预估高亮以便拖动进度条实时预览）
  const { ci, localT } = findChunkAtTime(globalCt);
  const c = flowChunks[ci];
  if(!c) return -1;
  const count = c.spanEnd - c.spanStart;
  if(count<=0) return -1;
  let localIdx = 0;
  if(c.localTimes && c.localTimes.length){
    localIdx = -1;
    for(let i=0;i<c.localTimes.length;i++){ if(c.localTimes[i]<=localT+0.02) localIdx=i; else break; }
    if(localIdx<0 && ci>0) localIdx=0;
  } else {
    const d=chunkDur(c)||1;
    localIdx = Math.min(count-1, Math.max(0, Math.floor((localT/d)*count)));
  }
  return setHighlightIndex(localIdx>=0 ? c.spanStart + localIdx : -1);
}

function startTick(){
  const tick=()=>{
    if(!flowSeeking && state.mode==='flow' && player._scope==='flow'){
      const ct = getFlowCurrentTime();
      applyHighlightAt(ct);
      syncFlowBar(ct);
    } else if(!flowSeeking && hlTimes.length){
      applyHighlightAt(player.currentTime);
    }
    rafId = (player.paused || player.ended) ? null : requestAnimationFrame(tick);
  };
  if(rafId) cancelAnimationFrame(rafId);
  rafId=requestAnimationFrame(tick);
}

player.addEventListener('ended',()=>{
  if(rafId){ cancelAnimationFrame(rafId); rafId=null; }
  if(state.mode==='flow' && player._scope==='flow'){
    // 文本多段连读：当前段结束自动无缝切入下一段
    if(state.source!=='video' && flowChunkIdx + 1 < flowChunks.length){
      playTextFlowChunk(flowChunkIdx + 1, 0);
      return;
    }
    state.flowTime=null;
    clearFlowManualScroll();
    clearCurHighlight();
    updateFlowSentenceCounter(-1);
    syncFlowBar(getFlowDuration());
    setPlayBtn(false);
    scheduleLoop();
    return;
  }
  stopHighlight();
  setPlayBtn(false);
  if(player._onSegDone){ const cb=player._onSegDone; player._onSegDone=null; cb(); return; }
  scheduleLoop();
});

player.addEventListener('timeupdate',()=>{
  if(player._stopAt!=null && player.currentTime>=player._stopAt){
    player.pause(); player._stopAt=null; player._atEnd=true;
    if(player._onSegDone){ const cb=player._onSegDone; player._onSegDone=null; cb(); return; }
    scheduleLoop();
  }
  if(state.mode==='flow' && player._scope==='flow' && !flowSeeking){
    if(!player.paused && !player.ended) state.flowTime=getFlowCurrentTime();
    syncFlowBar();
  }
});

function scheduleLoop(){
  if(!state.loop || loopBlocked) return;
  if(loopTimer) clearTimeout(loopTimer);
  loopTimer=setTimeout(()=>{
    loopTimer=null;
    if(!state.loop) return;
    state.mode==='flow' ? playFlowAny() : playSentence(state.idx);
  }, 1300);
}

// ===== 单句播放（视频原声片段 / Edge TTS） =====
function stopWordAudio(){
  ++wordGen;
  wordPlayer.pause();
  hideWordPopup();
}

function playVideoSeg(idx){
  const seg=state.timing&&state.timing[idx]; if(!seg) return;
  stopWordAudio();
  stopHighlight(); player.pause(); if(typeof speechSynthesis!=='undefined') speechSynthesis.cancel();
  pendingSeek=null; player._scope='seg';
  if(player._kind!=='video'){ player.src=state.audioUrl; player._kind='video'; }
  player.playbackRate=state.rate;
  const nx=state.timing[idx+1];
  player._stopAt = nx ? Math.min(seg.end+0.6, nx.start+0.3) : seg.end+0.6;
  player._atEnd=false;
  setPlayerTime(seg.start);
  player.play().catch(()=>{});
}

function playSentence(idx){
  loopBlocked=false;
  if(loopTimer){ clearTimeout(loopTimer); loopTimer=null; }
  return state.source==='video' ? playVideoSeg(idx) : speak(state.sentences[idx]);
}

async function speak(text,opts={}){
  const myGen=++playGen;
  const rate=opts.rate!=null?opts.rate:state.rate, voice=state.voice;
  if(loopTimer){ clearTimeout(loopTimer); loopTimer=null; }
  stopWordAudio();
  pendingSeek=null;
  stopHighlight();
  player.pause();
  if(typeof speechSynthesis!=='undefined') speechSynthesis.cancel();
  try{
    const {url,marks}=await ttsFetch(text,rate,voice);
    if(myGen!==playGen) return false;
    player.src=url; player._kind='tts'; player._stopAt=null; player._atEnd=false;
    player._scope = opts.flow ? 'flow' : 'seg';
    player._synthVoice=voice; player._synthRate=rate;
    player.playbackRate = Math.max(0.25, Math.min(4, state.rate/rate));
    if(opts.onmarks) opts.onmarks(marks);
    await player.play(); return true;
  }catch(e){
    if(myGen===playGen) browserSpeak(text,rate);
    return false;
  }
}

// 独立查词发音：走 wordPlayer，绝不污染主播放器 player 的 src 和连读进度！
async function speakWord(word){
  if(!word) return;
  const myW = ++wordGen;
  if(!player.paused){
    if(state.mode==='flow' && player._scope==='flow' && !player.ended) state.flowTime=getFlowCurrentTime();
    player.pause();
  }
  if(loopTimer){ clearTimeout(loopTimer); loopTimer=null; }
  wordPlayer.pause();
  if(typeof speechSynthesis!=='undefined') speechSynthesis.cancel();
  try{
    const {url}=await ttsFetch(word,0.9,state.voice);
    if(myW!==wordGen) return;
    wordPlayer.src=url; wordPlayer.playbackRate=1;
    await wordPlayer.play();
  }catch(e){
    if(myW===wordGen) browserSpeak(word,0.9);
  }
}

// ===== 顶部进度与句号跳转 =====
function updateProgress(){
  const n=state.sentences.length, el=document.getElementById('progress');
  if(state.mode==='flow'){ el.innerHTML=`全文 · ${n} 句`; return; }
  el.innerHTML=`<input id="jumpIdx" class="jumpin" value="${state.idx+1}" inputmode="numeric"> / ${n}`
    + (state.mode==='blind'?` <span class="chip">已隐藏</span>`:'');
  const ji=document.getElementById('jumpIdx');
  ji.onkeydown=e=>{ if(e.key==='Enter'){ e.preventDefault(); jumpTo(+ji.value); ji.blur(); } };
  ji.onchange=()=>jumpTo(+ji.value);
}

function jumpTo(num){
  const n=state.sentences.length; let i=Math.round(num)-1;
  if(isNaN(i)){ updateProgress(); return; }
  i=Math.max(0,Math.min(n-1,i));
  if(i===state.idx){ updateProgress(); return; }
  clearLastRec();
  state.idx=i; if(state.idxBy[state.mode]!=null) state.idxBy[state.mode]=i;
  blindChecked=false; if(loopTimer){ clearTimeout(loopTimer); loopTimer=null; }
  ['shadowResult','blindResult'].forEach(id=>document.getElementById(id).innerHTML='');
  document.getElementById('blindInput').value=''; render();
  playSentence(state.idx); saveProgress();
}

// ===== 单句渲染（盲听 / 听力 / 跟读） =====
function renderSentence(){
  const el=document.getElementById('sentence');
  const text=state.sentences[state.idx]||'';
  if(state.mode==='blind'){ el.style.display='none'; el.innerHTML=''; return; }
  el.style.display='flex';
  el.innerHTML=text.replace(/([A-Za-z']+)/g,'<span class="w">$1</span>');
  el.querySelectorAll('.w').forEach(s=>s.addEventListener('click',e=>showWordPopup(s.textContent,e)));
}

// ===== 连读通读渲染 + 长文本分段流式合成 + 单击跳播 / 双击查词 =====
const normW=s=>s.toLowerCase().replace(/[^a-z']/g,'');
function alignTimes(words,marks){
  const times=new Array(words.length).fill(null); let mi=0;
  for(let i=0;i<words.length && mi<marks.length;i++){ times[i]=marks[mi].t; mi++; }
  let last=0;
  for(let i=0;i<times.length;i++){ if(times[i]==null) times[i]=last; else last=times[i]; }
  return times;
}

function buildTextFlowChunks(spans){
  // 每段最多 8 句或约 750 字符：短篇自动合为 1 段，长篇 PDF 自动切分为多段秒开接力
  const MAX_SENTS=8, MAX_CHARS=750;
  const chunks=[];
  let curSents=[], curStart=0, wordCursor=0;
  state.sentences.forEach((s,si)=>{
    const wCount = s.split(/\s+/).filter(Boolean).length;
    const nextText = curSents.length ? (curSents.join(' ') + ' ' + s) : s;
    if(curSents.length && (curSents.length>=MAX_SENTS || nextText.length>MAX_CHARS)){
      const txt=curSents.join(' ');
      chunks.push({
        idx:chunks.length, text:txt, spanStart:curStart, spanEnd:wordCursor,
        estDur:Math.max(1.2, txt.length/14.5), realDur:null, url:null, localTimes:null, voice:null
      });
      curSents=[]; curStart=wordCursor;
    }
    curSents.push(s);
    wordCursor+=wCount;
  });
  if(curSents.length){
    const txt=curSents.join(' ');
    chunks.push({
      idx:chunks.length, text:txt, spanStart:curStart, spanEnd:Math.min(spans.length, wordCursor),
      estDur:Math.max(1.2, txt.length/14.5), realDur:null, url:null, localTimes:null, voice:null
    });
  }
  return chunks;
}

async function ensureChunkFetched(ci, voice=state.voice){
  const c=flowChunks[ci];
  if(!c) return null;
  if(c.url && c.voice===voice && c.localTimes) return c;
  // 统一以 1.0x 基准合成，变速交给 player.playbackRate，保证变速不丢进度、时间轴恒定
  const {url,marks,approxDur}=await ttsFetch(c.text, 1.0, voice);
  const slice=hlSpans.slice(c.spanStart, c.spanEnd);
  c.url=url; c.voice=voice;
  c.localTimes=alignTimes(slice.map(s=>normW(s.textContent)), marks);
  if(!c.realDur && approxDur>0) c.realDur=approxDur;
  return c;
}

function prefetchNextChunk(ci, voice=state.voice){
  if(ci>=0 && ci<flowChunks.length) ensureChunkFetched(ci, voice).then(()=>{ if(state.mode==='flow') syncFlowBar(); }).catch(()=>{});
}

function bindFlowSpans(){
  hlSpans=[...document.querySelectorAll('#sentence .fw')];
  hlPrev=-1;
  if(state.source==='video'){
    flowChunks=[]; flowChunkIdx=0;
    hlTimes=(state.timing||[]).map(s=>s.start);
  } else {
    hlTimes=[];
    flowChunks=buildTextFlowChunks(hlSpans);
    flowChunkIdx=0;
  }
}

async function jumpToFlowSpan(i){
  if(state.mode!=='flow') return;
  if(state.source==='video'){
    if(player._scope!=='flow' || !hlTimes.length){
      const ok=await prepareFlowAudio();
      if(!ok) return;
    }
    if(i>=0 && i<hlTimes.length){ clearFlowManualScroll(); seekFlowTo(hlTimes[i]||0, true); }
    return;
  }
  if(!flowChunks.length) bindFlowSpans();
  const ci=flowChunks.findIndex(c=>i>=c.spanStart && i<c.spanEnd);
  if(ci<0) return;
  try{
    const c=await ensureChunkFetched(ci, state.voice);
    if(!c || state.mode!=='flow') return;
    const localT = c.localTimes[i - c.spanStart] || 0;
    clearFlowManualScroll();
    await seekFlowTo(chunkOffset(ci) + localT, true);
  }catch(e){}
}

function bindFlowClicks(root){
  root.querySelectorAll('.fw').forEach(sp=>sp.addEventListener('click',()=>{
    if(window.getSelection && window.getSelection().toString().trim()) return;
    const i=+sp.dataset.i;
    if(flowClickTimer) clearTimeout(flowClickTimer);
    // 180ms 轻量防抖：单击跳播，双击查词互不干扰且不会闪播一下再暂停
    flowClickTimer=setTimeout(()=>{ flowClickTimer=null; jumpToFlowSpan(i); }, 180);
  }));
}

function renderFlow(){
  const el=document.getElementById('sentence');
  if(state.source==='video'){
    el.style.display='block';
    el.innerHTML=`<div class="passage">${state.sentences.map((s,i)=>`<span class="fw" data-i="${i}" data-si="${i}">${escapeHtml(s)}</span>`).join(' ')}</div>`;
    bindFlowClicks(el);
    return;
  }
  let wordIdx=0, html='';
  state.sentences.forEach((s,si)=>{
    if(si>0) html+=' ';
    s.split(/(\s+)/).forEach(tok=>{
      if(/\S/.test(tok)){ html+=`<span class="fw" data-i="${wordIdx++}" data-si="${si}">${escapeHtml(tok)}</span>`; }
      else html+=tok;
    });
  });
  el.style.display='block';
  el.innerHTML=`<div class="passage">${html}</div>`;
  bindFlowClicks(el);
}

async function loadTextFlowChunk(ci, localT=0, autoPlay=false){
  const myPrep=++flowPrepGen;
  const voice=state.voice;
  const c=await ensureChunkFetched(ci, voice);
  if(!c || myPrep!==flowPrepGen || state.mode!=='flow' || state.source==='video' || voice!==state.voice) return false;
  flowChunkIdx=ci;
  pendingSeek=null; player._stopAt=null; player._atEnd=false;
  if(player.src!==c.url){ player.src=c.url; }
  player._kind='tts'; player._scope='flow';
  player._synthVoice=voice; player._synthRate=1.0;
  player.playbackRate=Math.max(0.25, Math.min(4, state.rate));
  setPlayerTime(localT);
  prefetchNextChunk(ci+1, voice);
  if(autoPlay){
    stopWordAudio();
    await player.play().catch(()=>{});
    startTick();
  }
  return true;
}

async function playTextFlowChunk(ci, localT=0){
  const ok=await loadTextFlowChunk(ci, localT, true);
  if(ok) syncFlowBar(chunkOffset(ci)+localT);
  return ok;
}

async function prepareFlowAudio(){
  const myPrep=++flowPrepGen;
  if(state.mode!=='flow' || !state.sentences.length) return false;
  bindFlowSpans();
  if(state.source==='video'){
    flowLoading=false;
    pendingSeek=null; player._stopAt=null; player._atEnd=false;
    if(player._kind!=='video'){ player.preload='metadata'; player.src=state.audioUrl; player._kind='video'; }
    player._scope='flow';
    player.playbackRate=state.rate;
    const initT = state.flowTime!=null ? state.flowTime : ((state.timing&&state.timing[0])?state.timing[0].start:0);
    setPlayerTime(initT);
    if(state.flowTime!=null){ applyHighlightAt(initT); requestAnimationFrame(()=>scrollFlowToActive('auto', true)); }
    syncFlowBar(initT);
    return true;
  }
  if(!flowChunks.length){ syncFlowBar(0); return false; }
  const voice=state.voice;
  flowLoading=true; syncFlowBar(state.flowTime||0);
  try{
    await ensureChunkFetched(0, voice);
    if(myPrep!==flowPrepGen || state.mode!=='flow' || state.source==='video' || voice!==state.voice) return false;
    const initGlobal = state.flowTime!=null ? state.flowTime : 0;
    const { ci, localT } = findChunkAtTime(initGlobal);
    const c = ci===0 ? flowChunks[0] : await ensureChunkFetched(ci, voice);
    if(!c || myPrep!==flowPrepGen || state.mode!=='flow' || voice!==state.voice) return false;
    flowLoading=false;
    flowChunkIdx=ci;
    pendingSeek=null; player._stopAt=null; player._atEnd=false;
    player.src=c.url; player._kind='tts'; player._scope='flow';
    player._synthVoice=voice; player._synthRate=1.0;
    player.playbackRate=Math.max(0.25, Math.min(4, state.rate));
    setPlayerTime(localT);
    prefetchNextChunk(ci+1, voice);
    if(state.flowTime!=null){ applyHighlightAt(initGlobal); requestAnimationFrame(()=>scrollFlowToActive('auto', true)); }
    syncFlowBar(initGlobal);
    return true;
  }catch(e){
    if(myPrep===flowPrepGen){ flowLoading=false; syncFlowBar(0); }
    return false;
  }
}

async function seekFlowTo(t, autoPlay=false){
  if(state.mode!=='flow') return;
  if(loopTimer){ clearTimeout(loopTimer); loopTimer=null; }
  if(state.source==='video'){
    if(player._scope!=='flow' || !player.src){
      const ok=await prepareFlowAudio();
      if(!ok) return;
    }
    const dur=getFlowDuration();
    const clamped = dur>0 ? Math.max(0, Math.min(dur, t)) : Math.max(0, t);
    player._atEnd=false;
    state.flowTime=clamped;
    clearFlowManualScroll();
    setPlayerTime(clamped);
    applyHighlightAt(clamped);
    scrollFlowToActive(flowSeeking ? 'auto' : 'smooth', true);
    syncFlowBar(clamped);
    if(autoPlay && player.paused){
      stopWordAudio();
      player.playbackRate=state.rate;
      player.play().catch(()=>{});
    }
    return;
  }
  // 文本分段连读跳转
  if(!flowChunks.length) bindFlowSpans();
  const wasPlaying = !player.paused || autoPlay;
  const durBefore = getFlowDuration();
  const clamped = durBefore>0 ? Math.max(0, Math.min(durBefore, t)) : Math.max(0, t);
  const { ci, localT } = findChunkAtTime(clamped);
  clearFlowManualScroll();
  if(player._scope==='flow' && player._synthVoice===state.voice && flowChunkIdx===ci && flowChunks[ci] && player.src===flowChunks[ci].url){
    player._atEnd=false;
    state.flowTime=clamped;
    setPlayerTime(localT);
    applyHighlightAt(clamped);
    scrollFlowToActive(flowSeeking ? 'auto' : 'smooth', true);
    syncFlowBar(clamped);
    if(autoPlay && player.paused){
      stopWordAudio();
      player.playbackRate=Math.max(0.25, Math.min(4, state.rate));
      player.play().catch(()=>{});
    }
    return;
  }
  player.pause();
  flowLoading=true; syncFlowBar(clamped);
  try{
    const ok=await loadTextFlowChunk(ci, localT, wasPlaying);
    flowLoading=false;
    if(!ok) return;
    const actualGlobal = chunkOffset(ci) + localT;
    state.flowTime=actualGlobal;
    applyHighlightAt(actualGlobal);
    scrollFlowToActive(flowSeeking ? 'auto' : 'smooth', true);
    syncFlowBar(actualGlobal);
  }catch(e){ flowLoading=false; syncFlowBar(); }
}

async function playFlow(){
  ++playGen; flowLoading=false; state.flowTime=null;
  stopWordAudio();
  if(!flowChunks.length) bindFlowSpans();
  if(!flowChunks.length) return;
  flowLoading=true; syncFlowBar(0);
  try{
    const ok=await playTextFlowChunk(0, 0);
    flowLoading=false;
    if(!ok){
      // 后端 TTS 不可用时退回浏览器嗓音朗读全文
      browserSpeak(state.sentences.join(' '), state.rate);
    }
  }catch(e){
    flowLoading=false; syncFlowBar(0);
    browserSpeak(state.sentences.join(' '), state.rate);
  }
}

function playFlowVideo(){
  ++flowPrepGen; flowLoading=false; state.flowTime=null;
  stopWordAudio();
  stopHighlight(); player.pause(); if(typeof speechSynthesis!=='undefined') speechSynthesis.cancel();
  bindFlowSpans();
  pendingSeek=null;
  if(player._kind!=='video'){ player.src=state.audioUrl; player._kind='video'; }
  player._scope='flow';
  player.playbackRate=state.rate; player._stopAt=null; player._atEnd=false;
  const t0=(state.timing&&state.timing[0]) ? state.timing[0].start : 0;
  setPlayerTime(t0);
  syncFlowBar(t0);
  player.play().catch(()=>{});
  startTick();
}

function playFlowAny(){
  loopBlocked=false;
  clearFlowManualScroll();
  const box=document.getElementById('sentence');
  if(box) box.scrollTop=0;
  if(loopTimer){ clearTimeout(loopTimer); loopTimer=null; }
  return state.source==='video' ? playFlowVideo() : playFlow();
}

function stepFlowBy(deltaSec){
  const dur=getFlowDuration();
  if(!(dur>0)) return;
  const next=Math.max(0, Math.min(dur, getFlowCurrentTime() + deltaSec));
  seekFlowTo(next, false);
}

// ===== 点词 / 连读双击查音标 =====
let popWordText='';
function ipaCandidates(w){
  const c=[w];
  if(w.length>3 && w.endsWith('s'))   c.push(w.slice(0,-1));
  if(w.length>4 && w.endsWith('es'))  c.push(w.slice(0,-2));
  if(w.length>4 && w.endsWith('ies')) c.push(w.slice(0,-3)+'y');
  if(w.length>4 && w.endsWith('ed')){ c.push(w.slice(0,-2)); c.push(w.slice(0,-1)); }
  if(w.length>5 && w.endsWith('ing')){ c.push(w.slice(0,-3)); c.push(w.slice(0,-3)+'e'); }
  return [...new Set(c)];
}
async function lookupIpa(word){
  try{
    const r=await fetch('/api/ipa?word='+encodeURIComponent(word));
    if(r.ok){ const d=await r.json(); if(d.ipa) return '/'+d.ipa.replace(/^\/+|\/+$/g,'')+'/'; }
  }catch{}
  for(const cand of ipaCandidates(word)){
    try{
      const r=await fetch('https://api.dictionaryapi.dev/api/v2/entries/en/'+encodeURIComponent(cand));
      if(!r.ok) continue;
      const data=await r.json();
      for(const e of data){
        if(e.phonetic) return e.phonetic;
        if(e.phonetics){ const p=e.phonetics.find(p=>p.text); if(p) return p.text; }
      }
    }catch{}
  }
  return '';
}

function hideWordPopup(){
  const pop=document.getElementById('pop');
  if(pop) pop.style.display='none';
}

async function showWordPopup(word,evt){
  const clean=(word||'').toLowerCase().replace(/^[^a-z']+|[^a-z']+$/g,'').replace(/[^a-z']/g,'');
  if(!clean) return;
  popWordText=clean;
  speakWord(clean);
  const pop=document.getElementById('pop');
  const pw=document.getElementById('popWord');
  if(pw) pw.textContent=clean;
  document.getElementById('popIpa').textContent='…';
  pop.style.display='inline-flex';
  const cx = (evt && evt.clientX!=null) ? evt.clientX : 120;
  const cy = (evt && evt.clientY!=null) ? evt.clientY : 120;
  const x=Math.min(cx, (window.innerWidth||800)-(pop.offsetWidth||140)-16);
  pop.style.left=Math.max(12,x)+'px';
  pop.style.top=(cy+16)+'px';
  const ipa=await lookupIpa(clean);
  if(popWordText===clean) document.getElementById('popIpa').textContent=ipa||'/—/';
}

document.getElementById('pop').onclick=()=>speakWord(popWordText);
document.addEventListener('click',e=>{
  const pop=document.getElementById('pop');
  if(pop && pop.style.display==='inline-flex' && !pop.contains(e.target) && !(e.target.classList && e.target.classList.contains('w'))){
    pop.style.display='none';
  }
});

// 连读模式双击正文任意单词 → 取消单击跳播，暂停连读并弹出音标+标准音
document.getElementById('sentence').addEventListener('dblclick',e=>{
  if(state.mode!=='flow') return;
  if(flowClickTimer){ clearTimeout(flowClickTimer); flowClickTimer=null; }
  let picked = (window.getSelection && window.getSelection().toString().trim()) || '';
  if(!picked && e.target && e.target.classList && e.target.classList.contains('fw')){
    // 文本模式下每个 .fw 即单字，兜底直接取其文本
    const t=(e.target.textContent||'').trim();
    if(t.split(/\s+/).length===1) picked=t;
  }
  const m=picked.match(/[A-Za-z'][A-Za-z']*/);
  if(m && m[0]) showWordPopup(m[0], e);
});

// ===== 跟读：录音 → Azure 精准 / AI 教练(多模态双音轨) / 本地 Whisper 基础识别 =====
const normWords=s=>s.toLowerCase().replace(/[^a-z'\s]/g,' ').split(/\s+/).filter(Boolean);
const scoreCls=v=>v==null?'mid':(v>=80?'good':v>=60?'mid':'low');
const ENG_KEY='et_assess_engine';
let mediaRec=null, recChunks=[], recording=false;
let lastRecUrl=null, abTimer=null, abActive=false;
const shadowAttempts=new Map();   // `${histId}:${idx}` -> { count, lastScore }
const recBtn=document.getElementById('rec');
const REC_IDLE='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v4"/></svg>开始录音跟读';
const REC_STOP='<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>停止并评分';
function setRecBtn(rec){ recBtn.innerHTML=rec?REC_STOP:REC_IDLE; recBtn.classList.toggle('recording',rec); }

function syncReplayButtons(){
  const myBtn=document.getElementById('playMyRecBtn');
  const abBtn=document.getElementById('playABBtn');
  if(myBtn){
    const playingMine = !abActive && !recPlayer.paused && !recPlayer.ended && !!recPlayer.src;
    myBtn.classList.toggle('on', playingMine);
    myBtn.textContent = playingMine ? '■ 停止我的录音' : '▶ 听我的录音';
  }
  if(abBtn){
    abBtn.classList.toggle('on', abActive);
    abBtn.textContent = abActive ? '■ 停止对比' : '⇄ 原声/我 对比听';
  }
}

function stopRecReplay(){
  abActive=false;
  player._onSegDone=null;
  if(abTimer){ clearTimeout(abTimer); abTimer=null; }
  recPlayer.pause();
  syncReplayButtons();
}

function clearLastRec(){
  stopRecReplay();
  if(lastRecUrl){
    if(typeof URL!=='undefined' && typeof URL.revokeObjectURL==='function'){
      try{ URL.revokeObjectURL(lastRecUrl); }catch(e){}
    }
    lastRecUrl=null;
  }
  recPlayer.src='';
}

recPlayer.addEventListener('play', syncReplayButtons);
recPlayer.addEventListener('pause', syncReplayButtons);
recPlayer.addEventListener('ended',()=>{ abActive=false; syncReplayButtons(); });

function playMyRec(){
  if(!lastRecUrl) return;
  const wasPlayingMine = !abActive && !recPlayer.paused && !recPlayer.ended;
  stopRecReplay();
  if(wasPlayingMine) return;
  player.pause(); stopWordAudio();
  if(loopTimer){ clearTimeout(loopTimer); loopTimer=null; }
  recPlayer.src=lastRecUrl;
  recPlayer.currentTime=0;
  recPlayer.play().catch(()=>{});
}

function playABCompare(){
  if(!lastRecUrl) return;
  if(abActive){
    stopRecReplay();
    player.pause();
    return;
  }
  stopRecReplay();
  stopWordAudio();
  if(loopTimer){ clearTimeout(loopTimer); loopTimer=null; }
  abActive=true;
  loopBlocked=true;
  syncReplayButtons();
  const afterRef=()=>{
    if(!abActive) return;
    abTimer=setTimeout(()=>{
      abTimer=null;
      if(!abActive || !lastRecUrl) return;
      recPlayer.src=lastRecUrl;
      recPlayer.currentTime=0;
      recPlayer.play().catch(()=>{ abActive=false; syncReplayButtons(); });
    }, 400);
  };
  player._onSegDone=afterRef;
  if(state.source==='video') playVideoSeg(state.idx);
  else speak(state.sentences[state.idx]).then(ok=>{
    if(!ok && abActive){ player._onSegDone=null; afterRef(); }
  });
}

function recordShadowAttempt(score){
  if(score==null || !Number.isFinite(+score)) return '';
  const key=(state.histId||'tmp')+':'+state.idx;
  const prev=shadowAttempts.get(key);
  const count=(prev?prev.count:0)+1;
  const delta=prev!=null ? Math.round((+score - prev.lastScore)*10)/10 : null;
  shadowAttempts.set(key, { count, lastScore:+score });
  if(count<2 || delta==null) return '';
  if(delta>0) return `<span class="attempt-chip up">第 ${count} 遍 · 较上次 +${delta} 分</span>`;
  if(delta<0) return `<span class="attempt-chip down">第 ${count} 遍 · 较上次 ${delta} 分</span>`;
  return `<span class="attempt-chip flat">第 ${count} 遍 · 持平</span>`;
}

function renderReplayBarHtml(){
  if(!lastRecUrl) return '';
  return `<div class="replay-bar">
    <button class="replay-btn" id="playMyRecBtn" type="button">▶ 听我的录音</button>
    <button class="replay-btn" id="playABBtn" type="button">⇄ 原声/我 对比听</button>
  </div>`;
}
function bindReplayBar(){
  const myBtn=document.getElementById('playMyRecBtn');
  const abBtn=document.getElementById('playABBtn');
  if(myBtn) myBtn.onclick=()=>playMyRec();
  if(abBtn) abBtn.onclick=()=>playABCompare();
  syncReplayButtons();
}

function loadSavedEngine(){
  try{
    const v=localStorage.getItem(ENG_KEY);
    if(v==='azure'||v==='llm'||v==='browser') return v;
  }catch(e){}
  return 'azure';
}
let assessEngine=loadSavedEngine();
function setEngine(eng, save=true){
  if(eng!=='azure' && eng!=='llm' && eng!=='browser') eng='azure';
  assessEngine=eng;
  if(save){ try{ localStorage.setItem(ENG_KEY, eng); }catch(e){} }
  document.querySelectorAll('#engSeg button').forEach(b=>b.classList.toggle('on',b.dataset.eng===eng));
  if(recording && mediaRec){ try{ mediaRec.stop(); }catch(e){} }
  stopRecReplay();
  setRecBtn(false); document.getElementById('shadowResult').innerHTML='';
}
setEngine(assessEngine, false);
document.querySelectorAll('#engSeg button').forEach(b=>b.onclick=()=>setEngine(b.dataset.eng));
recBtn.onclick=()=>recToggle();

function stopPlaybackForRec(){
  loopBlocked=true;
  if(loopTimer){ clearTimeout(loopTimer); loopTimer=null; }
  stopRecReplay();
  stopWordAudio();
  stopHighlight(); player.pause();
  if(typeof speechSynthesis!=='undefined') speechSynthesis.cancel();
}

async function recToggle(){
  const box=document.getElementById('shadowResult');
  if(recording){ mediaRec.stop(); return; }
  stopPlaybackForRec();
  let stream;
  try{ stream=await navigator.mediaDevices.getUserMedia({audio:true}); }
  catch(e){ loopBlocked=false; box.innerHTML='<div class="hint">麦克风打不开：'+e.message+'。请用 http://localhost:8000 访问并允许麦克风。</div>'; return; }
  recChunks=[]; mediaRec=new MediaRecorder(stream);
  mediaRec.ondataavailable=e=>{ if(e.data.size) recChunks.push(e.data); };
  const eng=assessEngine;
  mediaRec.onstop=async()=>{
    recording=false; setRecBtn(false); stream.getTracks().forEach(t=>t.stop());
    const blob=new Blob(recChunks,{type:mediaRec.mimeType||'audio/webm'});
    clearLastRec();
    if(typeof URL!=='undefined' && typeof URL.createObjectURL==='function'){
      lastRecUrl=URL.createObjectURL(blob);
    }
    if(eng==='azure') await sendAssess(blob);
    else if(eng==='llm') await sendAssessLLM(blob);
    else await sendTranscribe(blob);
  };
  mediaRec.start(); recording=true; setRecBtn(true);
  const recHint = eng==='llm'
    ? (state.source==='video'
      ? '录音中……读完按空格停止，AI 教练将对比视频原声点评。'
      : '录音中……读完按空格停止，AI 教练将听音点评。')
    : (eng==='azure'
      ? '录音中……读出这句话，读完按一下空格（或点“停止并评分”）。'
      : '录音中……读出这句话，读完按一下空格结束（本地识别，离线免费）。');
  box.innerHTML='<div class="muted">'+recHint+'</div>';
}

async function sendAssess(blob){
  const box=document.getElementById('shadowResult');
  box.innerHTML='<div class="muted">评分中……（上传到 Azure 分析发音，约几秒）</div>';
  const fd=new FormData();
  fd.append('audio', blob, 'rec'+(blob.type.includes('ogg')?'.ogg':'.webm'));
  fd.append('reference_text', state.sentences[state.idx]);
  fd.append('accent', state.accent);
  let res, data;
  try{ res=await fetch('/api/assess',{method:'POST',body:fd}); data=await res.json(); }
  catch(e){ box.innerHTML='<div class="hint">请求失败：'+e.message+'</div>'; return; }
  if(res.status===503 && data.error==='not_configured'){
    switchToBrowser('未配置 Azure，已切到基础识别（免费无限）。点录音再说一遍。'); return;
  }
  if(!data.ok){
    const m=((data.message||'')+(data.error||'')).toLowerCase();
    if(/quota|forbidden|exceed|403|429|out of/.test(m)){
      switchToBrowser('Azure 免费额度用完了，已自动切到基础识别（免费无限），可继续练。下月额度重置后可切回 Azure 精准。'); return;
    }
    if(data.error==='canceled' || /connection|connect|timeout|remote host|ws_open|network|unreachable|underlying_io/.test(m)){
      box.innerHTML='<div class="hint">连不上 Azure 语音服务器，多半是网络波动（国内连 Azure 偶尔会这样）。<br>·&nbsp;稍等一下<b>再点录音重试一次</b>，通常就好了；<br>·&nbsp;老连不上，就点上方切到「<b>AI 教练</b>」或「<b>基础(免费无限)</b>」。</div>'; return;
    }
    box.innerHTML='<div class="hint">'+(data.message||'评分失败')+'</div>'; return;
  }
  renderAssess(data);
}

async function sendAssessLLM(blob){
  const box=document.getElementById('shadowResult');
  const seg = (state.source==='video' && state.timing) ? state.timing[state.idx] : null;
  box.innerHTML='<div class="muted">'+(seg
    ? 'AI 教练听音点评中……（对比视频原声分析发音与连读，约 5–20 秒）'
    : 'AI 教练听音点评中……（分析发音、重音与连读，约 5–20 秒）')+'</div>';
  const fd=new FormData();
  fd.append('audio', blob, 'rec'+(blob.type.includes('ogg')?'.ogg':'.webm'));
  fd.append('reference_text', state.sentences[state.idx]);
  fd.append('accent', state.accent);
  if(seg && state.audioUrl){
    fd.append('audio_url', state.audioUrl);
    fd.append('ref_start', String(seg.start));
    fd.append('ref_end', String(seg.end));
  }
  let res, data;
  try{ res=await fetch('/api/assess-llm',{method:'POST',body:fd}); data=await res.json(); }
  catch(e){ box.innerHTML='<div class="hint">请求失败：'+escapeHtml(e.message)+'</div>'+renderReplayBarHtml(); bindReplayBar(); return; }
  if(res.status===503 && data.error==='not_configured'){
    box.innerHTML='<div class="warnbox">'+escapeHtml(data.message||'未配置 AI 教练（.env/llm_config.json）。')+' 可切到「Azure 精准」或「基础(免费无限)」继续练。</div>'+renderReplayBarHtml();
    bindReplayBar(); return;
  }
  if(!data.ok){
    box.innerHTML='<div class="hint">'+escapeHtml(data.message||'AI 教练评分失败')+'</div>'+renderReplayBarHtml();
    bindReplayBar(); return;
  }
  renderAssess(data);
}

async function sendTranscribe(blob){
  const box=document.getElementById('shadowResult');
  box.innerHTML='<div class="muted">本地识别中……（首次会加载模型、稍慢，之后很快）</div>';
  const fd=new FormData();
  fd.append('audio', blob, 'rec'+(blob.type.includes('ogg')?'.ogg':'.webm'));
  let res,data;
  try{ res=await fetch('/api/transcribe',{method:'POST',body:fd}); data=await res.json(); }
  catch(e){ box.innerHTML='<div class="hint">请求失败：'+e.message+'</div>'; return; }
  if(!data.ok){ box.innerHTML='<div class="hint">'+(data.message||'识别失败')+'</div>'; return; }
  scoreShadowText(data.text||'', data.durations||null);
}

function formatDurationBadge(durations){
  const seg = (state.source==='video' && state.timing) ? state.timing[state.idx] : null;
  const refSec = (durations && durations.ref_sec!=null) ? durations.ref_sec
    : (seg ? Math.round(Math.max(0, seg.end - seg.start)*10)/10 : null);
  const userSec = (durations && durations.user_sec!=null) ? durations.user_sec : null;
  if(refSec!=null && userSec!=null) return `<span class="mbadge dur">原声 ${refSec}s · 你 ${userSec}s</span>`;
  if(userSec!=null) return `<span class="mbadge dur">你的录音 ${userSec}s</span>`;
  return '';
}

function renderAssess(data){
  const s=data.scores||{};
  const isLLM = data.engine==='llm';
  const refWords=(data.words||[]).filter(w=>w.error!=='Insertion');
  // 顺序归一化匹配，避免句中数字（如 "Almost 4 years"）导致逐词上色偏移
  const spans=[...document.getElementById('sentence').querySelectorAll('.w')];
  let rCursor=0;
  spans.forEach(sp=>{
    sp.classList.remove('ok','bad');
    const sn=normW(sp.textContent);
    let hit=null;
    for(let k=rCursor; k<Math.min(refWords.length, rCursor+4); k++){
      if(normW(refWords[k].word)===sn){ hit=refWords[k]; rCursor=k+1; break; }
    }
    if(!hit && rCursor<refWords.length){ hit=refWords[rCursor++]; }
    if(!hit) return;
    if(hit.error==='Omission'||hit.error==='Mispronunciation'||(hit.accuracy!=null&&hit.accuracy<60)) sp.classList.add('bad');
    else if(hit.accuracy!=null&&hit.accuracy>=80) sp.classList.add('ok');
  });

  const cell=(lab,v)=>`<div class="scell"><div class="lab">${lab}</div><div class="num ${scoreCls(v)}">${v==null?'—':v}</div></div>`;
  const overall=s.pronunciation;
  const attemptHtml=recordShadowAttempt(overall);
  const refBadge=data.compared_with_ref?'<span class="mbadge">已对比视频原声</span>':'';
  const durBadge=formatDurationBadge(data.durations);

  const chips=(data.words||[]).map((w,i)=>{
    let cls,extra='';
    if(w.error==='Omission'){ cls='omit'; }
    else if(w.error==='Insertion'){ cls='ins'; extra='+'; }
    else cls=scoreCls(w.accuracy);
    const interactive = Boolean((w.phonemes&&w.phonemes.length) || w.tip || isLLM);
    return `<span class="wchip ${cls}" data-i="${i}"${interactive?'':' style="cursor:default"'}>${extra}${escapeHtml(w.word)}</span>`;
  }).join('');

  let coachHtml='';
  if(data.coach && (data.coach.summary || (data.coach.issues&&data.coach.issues.length) || data.coach.linking_guide)){
    const c=data.coach;
    const listHtml=(c.issues&&c.issues.length)
      ? `<ul class="coach-list">${c.issues.map(it=>`<li>${escapeHtml(it)}</li>`).join('')}</ul>` : '';
    const linkHtml=c.linking_guide
      ? `<div class="coach-link"><span class="clab">重音/连读</span>${escapeHtml(c.linking_guide)}</div>` : '';
    coachHtml=`<div class="coach-box">
      <div class="coach-head">AI 教练点评</div>
      ${c.summary?`<div class="coach-sum">${escapeHtml(c.summary)}</div>`:''}
      ${listHtml}${linkHtml}
    </div>`;
  }

  const chipHint = isLLM
    ? '逐词得分（绿好/黄中/红差，删除线=漏读，斜体+=多读）·点词听标准音并看纠音提示：'
    : '逐词得分（绿好/黄中/红差，删除线=漏读，斜体+=多读）·点词看音素：';

  document.getElementById('shadowResult').innerHTML=
    `${renderReplayBarHtml()}
     <div class="feedback score-head">
       <span class="score ${scoreCls(overall)}">${overall==null?'—':overall}分</span>
       <span class="muted">${isLLM?'AI 教练综合得分':'发音综合得分'}</span>
       ${attemptHtml}${refBadge}${durBadge}
     </div>
     <div class="scoregrid">
       ${cell('准确度',s.accuracy)}${cell('流利度',s.fluency)}${cell('完整度',s.completeness)}${cell('韵律',s.prosody)}
     </div>
     ${coachHtml}
     <div class="pill" style="margin-top:12px;">识别到：<strong>${escapeHtml(data.recognized||'（没听清）')}</strong></div>
     <div class="muted" style="margin-top:12px;">${chipHint}</div>
     <div class="words">${chips}</div>
     <div class="phbox" id="phbox"></div>`;

  bindReplayBar();

  const words=data.words||[];
  document.querySelectorAll('#shadowResult .wchip').forEach(c=>c.onclick=()=>{
    const w=words[+c.dataset.i]; const ph=document.getElementById('phbox');
    const hasPh=Boolean(w.phonemes&&w.phonemes.length);
    const hasTip=Boolean(w.tip);
    if(isLLM && w.word) speakWord(normW(w.word));
    if(!hasPh && !hasTip){ ph.style.display='none'; return; }
    document.querySelectorAll('#shadowResult .wchip').forEach(x=>x.classList.remove('sel'));
    c.classList.add('sel'); ph.style.display='block';
    if(hasPh){
      ph.innerHTML=`<div class="pht">“${escapeHtml(w.word)}” 音素得分${w.accuracy!=null?'（整词 '+w.accuracy+'）':''}：</div>`
        +`<div class="phs">${w.phonemes.map(p=>`<span class="ph ${scoreCls(p.score)}">${escapeHtml(p.p)} ${p.score}</span>`).join('')}</div>`;
    } else {
      ph.innerHTML=`<div class="pht">“${escapeHtml(w.word)}” 纠音建议${w.accuracy!=null?'（得分 '+w.accuracy+'）':''}：</div>`
        +`<div class="ph-tip">${escapeHtml(w.tip)}</div>`;
    }
  });
}

function switchToBrowser(msg){
  setEngine('browser');
  document.getElementById('shadowResult').innerHTML='<div class="warnbox">'+msg+'</div>';
}
function scoreShadowText(heard, durations=null){
  const target=normWords(state.sentences[state.idx]); const said=normWords(heard);
  let p=0,matched=0;
  const marks=target.map(w=>{
    let f=false;
    for(let i=p;i<said.length;i++){ if(said[i]===w){ f=true; p=i+1; break; } }
    if(f) matched++;
    return f;
  });
  const pct=Math.round(matched/Math.max(1,target.length)*100);
  const attemptHtml=recordShadowAttempt(pct);
  const durBadge=formatDurationBadge(durations);
  let wi=0;
  document.getElementById('sentence').querySelectorAll('.w').forEach(s=>{
    s.classList.remove('ok','bad'); s.classList.add(marks[wi++]?'ok':'bad');
  });
  const cls=pct>=80?'good':pct>=50?'mid':'low';
  document.getElementById('shadowResult').innerHTML=
    `${renderReplayBarHtml()}
     <div class="pill">识别到：<strong>${escapeHtml(heard||'（没听清）')}</strong></div>
     <div class="feedback score-head"><span class="score ${cls}">${pct}分</span>
     <span class="muted"> 读对 ${matched}/${target.length} 词</span>${attemptHtml}${durBadge}</div>
     <div class="warnbox">这是<strong>文字识别匹配</strong>非真实发音评测。切到「AI 教练」或配置 Azure 可获得真实发音评估。</div>`;
  bindReplayBar();
}

// ===== 盲听：编辑距离对齐，标注 对 / 听错 / 漏听 / 多写 =====
function wordDiff(t,u){
  const n=t.length,m=u.length;
  const dp=Array.from({length:n+1},()=>new Array(m+1).fill(0));
  for(let i=0;i<=n;i++) dp[i][0]=i;
  for(let j=0;j<=m;j++) dp[0][j]=j;
  for(let i=1;i<=n;i++) for(let j=1;j<=m;j++)
    dp[i][j]= t[i-1]===u[j-1] ? dp[i-1][j-1] : 1+Math.min(dp[i-1][j-1],dp[i-1][j],dp[i][j-1]);
  const ops=[]; let i=n,j=m;
  while(i>0||j>0){
    if(i>0&&j>0&&t[i-1]===u[j-1]){ ops.push({op:'eq',ti:i-1,uj:j-1}); i--; j--; }
    else if(i>0&&j>0&&dp[i][j]===dp[i-1][j-1]+1){ ops.push({op:'sub',ti:i-1,uj:j-1}); i--; j--; }
    else if(i>0&&dp[i][j]===dp[i-1][j]+1){ ops.push({op:'del',ti:i-1}); i--; }
    else { ops.push({op:'ins',uj:j-1}); j--; }
  }
  return ops.reverse();
}

document.getElementById('blindCheck').onclick=async ()=>{
  const target=state.sentences[state.idx];
  const inp=document.getElementById('blindInput');
  let typed=inp.value.trim();
  try{
    const r=await fetch('/api/segment',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({text:inp.value, answer:target})});
    if(r.ok){ const d=await r.json(); if(d.words&&d.words.length){ typed=d.words.join(' '); inp.value=typed; } }
  }catch(e){}
  const tTok=(target.match(/[A-Za-z']+/g)||[]), uTok=(typed.match(/[A-Za-z']+/g)||[]);
  const tN=tTok.map(w=>w.toLowerCase()), uN=uTok.map(w=>w.toLowerCase());
  const ops=wordDiff(tN,uN);
  let correct=0; const ansParts=[], youParts=[];
  ops.forEach(o=>{
    if(o.op==='eq'){
      correct++;
      ansParts.push(escapeHtml(tTok[o.ti]));
      youParts.push(`<span class="d-ok">${escapeHtml(uTok[o.uj])}</span>`);
    } else if(o.op==='sub'){
      ansParts.push(`<span class="a-err">${escapeHtml(tTok[o.ti])}</span>`);
      youParts.push(`<span class="d-wrong">${escapeHtml(uTok[o.uj])}</span>`);
    } else if(o.op==='del'){
      ansParts.push(`<span class="a-miss">${escapeHtml(tTok[o.ti])}</span>`);
    } else {
      youParts.push(`<span class="d-extra">${escapeHtml(uTok[o.uj])}</span>`);
    }
  });
  const total=tTok.length||1, pct=Math.round(correct/total*100);
  const cls=pct>=80?'good':pct>=50?'mid':'low';
  const box=document.getElementById('blindResult');
  box.innerHTML=
    `<div class="feedback"><span class="score ${cls}">${pct}分</span><span class="muted"> 听对 ${correct}/${tTok.length} 词</span></div>
     <div class="foldhead" id="ansFold">▾ 答案对照</div>
     <div id="ansBody">
       <div class="legend"><i>上行 正确答案（<span class="a-err">红</span>=你没答对，<span class="a-miss">虚线</span>=漏听）</i><i>下行 你打的（<span class="d-ok">绿对</span> <span class="d-wrong">红错</span> <span class="d-extra">删除线 多写</span>）</i></div>
       <div class="cmp">
         <div class="cmprow"><span class="cmplabel">正确</span><span class="cmptext">${ansParts.join(' ')}</span></div>
         <div class="cmprow"><span class="cmplabel">你的</span><span class="cmptext">${youParts.join(' ')||'<span class="muted">（没打）</span>'}</span></div>
       </div>
     </div>`;
  document.getElementById('ansFold').onclick=()=>{
    const b=document.getElementById('ansBody'), open=b.style.display!=='none';
    b.style.display=open?'none':'block';
    document.getElementById('ansFold').textContent=(open?'▸':'▾')+' 答案对照';
  };
  blindChecked=true;
};

document.getElementById('blindInput').addEventListener('keydown',e=>{
  if((e.code==='Space'||e.key===' ') && (e.ctrlKey||e.metaKey)){
    e.preventDefault(); playBtn.click(); return;
  }
  if(e.key==='Enter' && !e.shiftKey){
    e.preventDefault();
    if(blindChecked) go(1); else document.getElementById('blindCheck').click();
  }
});
document.getElementById('blindInput').addEventListener('input',()=>{
  if(blindChecked){ blindChecked=false; document.getElementById('blindResult').innerHTML=''; }
});
document.getElementById('blindNext').onclick=()=>go(1);
document.getElementById('blindPrev').onclick=()=>go(-1);

// ===== 四模式全局键盘快捷键 =====
document.addEventListener('keydown',e=>{
  const tv=document.getElementById('trainerView');
  if(!tv || tv.style.display==='none' || !tv.offsetParent) return;
  if(e.ctrlKey || e.metaKey || e.altKey) return;
  const tag=(e.target && e.target.tagName || '').toLowerCase();
  const isRange = tag==='input' && e.target.type==='range';
  if((tag==='input' && !isRange) || tag==='textarea' || tag==='select' || (e.target && e.target.isContentEditable)) return;

  const isSpace = e.code==='Space' || e.key===' ';
  if(isRange && !isSpace) return;   // 焦点在滑块上时保留方向键微调滑块，但空格依然能播/停

  if(state.mode==='shadow'){
    if(isSpace){ e.preventDefault(); recBtn.click(); }
    else if(e.key==='r'||e.key==='R'){ e.preventDefault(); playBtn.click(); }
    else if(e.key==='ArrowLeft'){ e.preventDefault(); go(-1); }
    else if(e.key==='ArrowRight'||e.key==='Enter'){ e.preventDefault(); go(1); }
    return;
  }
  if(state.mode==='listen'){
    if(isSpace){ e.preventDefault(); playBtn.click(); }
    else if(e.key==='ArrowLeft'){ e.preventDefault(); go(-1); }
    else if(e.key==='ArrowRight'||e.key==='Enter'){ e.preventDefault(); go(1); }
    return;
  }
  if(state.mode==='blind'){
    if(isSpace){ e.preventDefault(); playBtn.click(); }
    else if(e.key==='ArrowLeft'){ e.preventDefault(); go(-1); }
    else if(e.key==='ArrowRight'){ e.preventDefault(); go(1); }
    return;
  }
  if(state.mode==='flow'){
    if(isSpace){ e.preventDefault(); playBtn.click(); }
    else if(e.key==='ArrowLeft'){ e.preventDefault(); stepFlowBy(-5); }
    else if(e.key==='ArrowRight'){ e.preventDefault(); stepFlowBy(5); }
    else if(['ArrowUp','ArrowDown','PageUp','PageDown','Home','End'].includes(e.key)){
      enterFlowManualScroll(true);
    }
  }
});

// ===== 视图切换、按需控件显隐与模式切换 =====
function syncControlsVisibility(){
  const mode=state.mode, isVideo=state.source==='video';
  document.getElementById('loopBtn').style.display = mode==='flow' ? 'none' : 'inline-flex';
  const aw=document.getElementById('accentWrap'), ah=document.getElementById('accentHint');
  if(!isVideo){
    aw.style.display='inline-flex';
    ah.style.display='none';
  } else if(mode==='listen' || mode==='shadow'){
    aw.style.display='inline-flex';
    ah.style.display='inline';
  } else {
    aw.style.display='none';
    ah.style.display='none';
  }
  const foot=document.getElementById('footHint');
  if(mode==='blind'){
    foot.innerHTML='框内按 <kbd>Enter</kbd> 对比答案 / 下一句 · <kbd>Ctrl</kbd>+<kbd>Space</kbd> 重听或暂停';
  } else if(mode==='listen'){
    foot.innerHTML='点任意单词看音标并朗读 · <kbd>Space</kbd> 播放/暂停 · <kbd>←</kbd><kbd>→</kbd> 切换上下句';
  } else if(mode==='shadow'){
    foot.innerHTML='点任意单词看音标 · <kbd>Space</kbd> 开始/停止录音 · <kbd>R</kbd> 听示范 · <kbd>←</kbd><kbd>→</kbd> 切句';
  } else {
    foot.innerHTML='单击正文或拖进度条跳播 · 双击单词查音标 · <kbd>Space</kbd> 播放/暂停 · <kbd>←</kbd><kbd>→</kbd> 快退/快进 5 秒';
  }
}

function updateTrainerHeader(){
  document.getElementById('srcBadge').textContent = state.source==='video' ? '视频素材' : '文本素材';
  document.getElementById('srcName').textContent = deriveTitle();
  const rb=document.getElementById('resplitBtn');
  if(rb){
    rb.style.display = (state.source==='video' && state.histId!=null) ? 'inline-flex' : 'none';
    rb.textContent='重新断句'; rb.disabled=false;
  }
}

function showHomeView(){
  if(state.mode==='flow' && player._scope==='flow' && !player.paused && !player.ended){
    state.flowTime=getFlowCurrentTime();
  }
  ++playGen; ++flowPrepGen;
  player.pause(); stopWordAudio(); clearLastRec();
  if(typeof speechSynthesis!=='undefined') speechSynthesis.cancel();
  if(loopTimer){ clearTimeout(loopTimer); loopTimer=null; }
  if(recording && mediaRec){ try{ mediaRec.stop(); }catch(e){} }
  saveProgress();
  const tv=document.getElementById('trainerView');
  tv.style.display='none';
  tv.classList.remove('flow-mode');
  document.getElementById('homeView').style.display='flex';
  document.getElementById('resumeCurBtn').style.display = state.sentences.length ? 'inline-flex' : 'none';
  renderHist();
  if(typeof window.scrollTo==='function') window.scrollTo(0,0);
}

function showTrainerView(){
  document.getElementById('homeView').style.display='none';
  const tv=document.getElementById('trainerView');
  tv.style.display='flex';
  tv.classList.toggle('flow-mode', state.mode==='flow');
  updateTrainerHeader();
  if(typeof window.scrollTo==='function') window.scrollTo(0,0);
}

document.getElementById('backHomeBtn').onclick=()=>showHomeView();
const resplitBtnEl=document.getElementById('resplitBtn');
if(resplitBtnEl){
  resplitBtnEl.onclick=async()=>{
    if(state.source!=='video' || state.histId==null) return;
    resplitBtnEl.disabled=true;
    resplitBtnEl.textContent='重切中…';
    try{
      // 先把当前历史确保同步到后端，再触发本地 VTT 重新断句
      const keepFlowTime = (state.mode==='flow' && player._scope==='flow' && !player.paused && !player.ended)
        ? getFlowCurrentTime() : state.flowTime;
      state.flowTime=keepFlowTime;
      const curEntry=histCache.find(e=>String(e.id)===String(state.histId));
      if(curEntry){
        await fetch('/api/history',{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({entry:curEntry})}).catch(()=>{});
      }
      const res=await fetch('/api/history/'+encodeURIComponent(state.histId)+'/resplit',{method:'POST'});
      const data=await res.json();
      if(!res.ok || !data.ok){
        resplitBtnEl.textContent='不可重切';
        resplitBtnEl.title=data.message||'重新断句失败';
        setTimeout(()=>{ if(resplitBtnEl) resplitBtnEl.textContent='重新断句'; }, 2200);
        return;
      }
      const e=data.entry;
      player.pause(); stopWordAudio();
      state.sentences=e.sentences; state.timing=e.timing;
      state.idxBy={...e.idxBy};
      if(state.mode!=='flow') state.idx=state.idxBy[state.mode]||0;
      state.flowTime=keepFlowTime;
      const hi=histCache.findIndex(x=>String(x.id)===String(e.id));
      if(hi>=0) histCache[hi]=e; else histCache.unshift(e);
      saveLocalHist(histCache);
      renderHist();
      render();
      resplitBtnEl.textContent=`✓ 已重切 ${e.total} 句`;
      setTimeout(()=>{ if(resplitBtnEl && state.source==='video') resplitBtnEl.textContent='重新断句'; }, 2400);
    }catch(err){
      resplitBtnEl.textContent='重切失败';
      setTimeout(()=>{ if(resplitBtnEl) resplitBtnEl.textContent='重新断句'; }, 2000);
    }finally{
      resplitBtnEl.disabled=false;
    }
  };
}
document.getElementById('resumeCurBtn').onclick=()=>{
  if(!state.sentences.length) return;
  showTrainerView();
  if(state.mode==='flow' && player._scope!=='flow') prepareFlowAudio();
};

function render(){
  updateProgress();
  syncControlsVisibility();
  if(state.mode==='flow'){
    renderFlow();
    prepareFlowAudio();
  } else {
    renderSentence();
    if(state.source!=='video'){
      prefetch(state.sentences[state.idx]);
      prefetch(state.sentences[state.idx+1]);
    }
  }
}

function setMode(mode){
  if(state.mode==='flow' && player._scope==='flow' && !player.paused && !player.ended) state.flowTime=getFlowCurrentTime();
  ++playGen; ++flowPrepGen; flowLoading=false; flowSeeking=false; flowSeekDirty=false;
  if(flowClickTimer){ clearTimeout(flowClickTimer); flowClickTimer=null; }
  clearFlowManualScroll();
  player.pause(); stopWordAudio(); clearLastRec();
  if(typeof speechSynthesis!=='undefined') speechSynthesis.cancel();
  player._stopAt=null; player._scope=null; pendingSeek=null;
  stopHighlight();
  if(loopTimer){ clearTimeout(loopTimer); loopTimer=null; }
  if(recording && mediaRec){ try{ mediaRec.stop(); }catch(e){} }
  const old=state.mode;
  if(old && old!=='flow' && state.idxBy[old]!=null) state.idxBy[old]=state.idx;
  state.mode=mode;
  if(mode!=='flow') state.idx=state.idxBy[mode]||0;
  blindChecked=false; loopBlocked=false;
  const tv=document.getElementById('trainerView');
  tv.classList.toggle('flow-mode', mode==='flow');
  document.getElementById('sentence').scrollTop=0;
  document.querySelectorAll('.tab').forEach(t=>t.classList.toggle('active',t.dataset.mode===mode));
  document.getElementById('flowBar').style.display=mode==='flow'?'flex':'none';
  document.getElementById('blindBox').style.display=mode==='blind'?'block':'none';
  document.getElementById('shadowBox').style.display=mode==='shadow'?'block':'none';
  document.getElementById('navRow').style.display=(mode==='flow'||mode==='blind')?'none':'flex';
  ['shadowResult','blindResult'].forEach(id=>document.getElementById(id).innerHTML='');
  document.getElementById('blindInput').value='';
  render();
  saveProgress();
}
document.querySelectorAll('.tab').forEach(t=>t.onclick=()=>{ if(state.mode!==t.dataset.mode) setMode(t.dataset.mode); });

// ===== 单句导航与播放控件 =====
function go(d){
  const n=state.sentences.length; if(!n) return;
  clearLastRec();
  state.idx=(state.idx+d+n)%n;
  if(state.idxBy[state.mode]!=null) state.idxBy[state.mode]=state.idx;
  blindChecked=false;
  ['shadowResult','blindResult'].forEach(id=>document.getElementById(id).innerHTML='');
  document.getElementById('blindInput').value='';
  render();
  playSentence(state.idx);
  if(state.mode==='blind') document.getElementById('blindInput').focus();
  saveProgress();
}
document.getElementById('prev').onclick=()=>go(-1);
document.getElementById('next').onclick=()=>go(1);

const playBtn=document.getElementById('play');
const ICON_PLAY='<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>播放';
const ICON_PAUSE='<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1.5"/><rect x="14" y="5" width="4" height="14" rx="1.5"/></svg>暂停';
function setPlayBtn(playing){ playBtn.innerHTML=playing?ICON_PAUSE:ICON_PLAY; }
player.addEventListener('play',()=>setPlayBtn(true));
player.addEventListener('play',()=>{ if(hlSpans.length && !rafId) startTick(); });
player.addEventListener('pause',()=>setPlayBtn(false));

document.getElementById('loopBtn').onclick=()=>{
  state.loop=!state.loop;
  document.getElementById('loopBtn').classList.toggle('on',state.loop);
  if(state.loop) loopBlocked=false;
  if(!state.loop && loopTimer){ clearTimeout(loopTimer); loopTimer=null; }
  if(state.loop && state.mode!=='flow' && player.paused) playSentence(state.idx);
};

playBtn.onclick=()=>{
  stopRecReplay();
  if(!player.paused || loopTimer){
    if(state.mode==='flow' && player._scope==='flow' && !player.paused && !player.ended) state.flowTime=getFlowCurrentTime();
    player.pause();
    if(loopTimer){ clearTimeout(loopTimer); loopTimer=null; }
    return;
  }
  stopWordAudio();
  if(state.mode==='flow'){
    const voiceOk = state.source==='video' || player._synthVoice===state.voice;
    if(player._scope==='flow' && player.src && !player.ended && !player._atEnd && voiceOk){
      player.playbackRate = state.source==='video' ? state.rate : Math.max(0.25, Math.min(4, state.rate/(player._synthRate||1)));
      resumeFlowAutoScroll('smooth');
      player.play().catch(()=>{});
      return;
    }
    playFlowAny();
    return;
  }
  if(player._scope==='seg' && player.src && !player.ended && !player._atEnd && player.currentTime>0){
    player.play().catch(()=>{});
    return;
  }
  playSentence(state.idx);
};

// 连读进度条拖动 & 从头播放
const flowSeekEl=document.getElementById('flowSeek');
flowSeekEl.addEventListener('pointerdown',()=>{ flowSeeking=true; });
flowSeekEl.addEventListener('input',()=>{
  flowSeeking=true; flowSeekDirty=true;
  const dur=getFlowDuration(), t=dur>0 ? (+flowSeekEl.value/1000)*dur : 0;
  document.getElementById('flowCur').textContent=fmtClock(t);
  applyHighlightAt(t);
});
function commitFlowSeek(){
  if(!flowSeekDirty && !flowSeeking) return;
  const wasDirty=flowSeekDirty;
  flowSeeking=false; flowSeekDirty=false;
  if(wasDirty){
    const dur=getFlowDuration();
    if(dur>0) seekFlowTo((+flowSeekEl.value/1000)*dur);
  } else syncFlowBar();
}
flowSeekEl.addEventListener('change',commitFlowSeek);
window.addEventListener('pointerup',()=>{ if(flowSeeking) commitFlowSeek(); });
window.addEventListener('pointercancel',()=>{ if(flowSeeking) commitFlowSeek(); });
document.getElementById('flowRestart').onclick=()=>{ state.flowTime=null; playFlowAny(); };
document.getElementById('flowFollowBtn').onclick=()=>resumeFlowAutoScroll('smooth');

// 连读正文鼠标滚轮 / 触控 / 原生滚动条接管
const sentScrollEl=document.getElementById('sentence');
sentScrollEl.addEventListener('wheel',()=>enterFlowManualScroll(true),{passive:true});
sentScrollEl.addEventListener('touchmove',()=>enterFlowManualScroll(true),{passive:true});
sentScrollEl.addEventListener('pointerdown',e=>{
  if(state.mode!=='flow') return;
  const rect=sentScrollEl.getBoundingClientRect();
  if(e.button===1 || (e.clientX - rect.left) >= sentScrollEl.clientWidth - 4){
    flowScrollbarActive=true;
    enterFlowManualScroll(true);
  }
});
sentScrollEl.addEventListener('pointermove',e=>{
  if(flowScrollbarActive && e.buttons===0) flowScrollbarActive=false;
});
sentScrollEl.addEventListener('scroll',()=>{
  if(state.mode==='flow' && flowScrollbarActive) enterFlowManualScroll(false);
},{passive:true});

// 口音与语速
function syncAccentUI(){
  document.querySelectorAll('#accentSeg button').forEach(x=>x.classList.toggle('on', x.dataset.accent===state.accent));
}
document.querySelectorAll('#accentSeg button').forEach(b=>b.onclick=()=>{
  if(state.accent===b.dataset.accent) return;
  state.accent=b.dataset.accent;
  state.voice=ACCENT_VOICE[state.accent];
  syncAccentUI();
  if(state.mode==='flow' && state.source!=='video'){
    const wasPlaying=!player.paused;
    player.pause(); state.flowTime=null; player._scope=null;
    flowChunks.forEach(c=>{ c.url=null; c.localTimes=null; c.realDur=null; c.voice=null; });
    if(wasPlaying) playFlowAny(); else prepareFlowAudio();
  }
});

const rate=document.getElementById('rate');
function posToRate(pos){ pos=+pos; return pos<=50 ? 0.5+(pos/50)*0.5 : 1.0+((pos-50)/50)*1.0; }
rate.oninput=()=>{
  state.rate=Math.round(posToRate(rate.value)*10)/10;
  document.getElementById('rateVal').textContent=state.rate.toFixed(1)+'x';
  if(state.source==='video') player.playbackRate=state.rate;
  else if(player._kind==='tts' && player._synthRate) player.playbackRate=Math.max(0.25, Math.min(4, state.rate/player._synthRate));
};

// ===== 上传 PDF / Word 与加载视频 / 文本 =====
const upBtn=document.getElementById('upDoc'), docFile=document.getElementById('docFile');
upBtn.onclick=()=>docFile.click();
docFile.onchange=async()=>{
  const f=docFile.files[0]; if(!f) return;
  const info=document.getElementById('loadInfo');
  upBtn.disabled=true; const label=upBtn.textContent; upBtn.textContent='提取中…';
  info.textContent='正在从「'+f.name+'」提取文字…';
  try{
    const fd=new FormData(); fd.append('doc', f, f.name);
    const res=await fetch('/api/extract-doc',{method:'POST',body:fd});
    const data=await res.json();
    if(!data.ok){ info.textContent='✗ '+(data.message||'提取失败'); }
    else{
      document.getElementById('input').value=data.text;
      info.textContent='✓ 已提取 '+f.name+'（约 '+data.text.length+' 字），可编辑后点②开始练。';
    }
  }catch(e){ info.textContent='✗ 上传失败：'+e.message; }
  finally{ upBtn.disabled=false; upBtn.textContent=label; docFile.value=''; }
};

function startTrainer(defaultMode, preservedFlowTime=null){
  player.pause(); stopWordAudio();
  player._kind=null; player._scope=null; pendingSeek=null;
  state.flowTime=preservedFlowTime;
  if(loopTimer){ clearTimeout(loopTimer); loopTimer=null; }
  state.mode=null;
  const m=Math.max(0,state.sentences.length-1);
  ['blind','listen','shadow'].forEach(k=>{ state.idxBy[k]=Math.min(state.idxBy[k]||0, m); });
  syncAccentUI();
  showTrainerView();
  setMode(defaultMode);
  recordSession();
}

document.getElementById('load').onclick=()=>{
  const text=document.getElementById('input').value.trim();
  if(!text){ document.getElementById('loadInfo').textContent='先放点英文进去～'; return; }
  state.source='text'; state.timing=null; state.audioUrl=null; state.title=''; state.histId=null;
  state.clipStart=null; state.clipEnd=null;
  state.idxBy={blind:0,listen:0,shadow:0};
  state.sentences=splitSentences(text);
  document.getElementById('loadInfo').textContent=`共 ${state.sentences.length} 句`;
  startTrainer('blind', null);
};

function parseTime(v){
  v=(v||'').trim(); if(!v) return null;
  const p=v.split(':').map(Number); if(p.some(isNaN)) return null;
  return p.length===3 ? p[0]*3600+p[1]*60+p[2] : p.length===2 ? p[0]*60+p[1] : p[0];
}

document.getElementById('vload').onclick=async ()=>{
  const url=document.getElementById('vurl').value.trim();
  const info=document.getElementById('vinfo');
  if(!url){ info.textContent='先贴个视频链接～'; return; }
  const start=parseTime(document.getElementById('vstart').value);
  const end=parseTime(document.getElementById('vend').value);
  if(start!=null && end!=null && end<=start){ info.textContent='结束时间要晚于开始时间'; return; }
  const vocals=document.getElementById('vvocals').checked;
  const btn=document.getElementById('vload'); btn.disabled=true;
  info.textContent= vocals
    ? '正在下载并 AI 去除背景音…（人声分离较慢，可能要几分钟，请耐心等）'
    : '正在下载并处理…（取决于视频长度，可能要 1–2 分钟；没字幕走转写会更久）';
  try{
    const res=await fetch('/api/extract',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({url,start,end,vocals})});
    const data=await res.json();
    if(!res.ok || data.error) throw new Error(data.error || ('HTTP '+res.status));
    if(!data.sentences || !data.sentences.length) throw new Error('没提取到字幕或语音内容');
    state.source='video'; state.histId=null; state.idxBy={blind:0,listen:0,shadow:0};
    state.sentences=data.sentences.map(s=>s.text);
    state.timing=data.sentences.map(s=>({start:s.start, end:s.end}));
    state.audioUrl=data.audio_url; state.title=data.title||'';
    state.clipStart=data.clip_start!=null?data.clip_start:null;
    state.clipEnd=data.clip_end!=null?data.clip_end:null;
    const tag = data.source==='subtitles' ? '原字幕' : '语音转写';
    let voc=''; if(data.vocals===true) voc=' · 已去背景音'; else if(data.vocals===false) voc=' · 背景音去除失败(用原音)';
    info.textContent=`提取成功 · ${state.sentences.length} 句 · 来源：${tag}${voc}`;
    startTrainer('listen', null);
  }catch(e){ info.textContent='提取失败：'+(e.message||e); }
  finally{ btn.disabled=false; }
};

// ===== 历史记录（后端 media/history.json 持久化 + localStorage 无损迁移与离线镜像） =====
const HKEY='et_history';
const HIST_LIMIT=50;
const HIST_PER_PAGE=5;
let histCache=[];
let histPage=0;

function loadLocalHist(){ try{ return JSON.parse(localStorage.getItem(HKEY))||[]; }catch{ return []; } }
function saveLocalHist(arr){ try{ localStorage.setItem(HKEY, JSON.stringify(arr.slice(0,HIST_LIMIT))); }catch(e){} }
function deriveTitle(){ return (state.title || (state.sentences[0]||'').slice(0,32) || '未命名').trim(); }
function escapeHtml(s){ return String(s||'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
function fmtWhen(t){
  const m=Math.floor((Date.now()-(t||Date.now()))/60000);
  if(m<1) return '刚刚';
  if(m<60) return m+'分钟前';
  const h=Math.floor(m/60);
  if(h<24) return h+'小时前';
  return Math.floor(h/24)+'天前';
}

function syncEntryToServer(entry){
  fetch('/api/history',{
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({entry})
  }).catch(()=>{});
}

function recordSession(){
  if(!state.sentences || !state.sentences.length) return;
  let id=state.histId;
  if(!id){
    const title=deriveTitle();
    const dup=histCache.find(e=>e.source===state.source && e.title===title && e.total===state.sentences.length);
    id = dup ? dup.id : Date.now();
  }
  state.histId=id;
  if(state.idxBy[state.mode]!=null) state.idxBy[state.mode]=state.idx;
  const entry={
    id, title:deriveTitle(), source:state.source, sentences:state.sentences,
    timing:state.timing, audioUrl:state.audioUrl, accent:state.accent,
    clipStart:state.clipStart, clipEnd:state.clipEnd,
    idxBy:{...state.idxBy}, idx:state.idxBy.blind||0,
    flowTime:state.flowTime, mode:state.mode,
    total:state.sentences.length, updatedAt:Date.now()
  };
  const i=histCache.findIndex(e=>String(e.id)===String(id));
  if(i>=0) histCache.splice(i,1);
  histCache.unshift(entry);
  histCache=histCache.slice(0,HIST_LIMIT);
  saveLocalHist(histCache);
  syncEntryToServer(entry);
  renderHist();
}

function saveProgress(){
  if(!state.histId) return;
  const i=histCache.findIndex(e=>String(e.id)===String(state.histId));
  if(i<0) return;
  if(state.idxBy[state.mode]!=null) state.idxBy[state.mode]=state.idx;
  const e=histCache[i];
  e.idxBy={...state.idxBy};
  e.idx=state.idxBy.blind||0;
  e.flowTime=state.flowTime;
  e.mode=state.mode;
  e.accent=state.accent;
  e.updatedAt=Date.now();
  histCache.splice(i,1);
  histCache.unshift(e);
  saveLocalHist(histCache);
  syncEntryToServer(e);
  renderHist();
}

function resumeEntry(id){
  const e=histCache.find(x=>String(x.id)===String(id));
  if(!e) return;
  state.source=e.source||'text';
  state.sentences=e.sentences||[];
  state.timing=e.timing||null;
  state.audioUrl=e.audioUrl||null;
  state.clipStart=e.clipStart!=null?e.clipStart:null;
  state.clipEnd=e.clipEnd!=null?e.clipEnd:null;
  state.title=e.title||'';
  state.histId=e.id;
  state.accent=e.accent||'en-US';
  state.voice=ACCENT_VOICE[state.accent]||'en-US-AvaNeural';
  state.idxBy = e.idxBy ? {...e.idxBy} : {blind:e.idx||0, listen:0, shadow:0};
  startTrainer(e.mode||'blind', e.flowTime!=null ? e.flowTime : null);
}

async function deleteEntry(id){
  histCache=histCache.filter(e=>String(e.id)!==String(id));
  if(String(state.histId)===String(id)){
    state.histId=null;
    state.sentences=[];
    document.getElementById('resumeCurBtn').style.display='none';
  }
  saveLocalHist(histCache);
  renderHist();
  try{ await fetch('/api/history/'+encodeURIComponent(id),{method:'DELETE'}); }catch(e){}
}

const TRASH_SVG='<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';

function formatEntryProgress(e){
  const total=e.total || (e.sentences?e.sentences.length:0) || 1;
  if(e.mode==='flow' && e.flowTime!=null && e.flowTime>0){
    return `连读至 ${fmtClock(e.flowTime)} · 共 ${total} 句`;
  }
  const activeIdx = (e.mode && e.idxBy && e.idxBy[e.mode]!=null) ? e.idxBy[e.mode] : (e.idx||0);
  if(activeIdx>=total-1 && total>1) return '<span class="done">已练完</span>';
  return `练到 ${activeIdx+1} / ${total} 句`;
}

function renderHist(){
  const card=document.getElementById('histCard'), list=document.getElementById('histList');
  const countEl=document.getElementById('histCount');
  if(!histCache.length){ card.style.display='none'; return; }
  card.style.display='block';
  if(countEl) countEl.textContent=`共 ${histCache.length} 条`;
  const pages=Math.max(1, Math.ceil(histCache.length/HIST_PER_PAGE));
  histPage=Math.min(Math.max(0,histPage), pages-1);
  const slice=histCache.slice(histPage*HIST_PER_PAGE, histPage*HIST_PER_PAGE+HIST_PER_PAGE);
  list.innerHTML=slice.map(e=>{
    const prog=formatEntryProgress(e);
    const tag=e.source==='video'?'视频':'文本';
    return `<div class="histItem" data-id="${escapeHtml(e.id)}">
      <div class="hi-main">
        <div class="hi-title">${escapeHtml(e.title)}</div>
        <div class="hi-sub"><span class="hchip">${tag}</span>${prog} · ${fmtWhen(e.updatedAt)}</div>
      </div>
      <button class="hi-del" type="button" data-del="${escapeHtml(e.id)}" title="删除这条记录" aria-label="删除">${TRASH_SVG}</button>
    </div>`;
  }).join('');
  list.querySelectorAll('.histItem').forEach(it=>it.onclick=()=>resumeEntry(it.dataset.id));
  list.querySelectorAll('.hi-del').forEach(b=>b.onclick=ev=>{ ev.stopPropagation(); deleteEntry(b.dataset.del); });
  const pager=document.getElementById('histPager');
  if(pages>1){
    pager.style.display='flex';
    document.getElementById('histPrev').disabled=histPage===0;
    document.getElementById('histNext').disabled=histPage===pages-1;
    document.getElementById('histPageInfo').textContent=`第 ${histPage+1} / ${pages} 页`;
  } else pager.style.display='none';
}

document.getElementById('histPrev').onclick=()=>{ histPage--; renderHist(); };
document.getElementById('histNext').onclick=()=>{ histPage++; renderHist(); };

async function initHistory(){
  const local=loadLocalHist();
  histCache=local;
  renderHist();
  try{
    const res=await fetch('/api/history');
    if(!res.ok) return;
    const data=await res.json();
    const srv=Array.isArray(data.entries)?data.entries:[];
    const byId=new Map();
    srv.forEach(e=>{ if(e&&e.id!=null) byId.set(String(e.id), e); });
    let needPush=false;
    local.forEach(le=>{
      if(!le || le.id==null || !Array.isArray(le.sentences) || !le.sentences.length) return;
      const k=String(le.id), se=byId.get(k);
      if(!se || (le.updatedAt||0)>(se.updatedAt||0)){
        byId.set(k, le);
        needPush=true;
      }
    });
    const merged=[...byId.values()].sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0)).slice(0,HIST_LIMIT);
    histCache=merged;
    saveLocalHist(merged);
    renderHist();
    if(needPush && local.length){
      const pRes=await fetch('/api/history',{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({entries:merged})
      });
      if(pRes.ok){
        const pData=await pRes.json();
        if(Array.isArray(pData.entries)){
          histCache=pData.entries;
          saveLocalHist(histCache);
          renderHist();
        }
      }
    }
  }catch(e){}
}

initHistory();
