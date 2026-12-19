/**
 * pi-voice-app.js — SpiritDive Voice Duplex × Pi Agent Harness console
 *
 * 1. Connects to MiniCPM-o 4.5 full-duplex WebSocket via DuplexSession.
 * 2. Runs browser Web Speech API (zh-CN) in parallel to capture user utterances
 *    because MiniCPM-o 4.5 is native speech-to-speech (no built-in user ASR text).
 * 3. Sends voice command / dialogue summary to /api/pi/run (SSE) so `pi`
 *    can drive ego-browser, run bash calculations, and report back in real time.
 */

import { DuplexSession } from '../duplex/lib/duplex-session.js';
import { arrayBufferToBase64, escapeHtml } from '../duplex/lib/duplex-utils.js';

const SAMPLE_RATE_IN = 16000;
const SAMPLE_RATE_OUT = 24000;

const ACTION_KEYWORDS = /(帮我|给我|帮|打开|搜索|搜一下|搜|查一下|查下|查找|查询|再查|接着查|继续查|问一下|浏览器|网页|百度|谷歌|bing|填|填写|输入|点击|计算|算一下|算下|算|等于|多少|乘以|除以|加上|减去|创建|写入|读取|运行|执行|关闭|截屏|截图|看看|查看|天气|新闻|发布了|有什么新|最新消息|搜个|查个|找一下)/i;
const FILLER_ONLY = /^(你好|您好|哈啰|哈喽|嗨|hello|hi|喂|在吗|听得到吗|听不见|没声音|嗯+|啊+|哦+|好|好的|好吧|行|行的|可以|对|对的|是的|谢谢|多谢|再见|拜拜|不用了|没事|没关系|明白|知道了|收到)[。，！？,.!?\s]*$/i;
const META_IGNORE = /(为什么不回|怎么不回|不回复|不说话|没回复|没说话|怎么没声|听不到|听不见|卡住了吗|卡死了吗|死机了吗|是不是卡了)/;
const PI_WAIT_SAFETY_MS = 95000;

// ---- DOM refs ----
const $ = (id) => document.getElementById(id);
const voiceHealthPill = $('voiceHealthPill');
const jevHealthPill = $('jevHealthPill');
const piHealthPill = $('piHealthPill');
const voiceStateBadge = $('voiceStateBadge');
const piStateBadge = $('piStateBadge');
const waveCanvas = $('waveCanvas');
const waveHint = $('waveHint');
const btnStartVoice = $('btnStartVoice');
const btnForceListen = $('btnForceListen');
const btnStopVoice = $('btnStopVoice');
const btnClearLog = $('btnClearLog');
const btnSendDialogue = $('btnSendDialogue');
const inpDelay = $('inpDelay');
const inpLengthPenalty = $('inpLengthPenalty');
const chkAsr = $('chkAsr');
const asrStatus = $('asrStatus');
const asrLiveText = $('asrLiveText');
const chkAutoDispatch = $('chkAutoDispatch');
const chkJevRouter = $('chkJevRouter');
const chkFillerAck = $('chkFillerAck');
const chkSpeakResult = $('chkSpeakResult');
const transcriptBox = $('transcriptBox');

const selPiMode = $('selPiMode');
const inpProvider = $('inpProvider');
const inpModel = $('inpModel');
const inpCwd = $('inpCwd');
const inpCommand = $('inpCommand');
const btnRunPi = $('btnRunPi');
const btnStopPi = $('btnStopPi');
const piStreamBox = $('piStreamBox');
const piRunMeta = $('piRunMeta');
const piHistoryBox = $('piHistoryBox');
const btnRefreshHistory = $('btnRefreshHistory');

// ---- State ----
let duplexSession = null;
let voiceActive = false;
let micStream = null;
let audioCtx = null;
let analyser = null;
let captureNode = null;
let rafId = null;

let recognition = null;
let asrDesired = false;
let asrRestartTimer = null;

let conversation = []; // [{ role: 'user'|'ai', text: string, time: number }]
let lastUserUtterance = '';
let lastDispatchedUserText = '';
let lastDispatchedAt = 0;
let currentAiBubble = null;
let currentAiText = '';

let piBusy = false;
let piAbortCtrl = null;
let activeToolEls = new Map();
let manualForceListen = false;
let piWaitLock = false;
let piWaitDelayTimer = null;
let ttsSpeaking = false;
let waitBannerEl = null;
let jevAvailable = false;
let routeSeq = 0;
let routingHoldLock = false;
let routingHoldTimer = null;
let routingInFlight = false;
const ROUTING_HOLD_MAX_MS = 3500;
let autoYieldLock = false;
let autoYieldTimer = null;
let nativeReadoutGraceUntil = 0;
const AUTO_YIELD_SOFT_CHARS = 90;
const AUTO_YIELD_HARD_CHARS = 150;
const AUTO_YIELD_HOLD_MS = 2200;

// Pre-cached native MiniCPM-o filler clips (instant 0ms playback to hide Jev routing latency)
const FILLER_URLS = [
  '/static/pi-voice/fillers/filler_1.wav',
  '/static/pi-voice/fillers/filler_2.wav',
];
const FILLER_LABELS = ['嗯，我看一下。', '好的，稍等一下。'];
let fillerAudioCtx = null;
let fillerBuffers = []; // [{ buf: AudioBuffer, label: string }]
let fillerCursor = 0;
let activeFillerSrc = null;
let activeFillerResolve = null;

// ---- Health checks ----
async function refreshHealth() {
  try {
    const r = await fetch('/status');
    const d = await r.json();
    const total = Number(d.total_workers || 0);
    const offline = Number(d.offline_workers || 0) + Number(d.error_workers || 0);
    const online = Math.max(0, total - offline);
    const ok = online > 0;
    voiceHealthPill.textContent = `语音 Worker: ${online}/${total}`;
    voiceHealthPill.className = 'pv-pill ' + (ok ? 'ok' : 'err');
  } catch {
    voiceHealthPill.textContent = '语音服务离线';
    voiceHealthPill.className = 'pv-pill err';
  }

  try {
    const r = await fetch('/api/pi/router_status');
    const d = await r.json();
    jevAvailable = Boolean(d.available);
    if (d.available) {
      jevHealthPill.textContent = `Jev 路由就绪 (${d.model})`;
      jevHealthPill.className = 'pv-pill ok';
    } else {
      jevHealthPill.textContent = 'Jev 未配置（规则回退）';
      jevHealthPill.className = 'pv-pill';
    }
  } catch {
    jevAvailable = false;
    jevHealthPill.textContent = 'Jev 状态异常';
    jevHealthPill.className = 'pv-pill err';
  }

  try {
    const r = await fetch('/api/pi/status');
    const d = await r.json();
    if (d.available) {
      const egoTag = d.ego_browser_available ? ' + ego-browser' : '';
      const busyTag = d.busy ? ' · 执行中' : '';
      piHealthPill.textContent = `Pi 就绪 (${d.default_model}${egoTag}${busyTag})`;
      piHealthPill.className = 'pv-pill ' + (d.busy ? 'busy' : 'ok');
      if (d.busy && !piBusy) {
        piStateBadge.textContent = '后台运行中';
        piStateBadge.className = 'pv-badge busy';
        btnStopPi.disabled = false;
      } else if (!d.busy && !piBusy && piStateBadge.textContent === '后台运行中') {
        piStateBadge.textContent = '空闲';
        piStateBadge.className = 'pv-badge';
        btnStopPi.disabled = true;
      }
    } else {
      piHealthPill.textContent = 'Pi 未找到';
      piHealthPill.className = 'pv-pill err';
    }
  } catch {
    piHealthPill.textContent = 'Pi 状态异常';
    piHealthPill.className = 'pv-pill err';
  }
}

async function refreshHistory() {
  try {
    const r = await fetch('/api/pi/history');
    const d = await r.json();
    const tasks = d.tasks || [];
    if (!tasks.length) {
      piHistoryBox.innerHTML = '<div class="pv-empty-sm">暂无记录</div>';
      return;
    }
    piHistoryBox.innerHTML = tasks
      .map((t) => {
        const icon = t.status === 'done' ? '✅' : t.status === 'running' ? '⏳' : t.status === 'stopped' ? '⏹️' : '❌';
        const sec = t.duration_ms ? `${(t.duration_ms / 1000).toFixed(1)}s` : '';
        return `<div class="pv-hist-item">
          <span>${icon}</span>
          <span class="pv-hist-prompt" title="${escapeHtml(t.prompt)}">${escapeHtml(t.prompt)}</span>
          <span class="pv-hist-meta">${escapeHtml(t.source)} · ${sec}</span>
        </div>`;
      })
      .join('');
  } catch {
    // ignore
  }
}

// ---- Transcript helpers ----
function clearEmptyHint(container) {
  const empty = container.querySelector('.pv-empty');
  if (empty) empty.remove();
}

function appendTranscript(role, text) {
  clearEmptyHint(transcriptBox);
  const el = document.createElement('div');
  el.className = `pv-msg ${role}`;
  if (role === 'sys' || role === 'wait') {
    el.textContent = text;
  } else {
    const label = role === 'user' ? '你（ASR）' : role === 'pi' ? 'Pi 执行结果' : 'AI（双工）';
    el.innerHTML = `<div class="pv-msg-role">${label}</div><div>${escapeHtml(text)}</div>`;
  }
  transcriptBox.appendChild(el);
  transcriptBox.scrollTop = transcriptBox.scrollHeight;
  return el;
}

function recentContextText(limit = 6, excludeLastUserText = '') {
  const list = excludeLastUserText && conversation.length && conversation[conversation.length - 1].role === 'user' && conversation[conversation.length - 1].text === excludeLastUserText
    ? conversation.slice(0, -1)
    : conversation;
  return list
    .slice(-limit)
    .map((m) => `${m.role === 'user' ? '用户' : 'AI'}：${m.text}`)
    .join('\n');
}

// ---- Waveform ----
function startWaveform(stream) {
  const ctx = waveCanvas.getContext('2d');
  audioCtx = new AudioContext();
  const src = audioCtx.createMediaStreamSource(stream);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 256;
  src.connect(analyser);
  const data = new Uint8Array(analyser.frequencyBinCount);
  waveHint.style.display = 'none';

  const draw = () => {
    rafId = requestAnimationFrame(draw);
    analyser.getByteTimeDomainData(data);
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, waveCanvas.width, waveCanvas.height);
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#38bdf8';
    ctx.beginPath();
    const slice = waveCanvas.width / data.length;
    let x = 0;
    for (let i = 0; i < data.length; i++) {
      const y = (data[i] / 128.0) * (waveCanvas.height / 2);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      x += slice;
    }
    ctx.stroke();
  };
  draw();
}

function applyVoiceSilenceState(preserveAudio = false) {
  if (!duplexSession) return;
  // IMPORTANT: routingHoldLock does NOT send force_listen to the model!
  // It only buffers playback locally while Jev judges, so MiniCPM-o keeps natural turn-taking.
  const shouldForceListen = manualForceListen || piWaitLock || autoYieldLock;
  duplexSession.forceListenActive = shouldForceListen;
  if (shouldForceListen && !preserveAudio) {
    try {
      duplexSession.audioPlayer.stopAll();
      if (duplexSession.audioPlayer.turnActive) duplexSession.audioPlayer.endTurn();
    } catch {}
    currentAiBubble = null;
    currentAiText = '';
  }
  btnForceListen.classList.toggle('active', manualForceListen);
  btnForceListen.textContent = manualForceListen ? '恢复说话' : '强制听我说';
  if (piWaitLock) {
    voiceStateBadge.textContent = '等待 Pi...';
    voiceStateBadge.className = 'pv-badge busy';
  } else if (routingHoldLock) {
    voiceStateBadge.textContent = 'Jev 判断中...';
    voiceStateBadge.className = 'pv-badge busy';
  } else if (manualForceListen) {
    voiceStateBadge.textContent = '强制监听中';
    voiceStateBadge.className = 'pv-badge busy';
  } else if (voiceActive) {
    voiceStateBadge.textContent = '通话中';
    voiceStateBadge.className = 'pv-badge live';
  }
}

function triggerAutoYield() {
  if (autoYieldLock || !voiceActive || !duplexSession || !duplexSession.running) return;
  autoYieldLock = true;
  clearTimeout(autoYieldTimer);
  applyVoiceSilenceState(true); // Preserve the current sentence audio while yielding the model to LISTEN.
  appendTranscript('sys', '（已自动收束长回复，把话筒交还给你）');
  autoYieldTimer = setTimeout(() => {
    autoYieldLock = false;
    if (voiceActive && duplexSession) applyVoiceSilenceState(true);
  }, AUTO_YIELD_HOLD_MS);
}

function setRoutingHold(on, action = 'play') {
  clearTimeout(routingHoldTimer);
  routingHoldTimer = null;
  if (on) {
    if (!voiceActive || !duplexSession || !duplexSession.running || piWaitLock || manualForceListen) return;
    routingHoldLock = true;
    duplexSession.setPlaybackHold(true);
    applyVoiceSilenceState(true);
    routingHoldTimer = setTimeout(() => {
      if (routingHoldLock) {
        routingHoldLock = false;
        routingInFlight = false;
        if (duplexSession) duplexSession.setPlaybackHold(false, 'play');
        applyVoiceSilenceState(true);
      }
    }, ROUTING_HOLD_MAX_MS);
  } else if (routingHoldLock) {
    routingHoldLock = false;
    if (duplexSession) duplexSession.setPlaybackHold(false, action);
    if (voiceActive && duplexSession) applyVoiceSilenceState(true);
  }
}

function trimToSentence(text, maxChars = 95) {
  const s = (text || '').trim();
  if (s.length <= maxChars) return s;
  const sliced = s.slice(0, maxChars);
  const lastStop = Math.max(sliced.lastIndexOf('。'), sliced.lastIndexOf('！'), sliced.lastIndexOf('？'), sliced.lastIndexOf('，'));
  return (lastStop >= 20 ? sliced.slice(0, lastStop + 1) : sliced).replace(/，$/, '。');
}

function extractSpokenSummary(text) {
  const raw = text || '';
  const m = raw.match(/【口语播报】\s*([\s\S]+)$/);
  if (m && m[1]) {
    const cleanTagged = trimToSentence(stripMarkdownForSpeech(m[1]), 95);
    if (cleanTagged) return cleanTagged;
  }
  return trimToSentence(stripMarkdownForSpeech(raw), 85);
}

async function preloadFillers() {
  if (fillerBuffers.length) return;
  try {
    if (!fillerAudioCtx) fillerAudioCtx = new AudioContext();
    if (fillerAudioCtx.state === 'suspended') await fillerAudioCtx.resume();
    const loaded = [];
    for (let i = 0; i < FILLER_URLS.length; i++) {
      try {
        const resp = await fetch(FILLER_URLS[i]);
        if (!resp.ok) continue;
        const arr = await resp.arrayBuffer();
        const buf = await fillerAudioCtx.decodeAudioData(arr);
        loaded.push({ buf, label: FILLER_LABELS[i] || '嗯，我看一下。' });
      } catch {}
    }
    fillerBuffers = loaded;
  } catch {
    fillerBuffers = [];
  }
}

function stopFiller() {
  if (activeFillerSrc) {
    try { activeFillerSrc.onended = null; activeFillerSrc.stop(); } catch {}
    activeFillerSrc = null;
  }
  if (activeFillerResolve) {
    const fn = activeFillerResolve;
    activeFillerResolve = null;
    fn(false);
  }
}

function shouldPlayFiller(cleaned) {
  if (!chkFillerAck || !chkFillerAck.checked) return false;
  if (!fillerBuffers.length || !fillerAudioCtx) return false;
  if (!voiceActive || !duplexSession || !duplexSession.running) return false;
  if (piBusy || manualForceListen) return false;
  if ((cleaned || '').length < 4) return false;
  if (FILLER_ONLY.test(cleaned) || META_IGNORE.test(cleaned)) return false;
  return true;
}

function playFillerAsync(expectedSeq) {
  stopFiller();
  if (!fillerBuffers.length || !fillerAudioCtx) return Promise.resolve(false);
  const item = fillerBuffers[fillerCursor % fillerBuffers.length];
  fillerCursor++;
  return new Promise((resolve) => {
    try {
      if (fillerAudioCtx.state === 'suspended') fillerAudioCtx.resume().catch(() => {});
      const src = fillerAudioCtx.createBufferSource();
      src.buffer = item.buf;
      src.connect(fillerAudioCtx.destination);
      activeFillerSrc = src;
      activeFillerResolve = resolve;
      let done = false;
      const finish = (playedOk) => {
        if (done) return;
        done = true;
        if (activeFillerSrc === src) activeFillerSrc = null;
        if (activeFillerResolve === resolve) activeFillerResolve = null;
        resolve(playedOk && expectedSeq === routeSeq);
      };
      src.onended = () => finish(true);
      src.start(0);
      appendTranscript('sys', `（原生垫话：「${item.label}」· 并行等待 Jev 判断）`);
      // Hard cap safety so a broken audio device can never block the promise forever.
      setTimeout(() => finish(false), Math.ceil(item.buf.duration * 1000) + 600);
    } catch {
      resolve(false);
    }
  });
}

function enterPiWaitMode(prompt, skipAckSpeak = false) {
  clearTimeout(piWaitDelayTimer);
  // Drop any locally buffered pre-Jev hallucinated audio/text before speaking the ack!
  setRoutingHold(false, 'drop');
  if (voiceActive && duplexSession && duplexSession.running) {
    // Also flush any stray audio/bubble that started before the hold kicked in.
    try {
      duplexSession.audioPlayer.stopAll();
      if (duplexSession.audioPlayer.turnActive) duplexSession.audioPlayer.endTurn();
    } catch {}
    duplexSession.currentSpeakText = '';
    duplexSession._speakHandle = null;
    currentAiBubble = null;
    currentAiText = '';

    // Phase 1: teacher-force MiniCPM-o to speak the exact ack phrase in its own native voice
    // (skipped when a native filler clip just finished playing right before dispatch).
    if (!skipAckSpeak && chkSpeakResult.checked) {
      duplexSession.speakText('好的，我去使用工具查询一下，请稍等。');
    }
    piWaitLock = true;
    applyVoiceSilenceState(true);
    if (waitBannerEl) waitBannerEl.remove();
    waitBannerEl = appendTranscript('wait', '');
    const label = document.createElement('span');
    label.textContent = `⏳ 已静音等待 Pi 执行「${prompt.slice(0, 28)}」… `;
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = '停止并恢复对话';
    cancelBtn.style.cssText = 'margin-left:6px;padding:2px 8px;border:1px solid #d97706;border-radius:6px;background:#fff;color:#92400e;font-size:12px;cursor:pointer;';
    cancelBtn.addEventListener('click', () => {
      stopPiTask();
      exitPiWaitMode();
      appendTranscript('sys', '已手动取消等待并恢复双工对话');
    });
    waitBannerEl.appendChild(label);
    waitBannerEl.appendChild(cancelBtn);

    // Safety release so MiniCPM-o can never stay muted indefinitely if Pi hangs.
    piWaitDelayTimer = setTimeout(() => {
      if (piWaitLock) {
        exitPiWaitMode();
        appendTranscript('sys', '⚠️ Pi 执行超时，已自动解除静音并恢复双工对话');
      }
    }, PI_WAIT_SAFETY_MS);
  }
}

function exitPiWaitMode() {
  clearTimeout(piWaitDelayTimer);
  piWaitDelayTimer = null;
  piWaitLock = false;
  if (waitBannerEl) {
    waitBannerEl.remove();
    waitBannerEl = null;
  }
  if (voiceActive && duplexSession) {
    applyVoiceSilenceState();
  }
}

function stripMarkdownForSpeech(text) {
  return (text || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/-(\d+(?:\.\d+)?)\s*(?:°C|℃|度)/gi, '零下$1度')
    .replace(/(\d+(?:\.\d+)?)\s*°?C|(\d+(?:\.\d+)?)\s*℃/gi, (_, a, b) => `${a || b}度`)
    .replace(/(\d+(?:\.\d+)?)\s*%/g, '百分之$1')
    .replace(/×/g, '乘以')
    .replace(/÷/g, '除以')
    .replace(/[`*_#>\[\]()（）“”"'‘’【】|—–-]+/g, '')
    .replace(/[:：;；]/g, '，')
    .replace(/[，,]{2,}/g, '，')
    .replace(/\s+/g, ' ')
    .replace(/([\u4e00-\u9fff，。！？、])\s+([\u4e00-\u9fff，。！？、])/g, '$1$2')
    .trim();
}

function stopWaveform() {
  if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
  if (captureNode) {
    try { captureNode.port.postMessage({ command: 'stop' }); captureNode.disconnect(); } catch {}
    captureNode = null;
  }
  if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; }
  analyser = null;
  const ctx = waveCanvas.getContext('2d');
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, waveCanvas.width, waveCanvas.height);
  waveHint.style.display = 'flex';
}

// ---- Browser parallel Chinese ASR (Web Speech API) ----
function startAsr() {
  if (!chkAsr.checked) {
    asrStatus.textContent = '已关闭';
    return;
  }
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    asrStatus.textContent = '当前浏览器不支持 SpeechRecognition，可手动输入';
    return;
  }
  asrDesired = true;
  if (recognition) {
    try { recognition.start(); } catch {}
    return;
  }
  recognition = new SR();
  recognition.lang = 'zh-CN';
  recognition.continuous = true;
  recognition.interimResults = true;

  recognition.onstart = () => {
    asrStatus.textContent = '监听中';
  };
  recognition.onresult = (event) => {
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const res = event.results[i];
      const txt = (res[0]?.transcript || '').trim();
      if (!txt) continue;
      if (res.isFinal) {
        lastUserUtterance = txt;
        conversation.push({ role: 'user', text: txt, time: Date.now() });
        appendTranscript('user', txt);
        inpCommand.value = txt;
        asrLiveText.textContent = '';
        maybeAutoDispatch(txt, 'voice_asr');
      } else {
        interim += txt;
      }
    }
    if (interim) {
      asrLiveText.textContent = `识别中：${interim}`;
      // Soft-buffer playback while the user is speaking so MiniCPM-o keeps natural turn-taking
      // yet won't blurt out a hallucinated answer before Jev finishes judging.
      if (chkAutoDispatch.checked && chkJevRouter && chkJevRouter.checked && jevAvailable && !piBusy) {
        setRoutingHold(true);
      }
    }
  };
  recognition.onerror = (ev) => {
    asrStatus.textContent = `ASR: ${ev.error}`;
  };
  recognition.onend = () => {
    if (asrDesired && voiceActive && chkAsr.checked && !ttsSpeaking) {
      clearTimeout(asrRestartTimer);
      asrRestartTimer = setTimeout(() => {
        try { recognition.start(); } catch {}
      }, 300);
    } else if (!ttsSpeaking) {
      asrStatus.textContent = '已停止';
    }
  };
  try {
    recognition.start();
  } catch (e) {
    asrStatus.textContent = '启动失败';
  }
}

function stopAsr() {
  asrDesired = false;
  clearTimeout(asrRestartTimer);
  asrLiveText.textContent = '';
  if (recognition) {
    try { recognition.stop(); } catch {}
  }
  asrStatus.textContent = '已停止';
}

const ROUTE_LABELS = {
  chat: '闲聊',
  meta_complaint: '状态反馈',
  browser_task: '浏览器/搜索任务',
  calc_task: '计算/命令任务',
  followup_task: '追问任务',
};

function dispatchWithRuleFallback(cleaned, source, prefix = '') {
  if (FILLER_ONLY.test(cleaned)) {
    if (source === 'voice_asr') appendTranscript('sys', `${prefix}未触发 Pi：寒暄/确认词「${cleaned}」`);
    return;
  }
  if (META_IGNORE.test(cleaned)) {
    if (source === 'voice_asr') appendTranscript('sys', `${prefix}未触发 Pi：对话状态反馈「${cleaned}」`);
    return;
  }
  if (!ACTION_KEYWORDS.test(cleaned)) {
    if (source === 'voice_asr') appendTranscript('sys', `${prefix}未触发 Pi：未命中关键词「${cleaned}」`);
    return;
  }
  lastDispatchedUserText = cleaned;
  lastDispatchedAt = Date.now();
  lastUserUtterance = '';
  runPiTask(cleaned, source);
}

async function maybeAutoDispatch(text, source) {
  const cleaned = (text || '').trim();
  if (!chkAutoDispatch.checked || !cleaned) {
    setRoutingHold(false);
    return;
  }
  if (piBusy) {
    setRoutingHold(false);
    if (source === 'voice_asr') appendTranscript('sys', '（未触发 Pi：上一任务仍在执行中）');
    return;
  }
  const now = Date.now();
  if (cleaned === lastDispatchedUserText && now - lastDispatchedAt < 5000) {
    setRoutingHold(false);
    return;
  }

  // Fast local skip for ultra-short single-syllable acknowledgements
  if (/^(嗯+|啊+|哦+|额+|呃+|好|行|对)[。，,.!\s]*$/.test(cleaned)) {
    setRoutingHold(false);
    if (source === 'voice_asr') appendTranscript('sys', `（未触发 Pi：简短应答「${cleaned}」）`);
    return;
  }

  if (chkJevRouter && chkJevRouter.checked && jevAvailable) {
    const mySeq = ++routeSeq;
    routingInFlight = true;
    // Keep playback locally buffered while Jev decides (model itself keeps natural turn-taking).
    setRoutingHold(true);
    const useFiller = source === 'voice_asr' && shouldPlayFiller(cleaned);
    const fillerPromise = useFiller ? playFillerAsync(mySeq) : Promise.resolve(false);
    const priorCtx = recentContextText(6, cleaned);
    const jevPromise = fetch('/api/pi/route', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: cleaned, dialogue_context: priorCtx }),
    }).then(async (resp) => {
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return resp.json();
    });

    try {
      const [d, fillerPlayed] = await Promise.all([jevPromise, fillerPromise]);
      if (mySeq !== routeSeq) return; // Superseded by a newer utterance
      if (d.fallback_needed) {
        setRoutingHold(false, 'play');
        dispatchWithRuleFallback(cleaned, source, `（Jev 暂不可用，回退规则）`);
        return;
      }
      const routeName = ROUTE_LABELS[d.route] || d.route;
      const pct = Math.round((Number(d.confidence) || 0) * 100);
      const taskPct = typeof d.task_prob === 'number' ? Math.round(d.task_prob * 100) : null;
      const taskHint = taskPct !== null && (d.route === 'followup_task' || (d.should_dispatch && pct < 60))
        ? `（任务合计 ${taskPct}%）`
        : '';
      const ms = Number(d.latency_ms) || 0;
      // Clear lastUserUtterance once Jev has evaluated it so `— end of turn —` won't re-call Jev for the same text.
      if (source === 'voice_asr') lastUserUtterance = '';
      if (!d.should_dispatch) {
        appendTranscript('sys', `（Jev 路由 → ${routeName} · ${pct}%${taskHint} · ${ms}ms → 不唤醒 Pi）`);
        setRoutingHold(false, 'play');
        return;
      }
      if (piBusy) {
        appendTranscript('sys', `（Jev 路由 → ${routeName} · ${pct}%${taskHint}，但上一任务仍在执行中）`);
        setRoutingHold(false, 'play');
        return;
      }
      appendTranscript('sys', `（Jev 路由 → ${routeName} · ${pct}%${taskHint} · ${ms}ms → 自动唤醒 Pi）`);
      lastDispatchedUserText = cleaned;
      lastDispatchedAt = Date.now();
      lastUserUtterance = '';
      const modeOverride = selPiMode.value === 'browser' && d.suggested_mode === 'calc' ? 'calc' : null;
      runPiTask(cleaned, source, modeOverride, { skipAckSpeak: Boolean(fillerPlayed) });
      return;
    } catch {
      if (mySeq !== routeSeq) return;
      stopFiller();
      setRoutingHold(false, 'play');
      dispatchWithRuleFallback(cleaned, source, `（Jev 请求异常，回退规则）`);
      return;
    } finally {
      if (mySeq === routeSeq) routingInFlight = false;
    }
  }

  setRoutingHold(false);
  dispatchWithRuleFallback(cleaned, source, '');
}

async function startMicrophoneCapture() {
  audioCtx = new AudioContext({ sampleRate: SAMPLE_RATE_IN });
  if (audioCtx.state === 'suspended') await audioCtx.resume();
  await audioCtx.audioWorklet.addModule('/static/duplex/lib/capture-processor.js');

  micStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      sampleRate: SAMPLE_RATE_IN,
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  const src = audioCtx.createMediaStreamSource(micStream);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 256;
  captureNode = new AudioWorkletNode(audioCtx, 'capture-processor', {
    processorOptions: { chunkSize: SAMPLE_RATE_IN },
  });

  src.connect(analyser);
  analyser.connect(captureNode);
  captureNode.port.postMessage({ command: 'start' });
  captureNode.port.onmessage = (e) => {
    if (e.data.type === 'chunk') {
      if (!duplexSession || !duplexSession.running || duplexSession.paused) return;
      duplexSession.sendChunk({
        type: 'audio_chunk',
        audio_base64: arrayBufferToBase64(e.data.audio.buffer),
      });
    }
  };

  // Start waveform animation
  const ctx = waveCanvas.getContext('2d');
  const data = new Uint8Array(analyser.frequencyBinCount);
  waveHint.style.display = 'none';
  const draw = () => {
    rafId = requestAnimationFrame(draw);
    if (!analyser) return;
    analyser.getByteTimeDomainData(data);
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, waveCanvas.width, waveCanvas.height);
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#38bdf8';
    ctx.beginPath();
    const slice = waveCanvas.width / data.length;
    let x = 0;
    for (let i = 0; i < data.length; i++) {
      const y = (data[i] / 128.0) * (waveCanvas.height / 2);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      x += slice;
    }
    ctx.stroke();
  };
  draw();
}

// ---- Duplex Voice Session ----
async function startVoice() {
  if (voiceActive) return;
  voiceStateBadge.textContent = '连接中...';
  voiceStateBadge.className = 'pv-badge busy';
  btnStartVoice.disabled = true;

  let refAudio = null;
  try {
    const ar = await fetch('/api/presets/audio_duplex/chinese_call/audio');
    if (ar.ok) {
      const ad = await ar.json();
      refAudio = ad.ref_audio?.data || null;
    }
  } catch {
    // optional
  }

  duplexSession = new DuplexSession('adx', {
    getMaxKvTokens: () => 8192,
    getPlaybackDelayMs: () => parseInt(inpDelay.value, 10) || 350,
    getStopOnSlidingWindow: () => true,
    outputSampleRate: SAMPLE_RATE_OUT,
  });

  duplexSession.onSystemLog = (msg) => {
    appendTranscript('sys', msg);
    if (msg === '— end of turn —' && lastUserUtterance && !routingInFlight) {
      maybeAutoDispatch(lastUserUtterance, 'voice_turn_end');
    }
  };
  duplexSession.onSpeakStart = (text) => {
    currentAiText = text;
    currentAiBubble = appendTranscript('ai', text);
    return currentAiBubble;
  };
  duplexSession.onSpeakUpdate = (handle, text) => {
    currentAiText = text;
    if (handle) {
      const body = handle.querySelector('div:last-child');
      if (body) body.textContent = text;
      transcriptBox.scrollTop = transcriptBox.scrollHeight;
    }
    // Hard anti-ramble guard for normal duplex chat (exempts teacher-forced Pi result readouts).
    if (!piWaitLock && !autoYieldLock && Date.now() > nativeReadoutGraceUntil) {
      const len = (text || '').length;
      const atSentenceEnd = /[。！？!?]["”’）)]*\s*$/.test(text || '');
      if ((len >= AUTO_YIELD_SOFT_CHARS && atSentenceEnd) || len >= AUTO_YIELD_HARD_CHARS) {
        triggerAutoYield();
      }
    }
  };
  duplexSession.onSpeakEnd = () => {
    if (currentAiText) {
      conversation.push({ role: 'ai', text: currentAiText, time: Date.now() });
    }
    currentAiBubble = null;
    currentAiText = '';
  };
  duplexSession.onMetrics = (data) => {
    if (data.type === 'state' && data.sessionState) {
      if (data.sessionState === 'Active') {
        voiceStateBadge.textContent = '通话中';
        voiceStateBadge.className = 'pv-badge live';
      } else {
        voiceStateBadge.textContent = data.sessionState;
        voiceStateBadge.className = 'pv-badge busy';
      }
    }
  };
  duplexSession.onCleanup = () => {
    finishVoiceUi();
  };

  voiceActive = true;
  manualForceListen = false;
  btnForceListen.disabled = false;
  btnStopVoice.disabled = false;

  const systemPrompt =
    '你是一个全程只说自然简体中文的实时语音助手，吐字清晰、用词简单直白，不要说英文。' +
    '每次回答严格控制在1到2个短句内，说完立刻自然停顿等待用户，不要长篇大论、不要自言自语、不要重复用户的话。';

  const preparePayload = {
    config: { length_penalty: parseFloat(inpLengthPenalty.value) || 1.05 },
  };
  if (refAudio) preparePayload.ref_audio_base64 = refAudio;

  try {
    preloadFillers();
    await duplexSession.start(systemPrompt, preparePayload, startMicrophoneCapture);
    voiceStateBadge.textContent = '通话中';
    voiceStateBadge.className = 'pv-badge live';
    appendTranscript('sys', '通话已建立 — 请直接说话');
    startAsr();
  } catch (e) {
    appendTranscript('sys', `双工连接失败：${e.message || e}`);
    stopVoice();
  }
}

function finishVoiceUi() {
  voiceActive = false;
  manualForceListen = false;
  piWaitLock = false;
  autoYieldLock = false;
  clearTimeout(autoYieldTimer);
  autoYieldTimer = null;
  nativeReadoutGraceUntil = 0;
  stopFiller();
  routingHoldLock = false;
  routingInFlight = false;
  clearTimeout(routingHoldTimer);
  routingHoldTimer = null;
  waitBannerEl = null;
  btnStartVoice.disabled = false;
  btnForceListen.disabled = true;
  btnForceListen.classList.remove('active');
  btnForceListen.textContent = '强制听我说';
  btnStopVoice.disabled = true;
  voiceStateBadge.textContent = '待机';
  voiceStateBadge.className = 'pv-badge';
  stopAsr();
  stopWaveform();
  if (micStream) {
    micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
  }
  duplexSession = null;
}

function stopVoice() {
  if (duplexSession) {
    try { duplexSession.stop(); } catch {}
  }
  finishVoiceUi();
}

// ---- Pi Agent Harness SSE execution ----
function speakResultNativelyOrFallback(text) {
  const spoken = extractSpokenSummary(text);
  if (!spoken || !chkSpeakResult.checked) return;

  // Teacher-forced native MiniCPM-o readout: 100% same voice, zero hallucination, complete sentences!
  if (voiceActive && duplexSession && duplexSession.running) {
    nativeReadoutGraceUntil = Date.now() + Math.min(30000, Math.max(8000, spoken.length * 450));
    const sent = duplexSession.speakText(spoken);
    if (sent) {
      appendTranscript('sys', '已交给 MiniCPM-o 原生语音逐字播报…');
      return;
    }
  }
}

async function runPiTask(prompt, source = 'manual', modeOverride = null, options = {}) {
  prompt = (prompt || '').trim();
  if (!prompt) return;
  if (piBusy) {
    appendStreamLine('pv-step-err', '⚠️ 已有任务正在执行，请先停止或等待完成。');
    return;
  }

  const effectiveMode = modeOverride || selPiMode.value;
  piBusy = true;
  if (source !== 'manual') lastUserUtterance = '';
  btnRunPi.disabled = true;
  btnStopPi.disabled = false;
  piStateBadge.textContent = '执行中...';
  piStateBadge.className = 'pv-badge busy';
  piRunMeta.textContent = `来源：${source} · 模式：${effectiveMode}`;
  activeToolEls.clear();
  enterPiWaitMode(prompt, Boolean(options.skipAckSpeak));

  piStreamBox.innerHTML = '';
  appendStreamLine('pv-step-prompt', `❯ ${prompt}`);
  const textEl = document.createElement('div');
  textEl.className = 'pv-step-text';
  piStreamBox.appendChild(textEl);

  let fullReply = '';
  piAbortCtrl = new AbortController();

  try {
    const resp = await fetch('/api/pi/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: piAbortCtrl.signal,
      body: JSON.stringify({
        prompt,
        source,
        mode: effectiveMode,
        provider: inpProvider.value.trim(),
        model: inpModel.value.trim(),
        cwd: inpCwd.value.trim(),
        thinking: 'off',
        dialogue_context: source === 'manual' ? '' : recentContextText(6, prompt),
      }),
    });

    if (!resp.ok || !resp.body) {
      throw new Error(`HTTP ${resp.status}`);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sep;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        let evName = 'message';
        let dataLine = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) evName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
        }
        if (!dataLine) continue;
        let payload;
        try { payload = JSON.parse(dataLine); } catch { continue; }
        handlePiEvent(evName, payload, textEl, (d) => { fullReply += d; });
      }
    }

    if (fullReply) {
      appendTranscript('pi', fullReply);
      const spokenSummary = extractSpokenSummary(fullReply);
      if (spokenSummary) {
        conversation.push({ role: 'ai', text: `（Pi 查询结果）${spokenSummary}`, time: Date.now() });
      }
      exitPiWaitMode();
      speakResultNativelyOrFallback(fullReply);
    }
  } catch (e) {
    if (e.name === 'AbortError') {
      appendStreamLine('pv-step-done', '⏹️ 已取消请求');
    } else {
      appendStreamLine('pv-step-err', `❌ 执行失败：${e.message || e}`);
      piStateBadge.textContent = '出错';
      piStateBadge.className = 'pv-badge err';
    }
  } finally {
    exitPiWaitMode();
    piBusy = false;
    piAbortCtrl = null;
    btnRunPi.disabled = false;
    btnStopPi.disabled = true;
    if (piStateBadge.textContent === '执行中...') {
      piStateBadge.textContent = '空闲';
      piStateBadge.className = 'pv-badge';
    }
    refreshHistory();
  }
}

function handlePiEvent(evName, payload, textEl, onText) {
  if (evName === 'meta') {
    piRunMeta.textContent = `${payload.task_id} · ${payload.provider}/${payload.model} · ${payload.mode}`;
  } else if (evName === 'text_delta') {
    const d = payload.delta || '';
    onText(d);
    textEl.textContent += d;
    piStreamBox.scrollTop = piStreamBox.scrollHeight;
  } else if (evName === 'tool_start') {
    const card = document.createElement('div');
    card.className = 'pv-step-tool';
    const argsStr = JSON.stringify(payload.args || {}, null, 2);
    card.innerHTML = `<div class="pv-step-tool-title">⚙️ 调用工具: ${escapeHtml(payload.tool)}</div><pre>${escapeHtml(argsStr)}</pre>`;
    piStreamBox.insertBefore(card, textEl);
    activeToolEls.set(payload.id, card);
    piStreamBox.scrollTop = piStreamBox.scrollHeight;
  } else if (evName === 'tool_end') {
    const card = activeToolEls.get(payload.id);
    if (card) {
      if (payload.is_error) card.classList.add('err');
      const out = document.createElement('pre');
      out.style.marginTop = '4px';
      out.style.color = payload.is_error ? '#fca5a5' : '#86efac';
      out.textContent = (payload.is_error ? '错误: ' : '输出: ') + (payload.output || '(empty)');
      card.appendChild(out);
    }
    piStreamBox.scrollTop = piStreamBox.scrollHeight;
  } else if (evName === 'done') {
    const sec = payload.duration_ms ? `${(payload.duration_ms / 1000).toFixed(1)}s` : '';
    const icon = payload.status === 'stopped' ? '⏹️' : '✅';
    appendStreamLine('pv-step-done', `${icon} ${payload.status === 'stopped' ? '已停止' : '完成'} · ${sec} · 工具调用 ${payload.tool_count || 0} 次`);
    piStateBadge.textContent = payload.status === 'stopped' ? '已停止' : '完成';
    piStateBadge.className = payload.status === 'stopped' ? 'pv-badge' : 'pv-badge live';
  } else if (evName === 'error') {
    appendStreamLine('pv-step-err', `❌ ${payload.message || '未知错误'}`);
    piStateBadge.textContent = '出错';
    piStateBadge.className = 'pv-badge err';
  }
}

function appendStreamLine(cls, text) {
  const el = document.createElement('div');
  el.className = cls;
  el.textContent = text;
  piStreamBox.appendChild(el);
  piStreamBox.scrollTop = piStreamBox.scrollHeight;
  return el;
}

async function stopPiTask() {
  try {
    await fetch('/api/pi/stop', { method: 'POST' });
  } catch {}
  if (piAbortCtrl) {
    piAbortCtrl.abort();
  }
}

// ---- Events ----
btnStartVoice.addEventListener('click', startVoice);
btnForceListen.addEventListener('click', () => {
  manualForceListen = !manualForceListen;
  applyVoiceSilenceState();
  appendTranscript('sys', manualForceListen ? '已开启强制监听（模型暂停说话）' : '已恢复正常双工对话');
});
btnStopVoice.addEventListener('click', stopVoice);
btnClearLog.addEventListener('click', () => {
  conversation = [];
  lastUserUtterance = '';
  transcriptBox.innerHTML = '<div class="pv-empty">已清空对话记录。</div>';
});
btnSendDialogue.addEventListener('click', () => {
  const target = lastUserUtterance || inpCommand.value.trim() || recentContextText(4);
  if (!target) {
    appendTranscript('sys', '还没有可发送的对话内容，请先说话或在右侧输入指令。');
    return;
  }
  inpCommand.value = target;
  runPiTask(target, 'voice_manual');
});

btnRunPi.addEventListener('click', () => runPiTask(inpCommand.value, 'manual'));
btnStopPi.addEventListener('click', stopPiTask);
inpCommand.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    runPiTask(inpCommand.value, 'manual');
  }
});
btnRefreshHistory.addEventListener('click', refreshHistory);

chkAsr.addEventListener('change', () => {
  if (!voiceActive) return;
  if (chkAsr.checked) startAsr();
  else stopAsr();
});

document.querySelectorAll('.pv-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    const cmd = chip.getAttribute('data-cmd') || '';
    inpCommand.value = cmd;
    runPiTask(cmd, 'quick_chip');
  });
});

// ---- Init ----
refreshHealth();
refreshHistory();
setInterval(refreshHealth, 10000);
