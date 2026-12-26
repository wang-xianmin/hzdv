/**
 * AI 助手：顶栏入口 → 底部 agent → 紧凑对话窗口（含 Auto / LLM 选择，类似 Cursor）
 */
(function (global) {
  "use strict";

  var STORAGE_KEY = "hzdv_ai_assist_model";

  var PROMPTS_ZH = [
    "迪微是干什么的？",
    "迪微有什么产品？",
    "迪微能帮我进行系统集成吗？",
  ];
  var PROMPTS_EN = [
    "What does Diwei do?",
    "What products does Diwei offer?",
    "Can Diwei help with system integration?",
  ];

  /** id 会随请求传给后端；Auto 由服务端自行选模 */
  var BUILTIN_OPTIONS = [
    {
      id: "auto",
      label: "Auto",
      descZh: "按意图自动选梯队",
      descEn: "Routes by intent",
      tier: 0,
    },
  ];
  var MODEL_OPTIONS = BUILTIN_OPTIONS.slice();
  var registryModels = [];

  /** FIX11：与 index.html `ai-assist.js?v=` 同步，仅用于失败详情行 */
  var AI_ASSIST_UI_STAMP = "20261212fix11";

  /** 可调：聊天区 OCR/PDF 预览最多展示多少字符（只影响预览，不影响全量提取） */
  var OCR_PREVIEW_CHARS = 4500;
  /** 可调：预览里最多列多少行明细（图片 OCR） */
  var OCR_PREVIEW_LINES = 80;

  function getOcrSystemSettings() {
    return (
      (typeof window.getHzdvSystemSettings === "function" && window.getHzdvSystemSettings()) ||
      window.__HZDV_SYSTEM_SETTINGS ||
      null
    );
  }

  function syncOcrPreviewLimitsFromSystemSettings() {
    var s = getOcrSystemSettings();
    if (!s) return;
    var n = parseInt(s.ocrPreviewChars, 10);
    if (!isNaN(n) && n >= 500) OCR_PREVIEW_CHARS = n;
  }

  /** 1=聊天区显示 OCR 开发者预览；默认开 */
  function isOcrShowDevPreview() {
    var s = getOcrSystemSettings();
    if (!s || s.ocrShowDevPreview == null) return true;
    var n = parseInt(s.ocrShowDevPreview, 10);
    return n !== 0;
  }

  /** 1=OCR 随下一条消息送 LLM；默认开 */
  function isOcrSendToLlm() {
    var s = getOcrSystemSettings();
    if (!s || s.ocrSendToLlm == null) return true;
    var n = parseInt(s.ocrSendToLlm, 10);
    return n !== 0;
  }

  window.onHzdvSystemSettingsChange = function () {
    syncOcrPreviewLimitsFromSystemSettings();
    if (typeof refreshRouteLauncherHint === "function") {
      try {
        refreshRouteLauncherHint();
      } catch (eHint) {}
    }
  };
  syncOcrPreviewLimitsFromSystemSettings();

  /** 最近一次 OCR 结果，随下一条消息带给 /api/llm-chat 后清空 */
  var pendingOcr = null;
  /** 输入框附件：{ kind, name, file, previewUrl, ext } */
  var pendingAttachment = null;
  /**
   * R8 企业会话大表 / QA 附件：当前会话 id（服务端回填 conversation_id）。
   * 空串 = 尚未建立（服务端首轮自动建会话）。
   */
  var agentConversationId = "";
  /**
   * R8-MF2：非录制门槛账号发 qa scope 上传会被服务端 400 QA_SCOPE_EPHEMERAL_REJECTED。
   * 收到该错误后降级为「只发 chat scope」，本会话不再重试 qa scope（R37 行为变更观测点）。
   */
  var agentQaScopeBlocked = false;
  var ocrAbort = null;
  var asrAbort = null;
  var attachStrip = null;
  var lightboxEl = null;
  /** 麦克风录音状态：mode 0整段 / 1 VAD+SenseVoice / 2真流式 */
  var asrMic = {
    recording: false,
    stream: null,
    ctx: null,
    processor: null,
    source: null,
    chunks: [],
    sampleRate: 16000,
    btn: null,
    micMode: 1,
    /** VAD */
    vadMode: true,
    speechActive: false,
    silenceMs: 0,
    speechMs: 0,
    speechChunks: [],
    preroll: [],
    noiseEma: 0.008,
    seq: 0,
    nextApply: 1,
    pendingText: {},
    inFlight: 0,
    statusMsgIdx: null,
    /** 真流式 */
    streamSessionId: null,
    streamBusy: false,
    streamQueue: [],
    streamCommitted: [],
    streamPartial: "",
    inputPrefix: "",
    streamSendTimer: null,
    streamBuf: [],
  };

  var ASR_VAD = {
    /** 静音多久判定一句结束 */
    silenceCutMs: 700,
    /** 最短一句，过短丢弃 */
    minSpeechMs: 350,
    /** 强制切段，防止一句过长 */
    maxSpeechMs: 12000,
    /** 句首预留 */
    prerollMs: 280,
    /** 绝对能量下限（配合噪声底） */
    minSpeechRms: 0.012,
    /** 相对噪声倍数 */
    speechFactor: 2.6,
  };

  /** 0整段 / 1 VAD断句离线 / 2真流式（互斥） */
  function getAsrMicMode() {
    var s =
      (typeof window.getHzdvSystemSettings === "function" && window.getHzdvSystemSettings()) ||
      window.__HZDV_SYSTEM_SETTINGS ||
      null;
    if (s && s.asrMicMode != null) {
      var n = parseInt(s.asrMicMode, 10);
      if (n === 0 || n === 1 || n === 2) return n;
    }
    // 兼容旧 asrVadLive
    if (s && (s.asrVadLive === 0 || s.asrVadLive === "0" || s.asrVadLive === false)) {
      return 0;
    }
    return 1;
  }

  function isAsrVadLiveEnabled() {
    return getAsrMicMode() === 1;
  }

  /** 排版硬校验原因码 → 文案 */
  var LAYOUT_REASONS = {
    multi_column: ["多栏排版", "multi-column"],
    table_like: ["表格/表单结构", "table-like"],
    low_confidence: ["识别置信度低", "low confidence"],
    severe_skew: ["严重倾斜", "severely skewed"],
    skewed: ["轻微倾斜", "slightly skewed"],
    mixed_font_size: ["字号混杂", "mixed font sizes"],
    dense_text: ["文本超密", "dense text"],
    sparse_text: ["文字稀疏", "sparse text"],
    no_text: ["未识别到文字", "no text found"],
    no_box: ["无有效文本框", "no valid boxes"],
  };

  function layoutReasonText(codes, en) {
    return (codes || [])
      .map(function (c) {
        var pair = LAYOUT_REASONS[c];
        return pair ? (en ? pair[1] : pair[0]) : c;
      })
      .join(en ? ", " : "、");
  }

  function isAudioFile(file) {
    if (!file) return false;
    if (file.type && file.type.indexOf("audio/") === 0) return true;
    return /\.(wav|mp3|ogg|flac|m4a|webm|aac)$/i.test(String(file.name || ""));
  }

  function encodeWavMono(floatSamples, sampleRate) {
    var n = floatSamples.length;
    var buffer = new ArrayBuffer(44 + n * 2);
    var view = new DataView(buffer);
    function writeStr(offset, str) {
      for (var i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    }
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + n * 2, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, n * 2, true);
    var offset = 44;
    for (var i = 0; i < n; i++) {
      var s = Math.max(-1, Math.min(1, floatSamples[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
    return new Blob([buffer], { type: "audio/wav" });
  }

  function setMicRecordingUi(on) {
    var btn = asrMic.btn || document.getElementById("aiAssistMic");
    if (!btn) return;
    btn.classList.toggle("is-recording", !!on);
    btn.setAttribute("aria-pressed", on ? "true" : "false");
    var mode = asrMic.micMode;
    btn.setAttribute(
      "aria-label",
      on ? t("停止录音", "Stop recording") : t("语音", "Voice")
    );
    if (on) {
      if (mode === 2) {
        btn.title = t("真流式识别中，点击结束", "Streaming ASR; click to stop");
      } else if (mode === 1) {
        btn.title = t("点击结束（停顿会自动上屏）", "Click to stop (auto-transcribe on pause)");
      } else {
        btn.title = t("点击结束并识别", "Click to stop and transcribe");
      }
    } else {
      btn.title = t("语音", "Voice");
    }
  }

  function stopMicCapture() {
    try {
      if (asrMic.processor) {
        asrMic.processor.disconnect();
        asrMic.processor.onaudioprocess = null;
      }
    } catch (e1) {}
    try {
      if (asrMic.source) asrMic.source.disconnect();
    } catch (e2) {}
    try {
      if (asrMic.ctx && asrMic.ctx.state !== "closed") asrMic.ctx.close();
    } catch (e3) {}
    try {
      if (asrMic.stream) {
        asrMic.stream.getTracks().forEach(function (tr) {
          tr.stop();
        });
      }
    } catch (e4) {}
    asrMic.processor = null;
    asrMic.source = null;
    asrMic.ctx = null;
    asrMic.stream = null;
    asrMic.recording = false;
    asrMic.speechActive = false;
    asrMic.silenceMs = 0;
    asrMic.speechMs = 0;
    asrMic.speechChunks = [];
    asrMic.preroll = [];
    asrMic.chunks = [];
    asrMic.streamSessionId = null;
    asrMic.streamBusy = false;
    asrMic.streamQueue = [];
    asrMic.streamCommitted = [];
    asrMic.streamPartial = "";
    asrMic.inputPrefix = "";
    asrMic.streamBuf = [];
    if (asrMic.streamSendTimer) {
      clearInterval(asrMic.streamSendTimer);
      asrMic.streamSendTimer = null;
    }
    setMicRecordingUi(false);
  }

  function mergeFloatChunks(chunks) {
    var total = 0;
    for (var i = 0; i < chunks.length; i++) total += chunks[i].length;
    var out = new Float32Array(total);
    var off = 0;
    for (var j = 0; j < chunks.length; j++) {
      out.set(chunks[j], off);
      off += chunks[j].length;
    }
    return out;
  }

  function frameRms(samples) {
    if (!samples || !samples.length) return 0;
    var sum = 0;
    for (var i = 0; i < samples.length; i++) {
      var v = samples[i];
      sum += v * v;
    }
    return Math.sqrt(sum / samples.length);
  }

  function asrReportText(data, en) {
    var text = String((data && data.text) || "").trim();
    var head = en
      ? "[Sherpa-onnx / SenseVoice]"
      : "【Sherpa-onnx / SenseVoice】";
    if (!text) {
      return head + (en ? "\n(no speech recognized)" : "\n（未识别到语音）");
    }
    return head + "\n" + text;
  }

  function applyAsrTextToInput(text) {
    if (!inputEl) return;
    var t0 = String(text || "").trim();
    if (!t0) return;
    var cur = String(inputEl.value || "").trim();
    inputEl.value = cur ? cur + " " + t0 : t0;
    try {
      inputEl.focus();
    } catch (e) {}
    syncSendState();
  }

  function setAsrLiveStatus(text) {
    var msg = String(text || "").trim();
    if (!msg) return;
    // 复用同一条助手提示，避免刷屏（messages / renderThread 在同 IIFE 内）
    try {
      if (
        asrMic.statusMsgIdx != null &&
        messages[asrMic.statusMsgIdx] &&
        messages[asrMic.statusMsgIdx].__asrLive
      ) {
        messages[asrMic.statusMsgIdx].text = msg;
        renderThread();
        return;
      }
      messages.push({
        role: "assistant",
        text: msg,
        model: selectedModelId,
        __asrLive: true,
      });
      asrMic.statusMsgIdx = messages.length - 1;
      renderThread();
    } catch (e) {
      try {
        appendAssistant(msg);
      } catch (e2) {}
    }
  }

  function flushOrderedAsrText() {
    while (asrMic.pendingText[asrMic.nextApply] != null) {
      var piece = asrMic.pendingText[asrMic.nextApply];
      delete asrMic.pendingText[asrMic.nextApply];
      asrMic.nextApply += 1;
      if (piece) applyAsrTextToInput(piece);
    }
  }

  function float32ToBase64(samples) {
    var buf = samples.buffer.slice(
      samples.byteOffset,
      samples.byteOffset + samples.byteLength
    );
    var bytes = new Uint8Array(buf);
    var bin = "";
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(
        null,
        bytes.subarray(i, Math.min(i + chunk, bytes.length))
      );
    }
    return btoa(bin);
  }

  function resampleLinear(samples, fromSr, toSr) {
    if (fromSr === toSr) return samples;
    var n = Math.max(1, Math.round((samples.length * toSr) / fromSr));
    var out = new Float32Array(n);
    for (var i = 0; i < n; i++) {
      var x = (i * (samples.length - 1)) / Math.max(1, n - 1);
      var i0 = Math.floor(x);
      var i1 = Math.min(samples.length - 1, i0 + 1);
      var t = x - i0;
      out[i] = samples[i0] * (1 - t) + samples[i1] * t;
    }
    return out;
  }

  function paintStreamInput() {
    if (!inputEl) return;
    var prefix = asrMic.inputPrefix || "";
    var parts = (asrMic.streamCommitted || []).filter(Boolean);
    if (asrMic.streamPartial) parts = parts.concat([asrMic.streamPartial]);
    var body = parts.join(" ").trim();
    if (prefix && body) inputEl.value = prefix + " " + body;
    else inputEl.value = prefix || body || "";
    syncSendState();
  }

  function postAsrStream(body) {
    return fetch("/api/asr", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify(body),
    }).then(function (res) {
      return res.json().then(function (data) {
        return { ok: res.ok, data: data || {} };
      });
    });
  }

  function drainStreamQueue() {
    if (asrMic.streamBusy) return;
    if (!asrMic.streamQueue.length) return;
    asrMic.streamBusy = true;
    var job = asrMic.streamQueue.shift();
    postAsrStream(job.body)
      .then(function (pack) {
        asrMic.streamBusy = false;
        if (job.onDone) job.onDone(pack);
        drainStreamQueue();
      })
      .catch(function (err) {
        asrMic.streamBusy = false;
        if (job.onDone) job.onDone({ ok: false, data: { error: String(err) } });
        drainStreamQueue();
      });
  }

  function enqueueStream(body, onDone) {
    asrMic.streamQueue.push({ body: body, onDone: onDone });
    drainStreamQueue();
  }

  function flushStreamAudioBuf(force) {
    if (asrMic.micMode !== 2) return;
    if (!force && !asrMic.recording) return;
    if (!asrMic.streamSessionId) return;
    if (!asrMic.streamBuf.length) return;
    var samples = mergeFloatChunks(asrMic.streamBuf);
    asrMic.streamBuf = [];
    if (!samples.length) return;
    var pcm16k = resampleLinear(samples, asrMic.sampleRate || 48000, 16000);
    enqueueStream(
      {
        action: "audio",
        sessionId: asrMic.streamSessionId,
        pcm: float32ToBase64(pcm16k),
        sampleRate: 16000,
        dtype: "float32",
      },
      function (pack) {
        if (!pack || !pack.ok || pack.data.success === false) {
          setAsrLiveStatus(
            t("真流式识别失败：", "Streaming ASR failed: ") +
              ((pack && pack.data && (pack.data.error || pack.data.detail)) ||
                "unknown")
          );
          return;
        }
        var d = pack.data;
        if (Array.isArray(d.committed)) asrMic.streamCommitted = d.committed.slice();
        if (d.final) {
          asrMic.streamPartial = "";
        } else {
          asrMic.streamPartial = String(d.partial || "").trim();
        }
        paintStreamInput();
      }
    );
  }

  function startStreamingSession(done) {
    postAsrStream({ action: "start" })
      .then(function (pack) {
        if (!pack.ok || pack.data.success === false || !pack.data.sessionId) {
          done(
            new Error(
              (pack.data && (pack.data.error || pack.data.detail)) ||
                "无法启动真流式会话"
            )
          );
          return;
        }
        asrMic.streamSessionId = pack.data.sessionId;
        asrMic.streamCommitted = [];
        asrMic.streamPartial = "";
        done(null);
      })
      .catch(function (err) {
        done(err);
      });
  }

  function endStreamingSession(cb) {
    flushStreamAudioBuf(true);
    var sid = asrMic.streamSessionId;
    if (!sid) {
      if (cb) cb();
      return;
    }
    function tryEnd() {
      if (asrMic.streamBusy || asrMic.streamQueue.length) {
        setTimeout(tryEnd, 80);
        return;
      }
      enqueueStream({ action: "end", sessionId: sid }, function (pack) {
        asrMic.streamSessionId = null;
        if (pack && pack.ok && pack.data) {
          if (Array.isArray(pack.data.committed)) {
            asrMic.streamCommitted = pack.data.committed.slice();
          }
          asrMic.streamPartial = "";
          paintStreamInput();
        }
        if (cb) cb();
      });
    }
    tryEnd();
  }

  function runAsrBlob(blob, filename, opts) {
    opts = opts || {};
    if (!blob) return Promise.resolve(null);
    var live = !!opts.live;
    var seq = opts.seq || 0;
    if (!live) {
      if (asrAbort) {
        try {
          asrAbort.abort();
        } catch (e) {}
      }
      asrAbort = typeof AbortController !== "undefined" ? new AbortController() : null;
    }
    var fd = new FormData();
    fd.append("file", blob, filename || "speech.wav");
    if (!live) {
      appendAssistant(t("正在识别语音…", "Transcribing speech…"));
    } else {
      asrMic.inFlight += 1;
      setAsrLiveStatus(
        t(
          "正在听… 已断句识别中（" + asrMic.inFlight + "）",
          "Listening… transcribing segment (" + asrMic.inFlight + ")"
        )
      );
    }
    var ctrl = live
      ? typeof AbortController !== "undefined"
        ? new AbortController()
        : null
      : asrAbort;
    return fetch("/api/asr", {
      method: "POST",
      body: fd,
      signal: ctrl ? ctrl.signal : undefined,
    })
      .then(function (res) {
        return res.json().then(function (data) {
          return { ok: res.ok, data: data };
        });
      })
      .then(function (pack) {
        var data = pack.data || {};
        if (!pack.ok || data.success === false) {
          if (live) {
            setAsrLiveStatus(
              t("语音识别失败：", "Speech recognition failed: ") +
                (data.error || data.detail || "unknown")
            );
          } else {
            appendAssistant(
              t("语音识别失败：", "Speech recognition failed: ") +
                (data.error || data.detail || "unknown")
            );
          }
          return null;
        }
        var text = String(data.text || "").trim();
        if (live) {
          asrMic.pendingText[seq] = text;
          flushOrderedAsrText();
          return text;
        }
        var en = currentLang() === "en";
        appendAssistant(asrReportText(data, en), {
          modelBadge: "Sherpa-onnx",
          modelNote: en
            ? "Text filled into the input box."
            : "已填入输入框，可继续编辑后发送。",
          mono: true,
        });
        applyAsrTextToInput(text);
        return text;
      })
      .catch(function (err) {
        if (err && err.name === "AbortError") return null;
        var msg =
          t("语音识别网络异常：", "Speech recognition network error: ") +
          String((err && err.message) || err || "");
        if (live) setAsrLiveStatus(msg);
        else appendAssistant(msg);
        return null;
      })
      .then(function (text) {
        if (live) {
          asrMic.inFlight = Math.max(0, asrMic.inFlight - 1);
          if (asrMic.recording) {
            setAsrLiveStatus(
              asrMic.inFlight > 0
                ? t(
                    "正在听… 已断句识别中（" + asrMic.inFlight + "）",
                    "Listening… transcribing segment (" + asrMic.inFlight + ")"
                  )
                : t(
                    "正在听… 停顿后自动上屏，再点麦克风结束",
                    "Listening… auto-fill on pause; click mic to stop"
                  )
            );
          } else if (asrMic.inFlight === 0) {
            setAsrLiveStatus(
              t("录音结束，识别结果已写入输入框", "Recording ended; text is in the input")
            );
          }
        }
        return text;
      });
  }

  function emitVadSegment(force) {
    var chunks = asrMic.speechChunks;
    asrMic.speechChunks = [];
    asrMic.speechActive = false;
    asrMic.silenceMs = 0;
    asrMic.speechMs = 0;
    if (!chunks || !chunks.length) return;
    var sr = asrMic.sampleRate || 48000;
    var samples = mergeFloatChunks(chunks);
    var minSamples = Math.floor((sr * ASR_VAD.minSpeechMs) / 1000);
    if (!force && samples.length < minSamples) return;
    if (samples.length < Math.floor(sr * 0.12)) return;
    asrMic.seq += 1;
    var seq = asrMic.seq;
    var blob = encodeWavMono(samples, sr);
    runAsrBlob(blob, "vad-" + seq + "-" + Date.now() + ".wav", {
      live: true,
      seq: seq,
    });
  }

  function onVadAudioFrame(input) {
    if (!asrMic.recording || !asrMic.vadMode) return;
    var sr = asrMic.sampleRate || 48000;
    var frame = new Float32Array(input);
    var ms = (frame.length / sr) * 1000;
    var rms = frameRms(frame);
    var thr = Math.max(ASR_VAD.minSpeechRms, asrMic.noiseEma * ASR_VAD.speechFactor);
    var isSpeech = rms >= thr;

    if (!isSpeech) {
      // 更新噪声底（仅在非语音时）
      asrMic.noiseEma = asrMic.noiseEma * 0.95 + rms * 0.05;
      // 预留句首
      asrMic.preroll.push(frame);
      var prerollMax = Math.max(1, Math.ceil((ASR_VAD.prerollMs / 1000) * sr / frame.length));
      while (asrMic.preroll.length > prerollMax) asrMic.preroll.shift();
    }

    if (!asrMic.speechActive) {
      if (isSpeech) {
        asrMic.speechActive = true;
        asrMic.silenceMs = 0;
        asrMic.speechMs = 0;
        asrMic.speechChunks = asrMic.preroll.slice();
        asrMic.preroll = [];
        asrMic.speechChunks.push(frame);
        asrMic.speechMs += ms;
      }
      return;
    }

    asrMic.speechChunks.push(frame);
    if (isSpeech) {
      asrMic.silenceMs = 0;
      asrMic.speechMs += ms;
    } else {
      asrMic.silenceMs += ms;
      asrMic.speechMs += ms;
    }

    if (asrMic.silenceMs >= ASR_VAD.silenceCutMs) {
      emitVadSegment(false);
      return;
    }
    if (asrMic.speechMs >= ASR_VAD.maxSpeechMs) {
      emitVadSegment(true);
    }
  }

  function startMicRecording() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      appendAssistant(
        t(
          "当前浏览器不支持麦克风录音。",
          "This browser does not support microphone recording."
        )
      );
      return;
    }
    var mode = getAsrMicMode();
    asrMic.micMode = mode;
    asrMic.vadMode = mode === 1;

    function beginCapture() {
      navigator.mediaDevices
        .getUserMedia({ audio: true })
        .then(function (stream) {
          var Ctx = window.AudioContext || window.webkitAudioContext;
          if (!Ctx) {
            stream.getTracks().forEach(function (tr) {
              tr.stop();
            });
            appendAssistant(
              t("当前浏览器不支持 AudioContext。", "AudioContext is not supported.")
            );
            return;
          }
          var ctx = new Ctx();
          var source = ctx.createMediaStreamSource(stream);
          var processor = ctx.createScriptProcessor(4096, 1, 1);
          asrMic.stream = stream;
          asrMic.ctx = ctx;
          asrMic.source = source;
          asrMic.processor = processor;
          asrMic.chunks = [];
          asrMic.sampleRate = ctx.sampleRate || 48000;
          asrMic.speechActive = false;
          asrMic.silenceMs = 0;
          asrMic.speechMs = 0;
          asrMic.speechChunks = [];
          asrMic.preroll = [];
          asrMic.noiseEma = 0.008;
          asrMic.seq = 0;
          asrMic.nextApply = 1;
          asrMic.pendingText = {};
          asrMic.inFlight = 0;
          asrMic.statusMsgIdx = null;
          asrMic.streamBuf = [];
          asrMic.inputPrefix = inputEl ? String(inputEl.value || "").trim() : "";
          asrMic.recording = true;
          setMicRecordingUi(true);
          if (mode === 2) {
            setAsrLiveStatus(
              t(
                "SenseVoice 流式识别中… 边说边上屏，再点麦克风结束",
                "SenseVoice streaming… text appears live; click mic to stop"
              )
            );
            asrMic.streamSendTimer = setInterval(flushStreamAudioBuf, 280);
          } else if (mode === 1) {
            setAsrLiveStatus(
              t(
                "正在听… 停顿后自动上屏，再点麦克风结束",
                "Listening… auto-fill on pause; click mic to stop"
              )
            );
          }
          processor.onaudioprocess = function (ev) {
            if (!asrMic.recording) return;
            var input = ev.inputBuffer.getChannelData(0);
            if (asrMic.micMode === 2) {
              asrMic.streamBuf.push(new Float32Array(input));
            } else if (asrMic.vadMode) {
              onVadAudioFrame(input);
            } else {
              asrMic.chunks.push(new Float32Array(input));
            }
          };
          var mute = ctx.createGain();
          mute.gain.value = 0;
          source.connect(processor);
          processor.connect(mute);
          mute.connect(ctx.destination);
        })
        .catch(function (err) {
          appendAssistant(
            t("无法打开麦克风：", "Cannot open microphone: ") +
              String((err && err.message) || err || "")
          );
        });
    }

    if (mode === 2) {
      startStreamingSession(function (err) {
        if (err) {
          appendAssistant(
            t("无法启动真流式：", "Cannot start streaming ASR: ") +
              String((err && err.message) || err || "") +
              t(
                "（请确认 VPS 已 ./download_models.sh streaming 并重启容器）",
                " (ensure VPS ran download_models.sh streaming and restarted)"
              )
          );
          return;
        }
        beginCapture();
      });
      return;
    }
    beginCapture();
  }

  function finishMicRecording() {
    if (!asrMic.recording) return;
    var mode = asrMic.micMode;

    if (mode === 2) {
      asrMic.recording = false;
      setMicRecordingUi(false);
      if (asrMic.streamSendTimer) {
        clearInterval(asrMic.streamSendTimer);
        asrMic.streamSendTimer = null;
      }
      // 先停采集，再冲刷流式会话（保留 sessionId）
      try {
        if (asrMic.processor) {
          asrMic.processor.disconnect();
          asrMic.processor.onaudioprocess = null;
        }
      } catch (e1) {}
      try {
        if (asrMic.source) asrMic.source.disconnect();
      } catch (e2) {}
      try {
        if (asrMic.ctx && asrMic.ctx.state !== "closed") asrMic.ctx.close();
      } catch (e3) {}
      try {
        if (asrMic.stream) {
          asrMic.stream.getTracks().forEach(function (tr) {
            tr.stop();
          });
        }
      } catch (e4) {}
      asrMic.processor = null;
      asrMic.source = null;
      asrMic.ctx = null;
      asrMic.stream = null;
      endStreamingSession(function () {
        setAsrLiveStatus(
          t(
            "真流式结束，文字已写入输入框",
            "Streaming ended; text is in the input"
          )
        );
      });
      return;
    }

    if (mode === 1) {
      if (asrMic.speechActive) emitVadSegment(true);
      stopMicCapture();
      if (asrMic.inFlight === 0 && asrMic.seq === 0) {
        setAsrLiveStatus(t("没有录到有效语音。", "No speech captured."));
      } else if (asrMic.inFlight === 0) {
        setAsrLiveStatus(
          t("录音结束，识别结果已写入输入框", "Recording ended; text is in the input")
        );
      }
      return;
    }

    var chunks = asrMic.chunks.slice();
    var sr = asrMic.sampleRate || 48000;
    stopMicCapture();
    if (!chunks.length) {
      appendAssistant(t("没有录到声音。", "No audio captured."));
      return;
    }
    var samples = mergeFloatChunks(chunks);
    if (samples.length < sr * 0.2) {
      appendAssistant(
        t("录音太短，请再说久一点。", "Recording too short. Please speak longer.")
      );
      return;
    }
    var blob = encodeWavMono(samples, sr);
    runAsrBlob(blob, "mic-" + Date.now() + ".wav");
  }

  function toggleMicRecording() {
    if (asrMic.recording) finishMicRecording();
    else startMicRecording();
  }

  function isImageFile(file) {
    if (!file) return false;
    if (file.type && file.type.indexOf("image/") === 0) return true;
    var n = String(file.name || "").toLowerCase();
    return /\.(png|jpe?g|webp|bmp|gif|heic|heif)$/.test(n);
  }

  function isPdfFile(file) {
    if (!file) return false;
    if (file.type === "application/pdf") return true;
    return /\.pdf$/i.test(String(file.name || ""));
  }

  function fileExt(name) {
    var m = String(name || "").match(/\.([a-z0-9]+)$/i);
    return m ? m[1].toUpperCase() : "FILE";
  }

  function fileBaseName(name) {
    var n = String(name || "file");
    return n.replace(/\.[^.]+$/, "") || n;
  }

  function escapeChipText(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function closeLightbox() {
    if (!lightboxEl) return;
    lightboxEl.hidden = true;
    var img = lightboxEl.querySelector("#aiAssistLightboxImg");
    if (img) img.removeAttribute("src");
  }

  function openLightbox(url) {
    if (!lightboxEl || !url) return;
    var img = lightboxEl.querySelector("#aiAssistLightboxImg");
    if (img) img.src = url;
    lightboxEl.hidden = false;
  }

  function clearAttachment(opts) {
    opts = opts || {};
    if (ocrAbort) {
      try {
        ocrAbort.abort();
      } catch (e) {}
      ocrAbort = null;
    }
    if (pendingAttachment && pendingAttachment.previewUrl) {
      try {
        URL.revokeObjectURL(pendingAttachment.previewUrl);
      } catch (e2) {}
    }
    pendingAttachment = null;
    if (!opts.keepOcr) pendingOcr = null;
    closeLightbox();
    renderAttachment();
    syncSendState();
  }

  function renderAttachment() {
    if (!attachStrip) return;
    attachStrip.innerHTML = "";
    if (!pendingAttachment) {
      attachStrip.hidden = true;
      return;
    }
    attachStrip.hidden = false;
    var a = pendingAttachment;
    var chip = document.createElement("div");
    chip.className =
      "ai-assist__attach-chip" + (a.kind === "image" ? " is-image" : " is-file");
    if (a.kind === "image" && a.previewUrl) {
      chip.innerHTML =
        '<button type="button" class="ai-assist__attach-preview" data-act="preview" aria-label="' +
        t("放大预览", "Enlarge preview") +
        '">' +
        '<img src="' +
        a.previewUrl +
        '" alt="" />' +
        "</button>";
    } else {
      chip.innerHTML =
        '<div class="ai-assist__attach-file" aria-hidden="true">' +
        '<span class="ai-assist__attach-ext">' +
        (a.ext || "FILE") +
        "</span>" +
        '<span class="ai-assist__attach-name">' +
        escapeChipText(a.baseName || a.name) +
        "</span>" +
        "</div>";
    }
    chip.innerHTML +=
      '<button type="button" class="ai-assist__attach-remove" data-act="remove" aria-label="' +
      t("取消附件", "Remove attachment") +
      '">&times;</button>';
    chip.title =
      a.kind === "image"
        ? t("点击放大预览", "Click to enlarge")
        : a.name || a.ext || "";
    chip.addEventListener("click", function (e) {
      var btn = e.target.closest("[data-act]");
      var act = btn ? btn.getAttribute("data-act") : "";
      if (act === "remove") {
        e.preventDefault();
        e.stopPropagation();
        clearAttachment();
        return;
      }
      if (a.kind === "image" && (act === "preview" || !btn)) {
        openLightbox(a.previewUrl);
      }
    });
    attachStrip.appendChild(chip);
    var isPdf = a.kind === "pdf";
    if (a.ocrStatus === "running") {
      var tip = document.createElement("span");
      tip.className = "ai-assist__attach-tip";
      tip.textContent = isPdf
        ? t("PDF 提取中…", "Extracting PDF…")
        : t("OCR 识别中…", "OCR running…");
      attachStrip.appendChild(tip);
    } else if (a.ocrStatus === "done") {
      var tip2 = document.createElement("span");
      tip2.className = "ai-assist__attach-tip";
      tip2.textContent = isPdf
        ? t("PDF 已提取，下一条将送 LLM", "PDF extracted — next message → LLM")
        : t("OCR 已完成，下一条将送 LLM", "OCR done — next message → LLM");
      attachStrip.appendChild(tip2);
    } else if (a.ocrStatus === "fail") {
      var tip3 = document.createElement("span");
      tip3.className = "ai-assist__attach-tip is-error";
      tip3.textContent = isPdf
        ? t("PDF 提取失败", "PDF extract failed")
        : t("OCR 失败", "OCR failed");
      attachStrip.appendChild(tip3);
    }
  }

  function stageAttachment(file) {
    if (!file) return;
    ensureDom();
    if (!opened) openChat();
    clearAttachment();

    if (isAudioFile(file)) {
      runAsrBlob(file, file.name || "audio.wav");
      return;
    }

    var kind = isImageFile(file) ? "image" : isPdfFile(file) ? "pdf" : "other";
    var previewUrl = kind === "image" ? URL.createObjectURL(file) : "";
    pendingAttachment = {
      kind: kind,
      name: file.name || (kind === "pdf" ? "document.pdf" : "file"),
      baseName: fileBaseName(file.name || (kind === "pdf" ? "document" : "file")),
      ext: kind === "pdf" ? "PDF" : fileExt(file.name),
      file: file,
      previewUrl: previewUrl,
      ocrStatus: kind === "image" || kind === "pdf" ? "running" : "",
    };
    renderAttachment();
    syncSendState();
    if (kind === "image" || kind === "pdf") runOcrFile(file);
  }

  /** 明细报告：图片走 RapidOCR；PDF 走 pypdf 文本提取 */
  function ocrReportText(data, en) {
    var isPdf = data.source === "pdf" || (data.page_count != null && !data.image);
    var lines = Array.isArray(data.lines) ? data.lines : [];
    var lay = data.layout || {};
    var m = lay.metrics || {};
    var img = data.image || {};
    var out = [];
    out.push(
      isPdf
        ? en
          ? "[PDF text extract · pypdf]"
          : "【PDF 文本提取 · pypdf】"
        : en
          ? "[RapidOCR + ONNX Runtime]"
          : "【RapidOCR + ONNX Runtime】"
    );

    if (isPdf) {
      out.push(
        (en ? "pages " : "页数 ") +
          (data.page_count != null ? data.page_count : "?") +
          " · " +
          (en ? "chars " : "字符 ") +
          (m.char_count != null ? m.char_count : String(data.text || "").length) +
          " · " +
          (en ? "lines " : "行数 ") +
          (data.line_count || 0) +
          (data.table_count != null
            ? " · " + (en ? "tables " : "表格 ") + data.table_count
            : "") +
          (data.engine ? " · engine " + data.engine : "")
      );
    } else {
      var elapse = Array.isArray(data.elapse)
        ? data.elapse
            .map(function (x) {
              return typeof x === "number" ? Math.round(x * 1000) + "ms" : String(x);
            })
            .join(" / ")
        : "";
      out.push(
        (en ? "image " : "图片 ") +
          (img.width || "?") +
          "×" +
          (img.height || "?") +
          " · " +
          (en ? "lines " : "行数 ") +
          (data.line_count || 0) +
          (m.mean_score != null
            ? " · " + (en ? "avg conf " : "平均置信 ") + m.mean_score
            : "") +
          (elapse ? " · det/cls/rec " + elapse : "")
      );
    }

    out.push(
      (en ? "layout: " : "排版硬校验：") +
        (lay.complex ? (en ? "COMPLEX" : "复杂") : en ? "simple" : "简单") +
        " · " +
        (en ? "suggested tier " : "建议梯队 ") +
        (lay.suggested_tier || "?") +
        ((lay.reasons || []).length
          ? " · " + layoutReasonText(lay.reasons, en)
          : "")
    );

    if (!isPdf) {
      out.push(
        (en ? "metrics: columns " : "指标：栏数 ") +
          (m.columns != null ? m.columns : "?") +
          (en ? ", side-by-side " : "，左右并排比 ") +
          (m.side_by_side_ratio != null ? m.side_by_side_ratio : "?") +
          (en ? ", skew " : "，倾斜 ") +
          (m.mean_skew_deg != null ? m.mean_skew_deg + "°" : "?") +
          (en ? ", height CV " : "，字高变异 ") +
          (m.height_cv != null ? m.height_cv : "?") +
          (en ? ", coverage " : "，文字覆盖 ") +
          (m.text_coverage != null ? m.text_coverage : "?")
      );
    }

    if (!String(data.text || "").trim()) {
      out.push(
        isPdf
          ? en
            ? "\nNo extractable text (likely a scanned PDF)."
            : "\n未提取到文字（多半是扫描件 PDF）。"
          : en
            ? "\nNo text recognized."
            : "\n未识别到文字。"
      );
      return out.join("\n");
    }

    if (isPdf) {
      out.push(en ? "\nExtracted text (preview):" : "\n提取文本（预览）：");
      out.push(
        en
          ? "(Tables: merged cells expanded; multi-line cells joined. Flat LLM form under [表格·扁平·供LLM].)"
          : "（表格已展开合并单元格、拼接格内多行；扁平版见 [表格·扁平·供LLM]）"
      );
      out.push(String(data.text).slice(0, OCR_PREVIEW_CHARS));
      if (String(data.text).length > OCR_PREVIEW_CHARS) {
        out.push(en ? "\n… truncated" : "\n… 已截断");
      }
      return out.join("\n");
    }

    var llmText = String(data.text_llm || data.text || "").trim();
    out.push(en ? "\nText for LLM:" : "\n送模文本：");
    out.push(llmText.slice(0, OCR_PREVIEW_CHARS));
    if (llmText.length > OCR_PREVIEW_CHARS) {
      out.push(en ? "\n… truncated" : "\n… 已截断");
    }

    out.push(en ? "\nLines (debug · conf · box):" : "\n逐行明细（调试 · 置信 · 坐标）：");
    lines.slice(0, OCR_PREVIEW_LINES).forEach(function (ln, i) {
      var box = ln.box || [];
      var xs = box.map(function (p) {
        return Math.round(Number(p[0]) || 0);
      });
      var ys = box.map(function (p) {
        return Math.round(Number(p[1]) || 0);
      });
      var rect = xs.length
        ? "[" +
          Math.min.apply(null, xs) +
          "," +
          Math.min.apply(null, ys) +
          " → " +
          Math.max.apply(null, xs) +
          "," +
          Math.max.apply(null, ys) +
          "]"
        : "";
      out.push(
        String(i + 1) +
          ". " +
          String(ln.text || "") +
          "  ·  " +
          (ln.score != null ? Number(ln.score).toFixed(3) : "?") +
          "  ·  " +
          rect
      );
    });
    if (lines.length > OCR_PREVIEW_LINES) {
      out.push(
        en
          ? "… " + (lines.length - OCR_PREVIEW_LINES) + " more lines"
          : "… 另有 " + (lines.length - OCR_PREVIEW_LINES) + " 行"
      );
    }
    return out.join("\n");
  }

  function ocrRoutingNote(data, en) {
    var lay = data.layout || {};
    var isPdf = data.source === "pdf";
    var visionPages = (lay.vision_pages || []).slice();
    if (!visionPages.length && Array.isArray(data.pages)) {
      data.pages.forEach(function (p) {
        if (p && p.image_base64) visionPages.push(p.page);
      });
    }
    var hasText = !!String(data.text_llm || data.text || "").trim();
    var hasVision = visionPages.length > 0;
    if (!hasText && !hasVision) {
      return isPdf
        ? en
          ? "No extractable text and no page render. Not ready for LLM."
          : "未提取到文字且未能渲图。尚不能送 LLM。"
        : en
          ? "No text recognized. Not ready for LLM."
          : "未识别到文字。尚不能送 LLM。";
    }
    var floor =
      " tier" +
      (lay.suggested_tier || "?") +
      ((lay.reasons || []).length ? " (" + (lay.reasons || []).join(", ") + ")" : "");
    var floorZh =
      " tier" +
      (lay.suggested_tier || "?") +
      ((lay.reasons || []).length ? "（" + (lay.reasons || []).join("、") + "）" : "");
    if (isPdf) {
      return en
        ? "PDF extracted — simple pages as text, complex pages as full-page images. " +
            "Next message: doc + your question → intent classifier (tier2 / tier3, vision optional)." +
            (hasVision ? " Rendered pages: " + visionPages.join(", ") + "." : "")
        : "PDF 已提取——简单页文本，复杂页整页渲图。" +
            " 下一条：文档+你的问题 → 意图分类（可走第 2 梯队，或无视觉的第 3 梯队）。" +
            (hasVision ? " 已渲图页：" + visionPages.join("、") + "。" : "");
    }
    return en
      ? "Image OCR ready for next message. Floor:" + floor
      : "图片 OCR 已就绪，下一条消息会送 LLM。建议下限：" + floorZh;
  }

  function runOcrFile(file) {
    if (!file) return;
    if (ocrAbort) {
      try {
        ocrAbort.abort();
      } catch (e) {}
    }
    ocrAbort = typeof AbortController !== "undefined" ? new AbortController() : null;
    var fd = new FormData();
    fd.append("file", file, file.name || "upload.jpg");
    fetch("/api/ocr", {
      method: "POST",
      body: fd,
      signal: ocrAbort ? ocrAbort.signal : undefined,
    })
      .then(function (res) {
        return res.json().then(function (data) {
          return { ok: res.ok, data: data };
        });
      })
      .then(function (pack) {
        if (
          !pendingAttachment ||
          !pendingAttachment.file ||
          pendingAttachment.file !== file
        ) {
          return;
        }
        var data = pack.data || {};
        if (!pack.ok || data.success === false) {
          pendingAttachment.ocrStatus = "fail";
          renderAttachment();
          appendAssistant(
            t("识别失败：", "OCR failed: ") +
              (data.error || data.detail || "unknown")
          );
          return;
        }
        var text = String(data.text || "").trim();
        var textLlm = String(data.text_llm || data.text || "").trim();
        var en = currentLang() === "en";
        var visionPages = [];
        if (Array.isArray(data.pages)) {
          data.pages.forEach(function (p) {
            if (!p || !p.image_base64) return;
            visionPages.push({
              page: p.page,
              image_base64: p.image_base64,
              image_mime: p.image_mime || "image/jpeg",
              needs_vision: true,
            });
          });
        }
        var sendToLlm = isOcrSendToLlm();
        var showDev = isOcrShowDevPreview();
        pendingOcr = null;
        if (sendToLlm) {
          pendingOcr = {
            text: text,
            text_llm: textLlm || text,
            line_count: data.line_count || 0,
            layout: data.layout || null,
            source: data.source || (data.page_count != null ? "pdf" : "image"),
            page_count: data.page_count || null,
            pages: visionPages,
          };
          if (!textLlm && !text && !visionPages.length) pendingOcr = null;
        }
        pendingAttachment.ocrStatus = "done";
        renderAttachment();
        var isPdf = (data.source || pendingAttachment.kind) === "pdf";
        var engine = data.engine ? String(data.engine) : isPdf ? "pdfplumber" : "";
        var badge = isPdf
          ? "PDF · " + (engine || "pdfplumber")
          : "RapidOCR + ONNX Runtime";
        if (showDev) {
          appendAssistant(ocrReportText(data, en), {
            modelBadge: badge,
            modelNote: sendToLlm
              ? ocrRoutingNote(data, en)
              : en
                ? "Dev preview only — not attached for next LLM message."
                : "仅开发者预览——不会随下一条消息送 LLM。",
            mono: true,
          });
        } else if (sendToLlm && pendingOcr) {
          appendAssistant(
            en
              ? "[OCR ready · LLM only]\nResult will ride with your next message. Dev preview is off in System settings."
              : "【OCR 已就绪 · 仅送 LLM】\n结果会随你的下一条消息送模型。开发者预览已在系统设置中关闭。",
            {
              modelBadge: badge,
              modelNote: ocrRoutingNote(data, en),
              mono: true,
            }
          );
        } else if (!sendToLlm) {
          appendAssistant(
            en
              ? "[OCR done]\nNot shown in chat and not sent to LLM (both toggles off / send off)."
              : "【OCR 完成】\n未在聊天区展开，也未送 LLM（请在系统设置「OCR输出」调整）。",
            { modelBadge: badge, mono: true }
          );
        }
      })
      .catch(function (err) {
        if (err && err.name === "AbortError") return;
        if (pendingAttachment && pendingAttachment.file === file) {
          pendingAttachment.ocrStatus = "fail";
          renderAttachment();
        }
        appendAssistant(
          t("识别请求失败：", "OCR request failed: ") +
            String((err && err.message) || err)
        );
      });
  }

  var root = null;
  var inputEl = null;
  var sendBtn = null;
  var promptsEl = null;
  var threadEl = null;
  var modelWrap = null;
  var modelBtn = null;
  var modelMenu = null;
  var modelLabelEl = null;
  var visible = false;
  var opened = false;
  /** 手机（≤768px）答完后收起 Agent，让主展区占满屏 */
  var mobileCollapseTimer = null;
  var messages = [];
  var selectedModelId = "auto";

  function currentLang() {
    if (global.currentLang === "en") return "en";
    var htmlLang = String(document.documentElement.lang || "").toLowerCase();
    if (htmlLang.indexOf("en") === 0) return "en";
    return "zh";
  }

  function t(zh, en) {
    return currentLang() === "en" ? en : zh;
  }

  function findModel(id) {
    for (var i = 0; i < MODEL_OPTIONS.length; i++) {
      if (MODEL_OPTIONS[i].id === id) return MODEL_OPTIONS[i];
    }
    return MODEL_OPTIONS[0];
  }

  /** 点选第一梯队模型时仍走 Auto 编排，只是生成把该模型当 T1 */
  function isTier1Selection(id) {
    if (!id || id === "auto") return false;
    var m = findModel(id);
    return !!(m && m.id === id && Number(m.tier) === 1);
  }

  function pipelineTag(id) {
    if (!id || id === "auto") return "Auto";
    var m = findModel(id);
    if (m && m.id === id) return m.label || m.modelId || id;
    return "LLM";
  }

  function capsDesc(caps, langEn) {
    var c = caps || {};
    var bits = [];
    if (c.vision) bits.push(langEn ? "Vision" : "视觉");
    if (c.video) bits.push(langEn ? "Video" : "视频");
    if (c.audio) bits.push(langEn ? "Audio" : "音频");
    if (c.ocr) bits.push("OCR");
    if (!bits.length) bits.push(langEn ? "Text" : "文本");
    return bits.join(" · ");
  }

  function rebuildModelOptions() {
    var langEn = currentLang() === "en";
    var opts = BUILTIN_OPTIONS.slice();
    var sorted = registryModels.slice().sort(function (a, b) {
      if (a.tier !== b.tier) return a.tier - b.tier;
      return (a.order || 0) - (b.order || 0);
    });
    sorted.forEach(function (m) {
      var tierName =
        m.tier === 1
          ? langEn
            ? "Tier 1"
            : "第一梯队"
          : m.tier === 3
            ? langEn
              ? "Tier 3"
              : "第三梯队"
            : langEn
              ? "Tier 2"
              : "第二梯队";
      opts.push({
        id: m.id,
        label: m.label || m.modelId,
        descZh: tierName + " · " + capsDesc(m.caps, false),
        descEn: tierName + " · " + capsDesc(m.caps, true),
        tier: m.tier,
        caps: m.caps,
      });
    });
    MODEL_OPTIONS = opts;
    if (!MODEL_OPTIONS.some(function (o) { return o.id === selectedModelId; })) {
      selectedModelId = "auto";
    }
  }

  function reloadModels() {
    var fetcher =
      global.AiAssistModels && global.AiAssistModels.fetchPickerModels
        ? global.AiAssistModels.fetchPickerModels
        : function () {
            return fetch("/api/llm-models", { cache: "no-store" })
              .then(function (r) {
                return r.json();
              })
              .then(function (j) {
                return (j && j.models) || [];
              })
              .catch(function () {
                return [];
              });
          };
    return fetcher().then(function (list) {
      registryModels = list || [];
      rebuildModelOptions();
      renderModelMenu();
      syncModelUi();
    });
  }

  function loadSavedModel() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw && findModel(raw)) selectedModelId = raw;
    } catch (e) {}
  }

  function saveModel(id) {
    selectedModelId = id;
    try {
      localStorage.setItem(STORAGE_KEY, id);
    } catch (e) {}
    syncModelUi();
  }

  function ensureDom() {
    if (root) return root;
    loadSavedModel();
    root = document.createElement("div");
    root.className = "ai-assist";
    root.id = "aiAssistRoot";
    root.setAttribute("aria-hidden", "true");
    root.innerHTML =
      '<button type="button" class="ai-assist__close" id="aiAssistClose" aria-label="关闭">' +
      '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">' +
      '<path d="M6 6l12 12M18 6L6 18"/>' +
      "</svg></button>" +
      '<div class="ai-assist__stage" role="dialog" aria-label="AI助手对话">' +
      '<div class="ai-assist__panel" id="aiAssistPanel">' +
      '<div class="ai-assist__thread" id="aiAssistThread" aria-live="polite"></div>' +
      "</div>" +
      '<div class="ai-assist__prompts" id="aiAssistPrompts" role="list"></div>' +
      '<form class="ai-assist__composer" id="aiAssistForm" autocomplete="off">' +
      '<div class="ai-assist__attach" id="aiAssistAttach" hidden></div>' +
      '<div class="ai-assist__composer-main">' +
      '<div class="ai-assist__plus" id="aiAssistPlus">' +
      '<button type="button" class="ai-assist__plus-btn" id="aiAssistPlusBtn" aria-haspopup="menu" aria-expanded="false" aria-label="添加">' +
      '<svg class="ai-assist__plus-icon ai-assist__plus-icon--add" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">' +
      '<path d="M12 5v14M5 12h14"/>' +
      "</svg>" +
      '<svg class="ai-assist__plus-icon ai-assist__plus-icon--close" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">' +
      '<path d="M6 6l12 12M18 6L6 18"/>' +
      "</svg></button>" +
      '<div class="ai-assist__plus-menu" id="aiAssistPlusMenu" role="menu" hidden>' +
      '<button type="button" class="ai-assist__plus-item" id="aiAssistUploadFile" role="menuitem">' +
      '<span class="ai-assist__plus-item-icon" aria-hidden="true">' +
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M21.4 11.6l-8.5 8.5a5 5 0 0 1-7.1-7.1l9.2-9.2a3.2 3.2 0 0 1 4.5 4.5l-9.2 9.1a1.4 1.4 0 1 1-2-2l8.1-8"/>' +
      "</svg></span>" +
      '<span class="ai-assist__plus-item-label" id="aiAssistUploadFileLabel">上传文件</span>' +
      "</button>" +
      '<div class="ai-assist__plus-more" id="aiAssistPlusMore">' +
      '<button type="button" class="ai-assist__plus-item ai-assist__plus-item--more" id="aiAssistMoreUpload" role="menuitem" aria-haspopup="menu" aria-expanded="false">' +
      '<span class="ai-assist__plus-item-icon" aria-hidden="true">' +
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">' +
      '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>' +
      "</svg></span>" +
      '<span class="ai-assist__plus-item-label" id="aiAssistMoreUploadLabel">更多上传选项</span>' +
      '<svg class="ai-assist__plus-chevron" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">' +
      '<path d="M4.5 2.5L8 6l-3.5 3.5"/>' +
      "</svg></button>" +
      '<div class="ai-assist__plus-submenu" id="aiAssistPlusSubmenu" role="menu" hidden>' +
      '<button type="button" class="ai-assist__plus-item" id="aiAssistUploadAlbum" role="menuitem">' +
      '<span class="ai-assist__plus-item-label" id="aiAssistUploadAlbumLabel">相册</span>' +
      "</button>" +
      '<button type="button" class="ai-assist__plus-item" id="aiAssistUploadNotebook" role="menuitem">' +
      '<span class="ai-assist__plus-item-label" id="aiAssistUploadNotebookLabel">Notebooks</span>' +
      "</button>" +
      "</div></div></div></div>" +
      '<input class="ai-assist__input" id="aiAssistInput" type="text" maxlength="2000" />' +
      '<div class="ai-assist__model" id="aiAssistModel">' +
      '<button type="button" class="ai-assist__model-btn" id="aiAssistModelBtn" aria-haspopup="listbox" aria-expanded="false">' +
      '<span class="ai-assist__model-dot" aria-hidden="true"></span>' +
      '<span class="ai-assist__model-label" id="aiAssistModelLabel">Auto</span>' +
      '<svg class="ai-assist__model-caret" viewBox="0 0 12 12" aria-hidden="true">' +
      '<path d="M3 4.5L6 8l3-3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
      "</svg></button>" +
      '<div class="ai-assist__model-menu" id="aiAssistModelMenu" role="listbox"></div>' +
      "</div>" +
      '<button type="button" class="ai-assist__icon-btn" id="aiAssistMic" aria-label="语音" title="语音">' +
      '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
      '<rect x="9" y="3" width="6" height="11" rx="3"/>' +
      '<path d="M5 11a7 7 0 0 0 14 0"/>' +
      '<path d="M12 18v3"/>' +
      "</svg></button>" +
      '<button type="submit" class="ai-assist__send" id="aiAssistSend" aria-label="发送">' +
      '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M12 19V5"/>' +
      '<path d="M6 11l6-6 6 6"/>' +
      "</svg></button>" +
      "</div></form>" +
      '<p class="ai-assist__legal" id="aiAssistLegal"></p>' +
      '<button type="button" class="ai-assist__agent" id="aiAssistAgent" aria-label="打开 AI 助手">' +
      '<span class="ai-assist__agent-avatar" aria-hidden="true">' +
      '<svg class="ai-assist__agent-face" viewBox="0 0 48 48">' +
      '<circle cx="24" cy="24" r="22" fill="rgba(255,255,255,0.08)"/>' +
      '<circle cx="17" cy="21" r="3" fill="#fff"/>' +
      '<circle cx="31" cy="21" r="3" fill="#fff"/>' +
      '<path d="M16 30c2.6 3.2 6 4.8 8 4.8s5.4-1.6 8-4.8" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/>' +
      "</svg></span>" +
      '<span class="ai-assist__agent-copy">' +
      '<span class="ai-assist__agent-title" id="aiAssistAgentTitle">AI助手</span>' +
      '<span class="ai-assist__agent-hint" id="aiAssistAgentHint"></span>' +
      "</span>" +
      "</button>" +
      "</div>";
    document.body.appendChild(root);

    inputEl = root.querySelector("#aiAssistInput");
    sendBtn = root.querySelector("#aiAssistSend");
    promptsEl = root.querySelector("#aiAssistPrompts");
    threadEl = root.querySelector("#aiAssistThread");
    modelWrap = root.querySelector("#aiAssistModel");
    modelBtn = root.querySelector("#aiAssistModelBtn");
    modelMenu = root.querySelector("#aiAssistModelMenu");
    modelLabelEl = root.querySelector("#aiAssistModelLabel");

    var plusWrap = root.querySelector("#aiAssistPlus");
    var plusBtn = root.querySelector("#aiAssistPlusBtn");
    var plusMenu = root.querySelector("#aiAssistPlusMenu");
    var plusMore = root.querySelector("#aiAssistPlusMore");
    var plusSubmenu = root.querySelector("#aiAssistPlusSubmenu");
    var moreBtn = root.querySelector("#aiAssistMoreUpload");
    var composerForm = root.querySelector("#aiAssistForm");

    root.querySelector("#aiAssistAgent").addEventListener("click", function (e) {
      e.stopPropagation();
      if (opened) hideAll();
      else openChat();
    });
    root.querySelector("#aiAssistClose").addEventListener("click", function (e) {
      e.stopPropagation();
      hideAll();
    });
    composerForm.addEventListener("submit", function (e) {
      e.preventDefault();
      submitPrompt(inputEl.value);
    });
    inputEl.addEventListener("input", syncSendState);
    asrMic.btn = root.querySelector("#aiAssistMic");
    if (asrMic.btn) {
      asrMic.btn.addEventListener("click", function () {
        toggleMicRecording();
      });
    }

    var fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept =
      "image/*,.png,.jpg,.jpeg,.webp,.bmp,.gif,.pdf,.txt,.md,.doc,.docx,.csv,audio/*,.wav,.mp3,.ogg,.flac,.m4a,.webm";
    fileInput.hidden = true;
    fileInput.id = "aiAssistFileInput";
    root.appendChild(fileInput);

    var albumInput = document.createElement("input");
    albumInput.type = "file";
    albumInput.accept = "image/*,.png,.jpg,.jpeg,.webp,.bmp,.gif";
    albumInput.hidden = true;
    albumInput.id = "aiAssistAlbumInput";
    root.appendChild(albumInput);

    fileInput.addEventListener("change", function () {
      var f = fileInput.files && fileInput.files[0];
      fileInput.value = "";
      if (f) handleIncomingFile(f);
    });
    albumInput.addEventListener("change", function () {
      var f = albumInput.files && albumInput.files[0];
      albumInput.value = "";
      if (f) handleIncomingFile(f);
    });

    attachStrip = root.querySelector("#aiAssistAttach");

    lightboxEl = document.createElement("div");
    lightboxEl.className = "ai-assist__lightbox";
    lightboxEl.id = "aiAssistLightbox";
    lightboxEl.hidden = true;
    lightboxEl.innerHTML =
      '<button type="button" class="ai-assist__lightbox-close" id="aiAssistLightboxClose" aria-label="关闭">&times;</button>' +
      '<img class="ai-assist__lightbox-img" id="aiAssistLightboxImg" alt="" />';
    root.appendChild(lightboxEl);
    lightboxEl.addEventListener("click", function (e) {
      if (e.target === lightboxEl || e.target.id === "aiAssistLightboxClose") {
        closeLightbox();
      }
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && lightboxEl && !lightboxEl.hidden) {
        closeLightbox();
      }
    });

    function handleIncomingFile(file) {
      if (!file) return;
      stageAttachment(file);
    }

    function pickUploadFile() {
      closePlusMenu();
      fileInput.click();
    }

    function pickAlbum() {
      closePlusMenu();
      albumInput.click();
    }

    function setPlusOpen(open) {
      if (!plusWrap || !plusBtn || !plusMenu) return;
      plusWrap.classList.toggle("is-open", !!open);
      plusBtn.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) {
        plusMenu.removeAttribute("hidden");
      } else {
        plusMenu.setAttribute("hidden", "");
        setMoreOpen(false);
      }
    }

    function setMoreOpen(open) {
      if (!plusMore || !moreBtn || !plusSubmenu) return;
      plusMore.classList.toggle("is-open", !!open);
      moreBtn.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) plusSubmenu.removeAttribute("hidden");
      else plusSubmenu.setAttribute("hidden", "");
    }

    function closePlusMenu() {
      setPlusOpen(false);
    }

    function togglePlusMenu() {
      var open = !(plusWrap && plusWrap.classList.contains("is-open"));
      if (open) closeModelMenu();
      setPlusOpen(open);
    }

    plusBtn.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      togglePlusMenu();
    });
    plusMenu.addEventListener("click", function (e) {
      e.stopPropagation();
    });
    root.querySelector("#aiAssistUploadFile").addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      pickUploadFile();
    });
    moreBtn.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      setMoreOpen(!(plusMore && plusMore.classList.contains("is-open")));
    });
    root.querySelector("#aiAssistUploadAlbum").addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      pickAlbum();
    });
    root.querySelector("#aiAssistUploadNotebook").addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      closePlusMenu();
      appendAssistant(t("Notebooks 即将接入。", "Notebooks coming soon."));
    });

    /** OCR helpers live at module scope (runOcrFile / ocrReportText) */

    function onPasteFiles(e) {
      if (!opened || !visible) return;
      var cd = e.clipboardData;
      if (!cd) return;
      var items = cd.items || [];
      var files = [];
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (it && it.kind === "file") {
          var f = it.getAsFile();
          if (f) files.push(f);
        }
      }
      if (!files.length && cd.files && cd.files.length) {
        for (var j = 0; j < cd.files.length; j++) files.push(cd.files[j]);
      }
      if (!files.length) return;
      e.preventDefault();
      handleIncomingFile(files[0]);
    }

    inputEl.addEventListener("paste", onPasteFiles);
    composerForm.addEventListener("paste", onPasteFiles);

    var dragDepth = 0;
    function hasFilesInDataTransfer(dt) {
      if (!dt) return false;
      if (dt.files && dt.files.length) return true;
      if (dt.types) {
        for (var i = 0; i < dt.types.length; i++) {
          if (dt.types[i] === "Files") return true;
        }
      }
      return false;
    }
    composerForm.addEventListener("dragenter", function (e) {
      if (!hasFilesInDataTransfer(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      dragDepth += 1;
      composerForm.classList.add("is-dragover");
    });
    composerForm.addEventListener("dragover", function (e) {
      if (!hasFilesInDataTransfer(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      composerForm.classList.add("is-dragover");
    });
    composerForm.addEventListener("dragleave", function (e) {
      e.preventDefault();
      e.stopPropagation();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) composerForm.classList.remove("is-dragover");
    });
    composerForm.addEventListener("drop", function (e) {
      e.preventDefault();
      e.stopPropagation();
      dragDepth = 0;
      composerForm.classList.remove("is-dragover");
      var files = e.dataTransfer && e.dataTransfer.files;
      if (files && files[0]) handleIncomingFile(files[0]);
    });

    modelBtn.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      closePlusMenu();
      toggleModelMenu();
    });
    modelMenu.addEventListener("click", function (e) {
      e.stopPropagation();
    });

    root.addEventListener("click", function (e) {
      e.stopPropagation();
      closeModelMenu();
      closePlusMenu();
    });

    document.addEventListener("click", function () {
      closeModelMenu();
      closePlusMenu();
    });

    // expose for hide/open cleanup
    root._aiClosePlusMenu = closePlusMenu;

    renderCopy();
    renderModelMenu();
    syncModelUi();
    return root;
  }

  function toggleModelMenu() {
    if (!modelWrap) return;
    var open = !modelWrap.classList.contains("is-open");
    modelWrap.classList.toggle("is-open", open);
    modelBtn.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) renderModelMenu();
  }

  function closeModelMenu() {
    if (!modelWrap) return;
    modelWrap.classList.remove("is-open");
    if (modelBtn) modelBtn.setAttribute("aria-expanded", "false");
  }

  function syncModelUi() {
    var m = findModel(selectedModelId);
    if (modelLabelEl) modelLabelEl.textContent = m.label;
    if (modelBtn) {
      modelBtn.setAttribute("data-mode", m.id === "auto" ? "auto" : "manual");
      modelBtn.title = t("选择模型", "Choose model") + ": " + m.label;
    }
    if (modelMenu) {
      modelMenu.querySelectorAll(".ai-assist__model-item").forEach(function (el) {
        el.classList.toggle("is-active", el.getAttribute("data-id") === selectedModelId);
      });
    }
  }

  function renderModelMenu() {
    if (!modelMenu) return;
    modelMenu.innerHTML = "";
    MODEL_OPTIONS.forEach(function (m) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className =
        "ai-assist__model-item" + (m.id === selectedModelId ? " is-active" : "");
      btn.setAttribute("role", "option");
      btn.setAttribute("data-id", m.id);
      btn.setAttribute("aria-selected", m.id === selectedModelId ? "true" : "false");
      btn.innerHTML =
        '<span class="ai-assist__model-item-name"></span>' +
        '<span class="ai-assist__model-item-desc"></span>';
      btn.querySelector(".ai-assist__model-item-name").textContent = m.label;
      btn.querySelector(".ai-assist__model-item-desc").textContent =
        currentLang() === "en" ? m.descEn : m.descZh;
      btn.addEventListener("click", function (e) {
        e.preventDefault();
        e.stopPropagation();
        saveModel(m.id);
        closeModelMenu();
      });
      modelMenu.appendChild(btn);
    });
  }

  function renderCopy() {
    if (!root) return;
    inputEl.placeholder = t("随便问什么…", "Ask anything…");
    var titleEl = root.querySelector("#aiAssistAgentTitle");
    var hintEl = root.querySelector("#aiAssistAgentHint");
    if (titleEl) titleEl.textContent = t("AI助手", "AI Assistant");
    if (hintEl) {
      hintEl.textContent = t("…", "…");
    }
    refreshRouteLauncherHint();
    var closeBtn = root.querySelector("#aiAssistClose");
    if (closeBtn) closeBtn.setAttribute("aria-label", t("关闭", "Close"));
    var uploadLabel = root.querySelector("#aiAssistUploadFileLabel");
    var moreLabel = root.querySelector("#aiAssistMoreUploadLabel");
    var albumLabel = root.querySelector("#aiAssistUploadAlbumLabel");
    var nbLabel = root.querySelector("#aiAssistUploadNotebookLabel");
    if (uploadLabel) uploadLabel.textContent = t("上传文件", "Upload files");
    if (moreLabel) moreLabel.textContent = t("更多上传选项", "More upload options");
    if (albumLabel) albumLabel.textContent = t("相册", "Photos");
    if (nbLabel) nbLabel.textContent = "Notebooks";
    var plusBtn = root.querySelector("#aiAssistPlusBtn");
    if (plusBtn) plusBtn.setAttribute("aria-label", t("添加", "Add"));
    root.querySelector("#aiAssistLegal").innerHTML = t(
      '与我们聊天即表示您同意我们的 <a href="#" id="aiAssistPrivacy">隐私政策</a>。',
      'By chatting with us, you agree to our <a href="#" id="aiAssistPrivacy">Privacy Policy</a>.'
    );
    var privacy = root.querySelector("#aiAssistPrivacy");
    if (privacy) {
      privacy.addEventListener("click", function (e) {
        e.preventDefault();
        appendAssistant(t("隐私政策页面即将上线。", "Privacy policy page coming soon."));
      });
    }
    renderPrompts();
    renderModelMenu();
    syncModelUi();
  }

  /** 启动气泡副标题：如「自动·CN」（点 AI助手 即可看见，无需先对话） */
  var routeHintSeq = 0;
  function refreshRouteLauncherHint() {
    if (!root) return;
    var hintEl = root.querySelector("#aiAssistAgentHint");
    if (!hintEl) return;
    var seq = ++routeHintSeq;
    var ss = null;
    if (typeof window.getHzdvSystemSettings === "function") {
      try {
        ss = window.getHzdvSystemSettings();
      } catch (eSys) {
        ss = null;
      }
    }
    fetch("/api/llm-route", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({
        lang: currentLang(),
        systemSettings: ss || {},
      }),
    })
      .then(function (r) {
        return r.json();
      })
      .then(function (j) {
        if (seq !== routeHintSeq) return;
        if (j && j.success && j.launcherHint) {
          hintEl.textContent = j.launcherHint;
        } else {
          hintEl.textContent = t("点我开始对话", "Tap to start chatting");
        }
      })
      .catch(function () {
        if (seq !== routeHintSeq) return;
        hintEl.textContent = t("点我开始对话", "Tap to start chatting");
      });
  }

  function renderPrompts() {
    if (!promptsEl) return;
    var list = currentLang() === "en" ? PROMPTS_EN : PROMPTS_ZH;
    promptsEl.innerHTML = "";
    list.forEach(function (text) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ai-assist__prompt";
      btn.setAttribute("role", "listitem");
      btn.textContent = text;
      btn.addEventListener("click", function () {
        submitPrompt(text);
      });
      promptsEl.appendChild(btn);
    });
  }

  function syncSendState() {
    if (!sendBtn || !inputEl) return;
    var ready = String(inputEl.value || "").trim().length > 0;
    sendBtn.classList.toggle("is-ready", ready);
  }

  function syncChattingClass() {
    if (!root) return;
    root.classList.toggle("is-chatting", messages.length > 0);
  }

  function currentPhone() {
    try {
      if (global.__LENG_USER && global.__LENG_USER.phone) {
        return String(global.__LENG_USER.phone);
      }
      var raw = localStorage.getItem("leng_user");
      if (!raw) return "";
      var u = JSON.parse(raw);
      return String((u && u.phone) || "");
    } catch (e) {
      return "";
    }
  }

  /**
   * R8：消息 id（客户端预生成，供附件维度 msg: 与大表 message 行共用）。
   * 与服务端 agent-persist.js 的 newMessageId 口径一致（uuid 去横线）。
   */
  function newAgentMessageId() {
    try {
      if (
        typeof window !== "undefined" &&
        window.crypto &&
        typeof window.crypto.randomUUID === "function"
      ) {
        return String(window.crypto.randomUUID()).replace(/-/g, "");
      }
    } catch (e) {}
    return "ms" + String(Date.now()) + Math.random().toString(16).slice(2, 10);
  }

  /**
   * R8：附件上传（multipart → POST /api/agent-attach-upload）。
   * 同源 Cookie 自动携带会话凭据（hz_auth / passkey session）。
   * @returns {Promise<{ok:boolean,status:number,j:object}>}
   */
  function uploadAgentAttachment(file, opts) {
    opts = opts || {};
    if (!file) return Promise.resolve({ ok: false, status: 0, j: {} });
    var fd = new FormData();
    var name = String(opts.name || (file && file.name) || "upload.bin");
    fd.append("file", file, name);
    fd.append("phone", currentPhone() || "");
    fd.append("scope", String(opts.scope || "chat"));
    if (opts.side) fd.append("side", String(opts.side));
    if (opts.caption) fd.append("caption", String(opts.caption).slice(0, 500));
    if (opts.ocrText) fd.append("ocr_text", String(opts.ocrText).slice(0, 2000));
    if (opts.conversationId) {
      fd.append("conversation_id", String(opts.conversationId));
    }
    if (opts.messageId) fd.append("message_id", String(opts.messageId));
    if (opts.qaId) fd.append("qa_id", String(opts.qaId));
    return fetch("/api/agent-attach-upload", {
      method: "POST",
      body: fd,
      cache: "no-store",
      credentials: "same-origin",
    })
      .then(function (r) {
        return r
          .json()
          .catch(function () {
            return {};
          })
          .then(function (j) {
            return { ok: r.ok, status: r.status, j: j || {} };
          });
      })
      .catch(function (e) {
        return {
          ok: false,
          status: 0,
          j: { error: String((e && e.message) || e) },
        };
      });
  }

  /** R8：附件上传失败的统一提示（不阻断对话） */
  function agentAttachErrorText(pack) {
    var j = (pack && pack.j) || {};
    var code = String(j.code || "");
    var msg = String(j.error || "");
    if (code === "QA_SCOPE_EPHEMERAL_REJECTED") {
      return t(
        "当前账号不录制企业问答，附件已按临时附件发送。",
        "This account is not recorded for enterprise Q&A; the attachment was sent as a temporary one."
      );
    }
    if (code === "ATTACH_TOO_LARGE") {
      return t("附件超过 10MB，已跳过上传。", "Attachment exceeds 10MB; upload skipped.");
    }
    if (code === "ATTACH_MIME_NOT_ALLOWED") {
      return t(
        "仅支持 jpeg/png/webp/gif/pdf，附件已跳过上传。",
        "Only jpeg/png/webp/gif/pdf are supported; upload skipped."
      );
    }
    return msg
      ? t("附件上传失败：", "Attachment upload failed: ") + msg
      : t("附件上传失败，已跳过。", "Attachment upload failed; skipped.");
  }

  function wantPipelineTrace() {
    try {
      var ss =
        (typeof window.getHzdvSystemSettings === "function" &&
          window.getHzdvSystemSettings()) ||
        window.__HZDV_SYSTEM_SETTINGS ||
        null;
      return !!(ss && Number(ss.llmShowPipelineTrace) === 1);
    } catch (e) {
      return false;
    }
  }

  function wantForceFailGenerate() {
    try {
      var ss =
        (typeof window.getHzdvSystemSettings === "function" &&
          window.getHzdvSystemSettings()) ||
        window.__HZDV_SYSTEM_SETTINGS ||
        null;
      return !!(ss && Number(ss.llmForceFailGenerate) === 1);
    } catch (e) {
      return false;
    }
  }

  var MERGE_NOTES_CAP = 48;
  var PIPELINE_NOTE_MAX_LINES = 64;

  function formatPipelineNote(j) {
    if (!wantPipelineTrace()) return "";
    var lines = [];
    var notes = Array.isArray(j && j.notes) ? j.notes : [];
    notes.forEach(function (n, i) {
      if (!n || lines.length >= PIPELINE_NOTE_MAX_LINES) return;
      lines.push(i + 1 + ". " + String(n).slice(0, 500));
    });
    var attempts = Array.isArray(j && j.attempts) ? j.attempts : [];
    attempts.forEach(function (a) {
      if (!a || lines.length >= PIPELINE_NOTE_MAX_LINES) return;
      var mark = a.ok ? "✓" : "✗";
      var label = a.label || a.modelId || "?";
      var ms = a.latencyMs != null ? a.latencyMs + "ms" : "";
      var err = !a.ok && a.error ? " — " + a.error : "";
      var vision = a.usedVision ? t(" · 视觉", " · vision") : "";
      lines.push(
        "→ " + mark + " " + label + (ms ? " · " + ms : "") + vision + err
      );
    });
    return lines.join("\n");
  }

  function formatModelBadge(meta, selectedId) {
    if (!meta) {
      var sel = findModel(selectedId || selectedModelId);
      return sel && sel.id === "auto" ? "Auto" : (sel && sel.label) || "";
    }
    var name = meta.label || meta.modelId || "";
    var via = String(meta.via || "");
    var tierTag = meta.tier ? " · T" + meta.tier : "";
    if (via.indexOf("pin→") === 0) return name;
    if (via.indexOf("auto") === 0) {
      if (selectedId && selectedId !== "auto") return name + tierTag;
      return "Auto → " + name + tierTag;
    }
    return name;
  }

  function renderThread() {
    if (!threadEl) return;
    threadEl.innerHTML = "";
    messages.forEach(function (m) {
      var bubble = document.createElement("div");
      bubble.className =
        "ai-assist__bubble ai-assist__bubble--" +
        (m.role === "user" ? "user" : "assistant") +
        (m.mono ? " ai-assist__bubble--mono" : "");
      if (m.role === "assistant" && m.modelBadge) {
        var meta = document.createElement("div");
        meta.className = "ai-assist__bubble-model";
        meta.textContent = m.modelBadge;
        bubble.appendChild(meta);
      }
      var body = document.createElement("div");
      body.className = "ai-assist__bubble-text";
      body.textContent = m.text;
      bubble.appendChild(body);
      if (m.role === "assistant" && m.modelNote) {
        var note = document.createElement("div");
        note.className = "ai-assist__bubble-note";
        note.textContent = m.modelNote;
        bubble.appendChild(note);
      }
      threadEl.appendChild(bubble);
    });
    threadEl.scrollTop = threadEl.scrollHeight;
    syncChattingClass();
  }

  function appendMessage(role, text, extra) {
    var row = {
      role: role,
      text: String(text || ""),
      model: selectedModelId,
    };
    if (extra && typeof extra === "object") {
      if (extra.modelBadge) row.modelBadge = extra.modelBadge;
      if (extra.modelMeta) row.modelMeta = extra.modelMeta;
      if (extra.modelNote) row.modelNote = extra.modelNote;
      if (extra.mono) row.mono = true;
    }
    messages.push(row);
    renderThread();
  }

  function appendAssistant(text, extra) {
    appendMessage("assistant", text, extra);
  }

  /**
   * 短期记忆：取当前提问之前的最近对话（不含本轮思考中气泡）。
   * @returns {{role:string,content:string}[]}
   */
  function buildChatHistory(currentQuestion) {
    var maxTurns = 8;
    var maxPer = 500;
    var out = [];
    var end = messages.length;
    // 去掉末尾「思考中…」助手气泡
    if (
      end > 0 &&
      messages[end - 1] &&
      messages[end - 1].role === "assistant" &&
      /^思考中|^Thinking/i.test(String(messages[end - 1].text || ""))
    ) {
      end -= 1;
    }
    // 去掉刚追加的本轮用户句
    if (
      end > 0 &&
      messages[end - 1] &&
      messages[end - 1].role === "user" &&
      String(messages[end - 1].text || "").trim() ===
        String(currentQuestion || "").trim()
    ) {
      end -= 1;
    }
    for (var i = 0; i < end; i++) {
      var m = messages[i];
      if (!m) continue;
      if (m.role !== "user" && m.role !== "assistant") continue;
      if (m.__asrLive) continue;
      var text = String(m.text || "").trim();
      if (!text) continue;
      if (/^思考中|^Thinking/i.test(text)) continue;
      if (/^你好，我是 HZDV|^Hi there, you’re speaking with HZDV/i.test(text)) {
        continue;
      }
      out.push({
        role: m.role,
        content: text.slice(0, maxPer),
      });
    }
    if (out.length > maxTurns) out = out.slice(-maxTurns);
    return out;
  }

  function plannerEnabledSettings() {
    var ss = {};
    try {
      if (typeof window.getHzdvSystemSettings === "function") {
        ss = window.getHzdvSystemSettings() || {};
      }
    } catch (ePe) {}
    return (
      ss.plannerEnabled === 1 ||
      ss.plannerEnabled === true ||
      ss.plannerEnabled === "1"
    );
  }

  function catalogDirectScoreSetting() {
    var ss = {};
    try {
      if (typeof window.getHzdvSystemSettings === "function") {
        ss = window.getHzdvSystemSettings() || {};
      }
    } catch (eDs) {}
    var v = ss.catalogDirectScore;
    if (v == null || v === "") return 0.55;
    var n = Number(v);
    return Number.isFinite(n) ? n : 0.55;
  }

  function packCatalogCandidates(items, directScore) {
    var list = (items || []).slice().sort(function (a, b) {
      return (Number(b.score) || 0) - (Number(a.score) || 0);
    });
    list = list.slice(0, 8);
    return list.map(function (it, idx) {
      var sc = Number(it.score) || 0;
      return {
        rank: idx + 1,
        score: sc,
        above_threshold: sc >= directScore,
        id: it.id,
        kind: it.kind,
        name: it.name,
        model: it.model,
        blurb: String(it.blurb || it.description || "").slice(0, 120),
      };
    });
  }

  function fetchCatalogForPlan(plan) {
    var ds = catalogDirectScoreSetting();
    var qjson = encodeURIComponent(JSON.stringify(plan.queries || []));
    var kindQs = plan.kind ? "&kind=" + encodeURIComponent(plan.kind) : "";
    return fetch(
      "/api/catalog-public?queries=" +
        qjson +
        "&topK=8&direct_score=" +
        ds +
        kindQs,
      { cache: "no-store" }
    ).then(function (r) {
      return r.json();
    });
  }

  function runPlannerAutoFlow(
    ij,
    reqBody,
    thinkingIdx,
    pipeTag,
    allNotes,
    clearThinkPulseFn,
    streamChatWithUiFn,
    postJsonFn,
    mergeNotesFn
  ) {
    function reqFlowFn(fn, name) {
      if (typeof fn !== "function") {
        throw new Error("runPlannerAutoFlow: missing " + name);
      }
      return fn;
    }
    var clearPulse = reqFlowFn(clearThinkPulseFn, "clearThinkPulse");
    var streamChat = reqFlowFn(streamChatWithUiFn, "streamChatWithUi");
    var postJsonCall = reqFlowFn(postJsonFn, "postJson");
    var mergeNotesCall = reqFlowFn(mergeNotesFn, "mergeNotes");
    var plan = ij.plan;
    var intentObj = ij.intent;
    if (plan.need === "catalog") {
      return fetchCatalogForPlan(plan).then(function (catJ) {
        var action = (catJ && catJ.suggest_action) || "chat";
        var ds = catalogDirectScoreSetting();
        var candidates = packCatalogCandidates(
          catJ && catJ.items ? catJ.items : [],
          ds
        );
        var status = !candidates.length
          ? "empty"
          : action === "direct" || action === "gold"
            ? "hit"
            : "low_confidence";
        if (action === "gold" && catJ && catJ.gold) {
          lastCatalogMeta = { mode: "qa_gold", gold: catJ.gold };
          if (catJ.items && catJ.items.length) {
            try {
              if (
                global.SolutionShowcase &&
                typeof global.SolutionShowcase.showHits === "function"
              ) {
                global.SolutionShowcase.showHits(catJ.items, reqBody.message);
              }
            } catch (eSh) {}
          }
          var goldText = String(catJ.gold.reply_text || "");
          clearPulse();
          messages[thinkingIdx] = {
            role: "assistant",
            text: goldText,
            model: "auto",
            modelBadge: pipeTag + " · 标准答",
            modelNote: wantPipelineTrace()
              ? formatPipelineNote({ notes: allNotes })
              : "",
          };
          renderThread();
          collapseAgentAfterReplyOnMobile();
          return null;
        }
        if (action === "direct" && catJ && catJ.items && catJ.items.length) {
          try {
            if (
              global.SolutionShowcase &&
              typeof global.SolutionShowcase.showHits === "function"
            ) {
              global.SolutionShowcase.showHits(catJ.items, reqBody.message);
            }
          } catch (eD) {}
          clearPulse();
          var tipD = t(
            "相关产品/方案已在左侧展示区列出，点击缩略图可查看详情。",
            "Matching items are in the showcase — tap a thumbnail for details."
          );
          messages[thinkingIdx] = {
            role: "assistant",
            text: tipD,
            model: "auto",
            modelBadge: pipeTag + " · 目录",
            modelNote: "",
          };
          renderThread();
          collapseAgentAfterReplyOnMobile();
          return null;
        }
        return streamChat(
          Object.assign({}, reqBody, {
            intent: intentObj,
            plan: plan,
            catalogCandidates: candidates,
            candidates_status: status,
            webProvided: true,
            webCtx: "",
            webSkipped: "plan_catalog",
            catalogItems: [],
          }),
          allNotes
        );
      });
    }
    if (plan.need === "web") {
      return postJsonCall(
        "/api/llm-websearch",
        Object.assign(
          {},
          {
            phone: reqBody.phone,
            message: reqBody.message,
            lang: reqBody.lang,
            intent: intentObj,
            systemSettings: reqBody.systemSettings,
            history: reqBody.history,
          },
          clientContextFields()
        )
      ).then(function (webPack) {
        var wj = (webPack && webPack.j) || {};
        allNotes = mergeNotesCall(allNotes, wj.notes || []);
        var abortRef =
          typeof abortSignal !== "undefined"
            ? abortSignal
            : webPack && webPack.abortSignal;
        return runWebIntelLoopAfterWebsearch(
          webPack,
          reqBody,
          abortRef
        ).then(function (loopInfo) {
          allNotes = mergeNotesCall(allNotes, loopInfo.notes || []);
          return streamChat(
            Object.assign({}, reqBody, {
              intent: intentObj,
              plan: plan,
              webProvided: true,
              webCtx:
                typeof loopInfo.webCtx === "string" ? loopInfo.webCtx : "",
              webSkipped: loopInfo.webSkipped || wj.skipped || null,
              webSearch: loopInfo.webSearch || wj.webSearch || null,
              webPack: loopInfo.webPack || wj.webPack || null,
              catalogCandidates: [],
              candidates_status: "empty",
            }),
            allNotes
          );
        });
      });
    }
    return streamChat(
      Object.assign({}, reqBody, {
        intent: intentObj,
        plan: plan,
        webProvided: true,
        webCtx: "",
        webSkipped: "plan_chat",
        catalogCandidates: [],
        candidates_status: "empty",
      }),
      allNotes
    );
  }


  function runWebIntelLoopAfterWebsearch(webPack, reqBody, abortSignal) {
    var wj = (webPack && webPack.j) || webPack || {};
  var webCtx = typeof wj.webCtx === "string" ? wj.webCtx : "";
  var loop = wj.webIntelLoop;
  var extraNotes = [];
  if (!loop || !loop.eligible || !loop.loopId) {
    return Promise.resolve({
      webCtx: webCtx,
      notes: [],
      webSkipped: wj.skipped || null,
      webSearch: wj.webSearch || null,
      webPack: wj.webPack || null,
    });
  }
  var loopId = loop.loopId;
  var maxSteps = loop.maxExtraSteps || 4;
  var maxWall = loop.maxLoopWallMs || 90000;
  var t0 = Date.now();
  function stepCountFrom(res) {
    var j = (res && res.j) || {};
    return typeof j.stepCount === "number" ? j.stepCount : null;
  }
  function mergeLoopNotes(n, more) {
    return typeof mergeNotes === "function"
      ? mergeNotes(n, more || [])
      : typeof mergeNotesCall === "function"
        ? mergeNotesCall(n, more || [])
        : (n || []).concat(more || []);
  }
  function runDecide() {
    if (abortSignal && abortSignal.aborted) return Promise.resolve(null);
    if (Date.now() - t0 >= maxWall) return Promise.resolve(null);
    return postJson("/api/llm-webintel-step", {
      phone: reqBody.phone,
      message: reqBody.message,
      lang: reqBody.lang,
      loopId: loopId,
      phase: "decide",
      systemSettings: reqBody.systemSettings,
      webCtx: "",
    }).then(function (res) {
      if (!res || !res.ok || res.status === 403) return null;
      var j = res.j || {};
      if (j.success === false) return null;
      if (typeof j.webCtx === "string") webCtx = j.webCtx;
      extraNotes = mergeLoopNotes(extraNotes, j.notes || []);
      var sc = stepCountFrom(res);
      if (sc != null && sc >= maxSteps) return res;
      var decision = j.decision || {};
      var action = decision.action || (j.action && j.action) || "stop";
      if (action === "stop" || j.continueLoop === false) return res;
      if (action === "search" && decision.query) {
        return postJson("/api/llm-webintel-step", {
          phone: reqBody.phone,
          message: reqBody.message,
          lang: reqBody.lang,
          loopId: loopId,
          phase: "search",
          query: decision.query,
          systemSettings: reqBody.systemSettings,
        }).then(function (sres) {
          if (!sres || !sres.ok || sres.status === 403) return sres;
          var sj = sres.j || {};
          if (typeof sj.webCtx === "string") webCtx = sj.webCtx;
          extraNotes = mergeLoopNotes(extraNotes, sj.notes || []);
          if (!sj.continueLoop) return sres;
          return runDecide();
        });
      }
      if (action === "open" && decision.url) {
        return postJson("/api/llm-webintel-step", {
          phone: reqBody.phone,
          message: reqBody.message,
          lang: reqBody.lang,
          loopId: loopId,
          phase: "open",
          url: decision.url,
          systemSettings: reqBody.systemSettings,
        }).then(function (ores) {
          if (!ores || !ores.ok || ores.status === 403) return ores;
          var oj = ores.j || {};
          if (typeof oj.webCtx === "string") webCtx = oj.webCtx;
          extraNotes = mergeLoopNotes(extraNotes, oj.notes || []);
          if (!oj.continueLoop) return ores;
          return runDecide();
        });
      }
      return res;
    });
  }
  return runDecide().then(function () {
    return {
      webCtx: webCtx,
      notes: extraNotes,
      webSkipped: wj.skipped || null,
      webSearch: wj.webSearch || null,
      webPack: wj.webPack || null,
    };
  });
}

  function clientContextFields() {
    var out = {};
    try {
      if (typeof Intl !== "undefined" && Intl.DateTimeFormat) {
        var tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (tz) out.timezone = String(tz);
      }
      var nav =
        typeof navigator !== "undefined" && navigator ? navigator : null;
      if (nav && nav.language) {
        var loc = String(nav.language || "").trim();
        if (loc) out.locale = loc;
        var m = loc.match(/^[A-Za-z]{2,3}[-_]([A-Za-z]{2})$/);
        if (m && m[1]) out.locale_region = String(m[1]).toUpperCase();
      }
    } catch (eCc) {}
    return out;
  }

  function submitPrompt(text) {
    var q = String(text || "").trim();
    if (!q) return;
    cancelMobileCollapse();
    if (!opened) openChat();
    var phone = currentPhone();
    var want = selectedModelId;
    var usePipe = want === "auto" || isTier1Selection(want);
    var pipeTag = pipelineTag(want);
    if (!messages.length) {
      appendMessage(
        "assistant",
        t(
          "你好，我是 HZDV AI 助手。",
          "Hi there, you’re speaking with HZDV AI Agent."
        ),
        { modelBadge: "" }
      );
    }
    appendMessage("user", q);
    inputEl.value = "";
    var catalogPromise = searchCatalogForShowcase(q);
    var ocrPayload = pendingOcr;
    // R8：附件在清空前先取出来（File 引用要留着上传用）
    var attachFile = pendingAttachment && pendingAttachment.file ? pendingAttachment.file : null;
    var attachName = pendingAttachment && pendingAttachment.name ? pendingAttachment.name : "";
    clearAttachment({ keepOcr: true });
    pendingOcr = null;
    syncSendState();

    if (!phone) {
      appendAssistant(
        t("请先登录后再对话。", "Please log in to chat."),
        { modelBadge: formatModelBadge(null, want) }
      );
      return;
    }

    appendAssistant(t("思考中…1.", "Thinking…1."), {
      modelBadge: usePipe ? pipeTag + " · 1" : formatModelBadge(null, want),
    });
    var thinkingIdx = messages.length - 1;
    var thinkMajor = 1;
    var thinkMinor = 0;
    var thinkPulseTimer = null;

    function clearThinkPulse() {
      if (thinkPulseTimer) {
        clearInterval(thinkPulseTimer);
        thinkPulseTimer = null;
      }
    }

    /**
     * 气泡正文始终显示步骤编号：思考中…1. / 思考中…3.2（约 0.7s 跳动）。
     * 打开流水线跟踪时，verbose 阶段说明写入 modelNote，与编号并存。
     */
    function setThinkingBusy(major, opts) {
      opts = opts || {};
      clearThinkPulse();
      thinkMajor = Math.max(1, Number(major) || 1);
      thinkMinor = Math.max(0, Math.floor(Number(opts.minor) || 0));
      var verbose = opts.verbose || "";
      var badge = opts.badge || "";

      if (wantPipelineTrace() && verbose) {
        var prev = messages[thinkingIdx].modelNote || "";
        var stageLine = "· " + verbose;
        if (!prev) {
          messages[thinkingIdx].modelNote = stageLine;
        } else if (prev.indexOf(stageLine) === -1) {
          messages[thinkingIdx].modelNote = stageLine + "\n" + prev;
        }
      }

      function paint() {
        var base = t("思考中…", "Thinking…");
        messages[thinkingIdx].text =
          thinkMinor > 0
            ? base + thinkMajor + "." + thinkMinor
            : base + thinkMajor + ".";
        messages[thinkingIdx].modelBadge =
          badge ||
          (usePipe
            ? pipeTag +
              " · " +
              thinkMajor +
              (thinkMinor > 0 ? "." + thinkMinor : "")
            : formatModelBadge(null, want) || "LLM");
        renderThread();
      }

      paint();
      thinkPulseTimer = setInterval(function () {
        thinkMinor += 1;
        if (thinkMinor > 99) thinkMinor = 1;
        paint();
      }, 700);
    }

    setThinkingBusy(usePipe ? 1 : 3, {
      verbose:
        usePipe
          ? t("① 正在意图分类…", "① Classifying intent…")
          : t("正在生成回答…", "Generating answer…"),
      badge:
        usePipe
          ? pipeTag + " · ①意图"
          : formatModelBadge(null, want),
    });

    var reqBody = {
      phone: phone,
      message: q,
      modelId: want,
      lang: currentLang(),
      history: buildChatHistory(q),
    };
    if (ocrPayload) reqBody.ocr = ocrPayload;
    if (typeof window.getHzdvSystemSettings === "function") {
      try {
        reqBody.systemSettings = window.getHzdvSystemSettings();
      } catch (eSys) {}
    }
    var cc = clientContextFields();
    for (var ccKey in cc) {
      if (Object.prototype.hasOwnProperty.call(cc, ccKey)) {
        reqBody[ccKey] = cc[ccKey];
      }
    }

    /**
     * R8：会话大表 + 附件维度（客户端侧）
     * - message_id：客户端预生成（附件 msg: 维度与大表 message 行共用同一个 id）
     * - conversation_id：沿用上一轮服务端回填的会话；首轮留空由服务端建会话
     */
    var messageId = newAgentMessageId();
    reqBody.message_id = messageId;
    reqBody.conversation_id = agentConversationId || "";

    /** 本轮 qa scope 附件上传结果（企业轮次双传用；null = 无 qa 附件） */
    var roundQaUpload = null;

    /**
     * R8 附件预上传：
     * - chat scope 必传（消息行附件 + 当轮 vision 附图）
     * - 企业轮次双传 qa scope（P1：QA 附件唯一来源=scope=qa）
     * - R8-MF2：非 gate / 开关关账号发 qa scope 会被 400 QA_SCOPE_EPHEMERAL_REJECTED
     *   → 降级为只留 chat scope（对话继续，不阻断）
     */
    function prepareAttachments() {
      if (!attachFile) return Promise.resolve();
      var ocrText = ocrPayload ? String(ocrPayload.text || "") : "";
      return uploadAgentAttachment(attachFile, {
        scope: "chat",
        name: attachName,
        ocrText: ocrText,
        conversationId: reqBody.conversation_id,
        messageId: messageId,
      }).then(function (chatPack) {
        if (!chatPack.ok || !chatPack.j || !chatPack.j.attachment_id) {
          appendAssistant(agentAttachErrorText(chatPack), {
            modelBadge: t("附件", "Attachment"),
            mono: true,
          });
          return null;
        }
        reqBody.attachments = [
          {
            attachment_id: String(chatPack.j.attachment_id),
            scope: "chat",
            conversation_id: reqBody.conversation_id || "",
            message_id: messageId,
          },
        ];
        if (agentQaScopeBlocked) return null;
        if (!isCompanyCatalogQuery(reqBody.message || "")) return null;
        return uploadAgentAttachment(attachFile, {
          scope: "qa",
          side: "q",
          name: attachName,
          ocrText: ocrText,
        }).then(function (qaPack) {
          if (!qaPack.ok || !qaPack.j || !qaPack.j.attachment_id) {
            var code = String((qaPack.j && qaPack.j.code) || "");
            if (code === "QA_SCOPE_EPHEMERAL_REJECTED") {
              // R8-MF2 / R37：非录制门槛账号 → 降级只发 chat scope，本会话不再试 qa scope
              agentQaScopeBlocked = true;
              try {
                console.warn("[agent-attach] qa scope rejected (ephemeral), degrade to chat only");
              } catch (eLog) {}
              return null;
            }
            try {
              console.warn("[agent-attach] qa scope upload failed:", code || qaPack.status);
            } catch (eLog2) {}
            return null;
          }
          roundQaUpload = {
            attachment_id: String(qaPack.j.attachment_id),
            qa_id: String(qaPack.j.qa_id || ""),
          };
          return null;
        });
      });
    }

    function parseLlmResponse(r) {
      return r.text().then(function (text) {
        var j = null;
        var status = r.status || 0;
        if (text) {
          try {
            j = JSON.parse(text);
          } catch (eParse) {
            var snip = String(text).replace(/\s+/g, " ").trim().slice(0, 180);
            var cfHint =
              /<!DOCTYPE|cloudflare|attention required/i.test(text) ||
              status === 502 ||
              status === 504 ||
              status === 524;
            return {
              ok: false,
              status: status,
              j: {
                success: false,
                error: cfHint
                  ? t(
                      "Cloudflare 网关超时/失败（HTTP " +
                        status +
                        "）。本段是生成阶段（LLM）；意图/搜网若已成功会留在跟踪里。",
                      "Cloudflare gateway timeout/fail (HTTP " +
                        status +
                        "). This is the generate (LLM) phase; prior intent/web notes should remain."
                    )
                  : t("服务返回非 JSON（HTTP ", "Non-JSON response (HTTP ") +
                    status +
                    (snip ? "）：" + snip : "）"),
                wallClockFail: !!cfHint,
              },
            };
          }
        } else if (!r.ok || status === 204) {
          return {
            ok: false,
            status: status,
            j: {
              success: false,
              error: t("空响应 HTTP ", "Empty response HTTP ") + status,
              failureClass:
                status === 504 || status === 524
                  ? "wall_clock"
                  : "upstream_http",
              wallClockFail: status === 504 || status === 524,
            },
          };
        }
        if (j && typeof j === "object") {
          if (!j.wallClockFail && classifyWallClock(j, status)) {
            j.wallClockFail = true;
          }
          if (j.failureClass === "wall_clock") j.wallClockFail = true;
        }
        return { ok: r.ok, status: status, j: j || {} };
      });
    }

    /**
     * D5-A 墙钟判定（单一判据源；parseLlmResponse 与 isWallClockFail 共用）
     *
     * 优先级：
     *   1) 显式 j.wallClockFail === true（服务端已定性，最高优先）
     *   2) 错误文本墙钟模式（Cloudflare / HTML 502 / 硬超时 / gateway timeout …）
     *   3) 结构化 upstreamError.kind ∈ {timeout, network}
     *   4) M1 兜底收紧：仅 504/524，或文案明确 CF/网关超时；裸 HTTP 502 不判墙钟
     *      （/api/llm-chat 业务失败也返回 502）
     */
    function classifyWallClock(j, status) {
      j = j || {};
      if (j.wallClockFail) return true;
      var fc = String(j.failureClass || "");
      if (fc && fc !== "wall_clock") return false;
      var err = String(j.error || "");
      if (
        /Cloudflare|HTML 502|剩余时间不够|Stopped before Cloudflare|gateway timeout|硬超时|Hard timeout/i.test(
          err
        )
      ) {
        return true;
      }
      var ue = j.upstreamError;
      var ueKind = ue && typeof ue === "object" ? String(ue.kind || "") : "";
      if (ueKind === "http" || ueKind === "business" || ueKind === "stream_frame") {
        return false;
      }
      if (ueKind) return ueKind === "timeout" || ueKind === "network";
      if (hasUpstreamStruct(j)) return false;
      var st = Number(status || 0);
      if (st === 504 || st === 524) return true;
      return false;
    }

    /** FIX9：后端未给 failureClass 时显示 unknown，禁止默认 upstream_http */
    function effectiveFailureClass(j) {
      var fc = j && j.failureClass;
      return fc != null && String(fc).trim() ? String(fc) : "unknown";
    }

    /** FIX10：失败 HTTP status — turn.upstreamStatus → data.upstreamStatus → data.status → 502 */
    function httpStatusFromFailurePayload(data, turn) {
      if (turn && turn.upstreamStatus != null) {
        var ts = Number(turn.upstreamStatus);
        if (Number.isFinite(ts) && ts > 0) return ts;
      }
      data = data && typeof data === "object" ? data : {};
      if (data.upstreamStatus != null) {
        var us = Number(data.upstreamStatus);
        if (Number.isFinite(us) && us > 0) return us;
      }
      if (data.status != null) {
        var st = Number(data.status);
        if (Number.isFinite(st) && st > 0) return st;
      }
      return 502;
    }

    function wsEventErrorPayload(data) {
      data = data && typeof data === "object" ? data : {};
      return Object.assign({}, data, {
        success: false,
        error: data.error || "ws error",
      });
    }

    /** FIX6-A：客户端失败详情（host/model/HTTP/class + message） */
    function formatFailureDetailLine(j, pack) {
      j = j || {};
      pack = pack || {};
      var ue = j.upstreamError;
      var host =
        (ue && String(ue.host || "")) ||
        (j.model && j.model.baseUrl
          ? (function () {
              try {
                return new URL(String(j.model.baseUrl)).host || "";
              } catch (e0) {
                return "";
              }
            })()
          : "") ||
        "unknown";
      var model =
        (j.model && (j.model.modelId || j.model.label)) || "unknown";
      var httpStatus =
        Number(
          j.upstreamStatus ||
            (ue && ue.status) ||
            pack.status ||
            0
        ) || 0;
      var fc = effectiveFailureClass(j);
      var msg = String(j.error || "").trim();
      return (
        "host=" +
        host +
        " model=" +
        model +
        " HTTP=" +
        httpStatus +
        " class=" +
        fc +
        (msg ? " · " + msg : "") +
        " [ui:" +
        AI_ASSIST_UI_STAMP +
        "]"
      );
    }

    function enrichStreamFailJ(base, lastStreamFail) {
      base = base && typeof base === "object" ? base : {};
      if (!lastStreamFail) {
        if (base.failureClass == null || !String(base.failureClass).trim()) {
          base.failureClass = "unknown";
        }
        return base;
      }
      return Object.assign({}, base, {
        failureClass:
          (base.failureClass != null && String(base.failureClass).trim()
            ? base.failureClass
            : null) ||
          lastStreamFail.failureClass ||
          "unknown",
        upstreamStatus:
          base.upstreamStatus != null
            ? base.upstreamStatus
            : lastStreamFail.upstreamStatus,
        upstreamError: base.upstreamError || lastStreamFail.upstreamError,
        model: base.model || lastStreamFail.model,
        wallClockFail:
          base.wallClockFail != null
            ? base.wallClockFail
            : lastStreamFail.wallClockFail,
        error: base.error || lastStreamFail.error,
      });
    }

    /** 是否带结构化上游信息（用于 M2：兜底强制赋值改条件化） */
    function hasUpstreamStruct(j) {
      var ue = j && j.upstreamError;
      if (!ue || typeof ue !== "object") return false;
      if (String(ue.kind || "")) return true;
      if (String(ue.host || "")) return true;
      return Number(ue.status) > 0;
    }

    /** 是否触发失败恢复编排（502 / 软超时）；每轮对话最多自动恢复一次 */
    function isWallClockFail(pack) {
      if (!pack) return false;
      var j = pack.j || {};
      if (pack.ok && j.success && j.reply) return false;
      return classifyWallClock(j, pack.status);
    }

    /** 墙钟失败时给用户的可读提示（技术细节仍可进跟踪） */
    function wallClockUserHint() {
      return t(
        "这个问题偏复杂，一次生成超时了。请拆成若干个更小的问题分别提问（例如先问一部分，确认后再问下一部分）。",
        "This question is too complex for one pass (generate timed out). Please split it into a few smaller questions and ask them one by one."
      );
    }

    function applyAssistantPack(pack, notePrefix) {
      clearThinkPulse();
      var j = pack.j || {};
      var badge = formatModelBadge(j.model, want);
      if (pack && pack.resumed) {
        badge = badge + " · " + t("已续取", "resumed");
      }
      var latency = j.latencyMs != null ? " · " + j.latencyMs + "ms" : "";
      var note = formatPipelineNote(j);
      if (notePrefix && note) note = notePrefix + "\n" + note;
      else if (notePrefix) note = notePrefix;
      // R8：服务端回填会话 id（后续轮次沿用同一会话）
      try {
        var pr = j && j.persist ? j.persist : null;
        if (pr && pr.conversation_id) {
          agentConversationId = String(pr.conversation_id);
          reqBody.conversation_id = agentConversationId;
        }
      } catch (eConv) {}
      if (j.success && j.reply) {
        messages[thinkingIdx] = {
          role: "assistant",
          text: String(j.reply),
          model: want,
          modelBadge: badge + latency,
          modelNote: note,
          modelMeta: j.model || null,
        };
        try {
          var qLog = (reqBody && reqBody.message) || "";
          if (qLog && isCompanyCatalogQuery(qLog)) {
            logEnterpriseQa({
              question: qLog,
              reply_text: String(j.reply),
              answer_mode: "prose",
              hits: [],
              intent_catalog: true,
              model_badge: badge,
              enterprise: true,
              source_assistant_message_id:
                (j.persist && j.persist.assistant_message_id) || "",
              qa_id: roundQaUpload ? roundQaUpload.qa_id : "",
              attachments: roundQaUpload
                ? [
                    {
                      attachment_id: roundQaUpload.attachment_id,
                      scope: "qa",
                    },
                  ]
                : [],
              attachFile: attachFile,
              attachName: attachName,
            });
          }
        } catch (eLog) {}
        collapseAgentAfterReplyOnMobile();
      } else {
        var errText = formatFailureDetailLine(j, pack);
        if (!String(j.error || "").trim() && j.upstream) {
          try {
            errText =
              errText +
              " · " +
              JSON.stringify(j.upstream).slice(0, 120);
          } catch (e2) {}
        }
        if (!errText || errText.indexOf("class=") < 0) {
          errText = pack.ok
            ? t("上游返回空内容或无法解析", "Empty or unreadable upstream reply")
            : t("请求失败（无详细错误）", "Request failed (no detail)");
        }
        // 上游错误（host · HTTP status · kind · body 摘要）：
        //   - 不受 wall 门槛约束（额度类 429 不是墙钟失败，也必须看得到）
        //   - 仍受 wantPipelineTrace() 开关约束（D6=A）
        //   - kind 只允许白名单值（防上游把任意串塞进 kind 造成注入）
        //   - body 为空串时（timeout/network）不追加任何 body 片段，不伪造上游文本
        var ue = j.upstreamError;
        if (ue && wantPipelineTrace()) {
          var ueKind = String(ue.kind || "");
          var ueKindAllowed =
            ueKind === "http" ||
            ueKind === "business" ||
            ueKind === "network" ||
            ueKind === "timeout" ||
            ueKind === "stream_frame";
          var ueBody = ue.body ? String(ue.body).slice(0, 200) : "";
          var fc = j.failureClass ? String(j.failureClass) : "";
          var ueText =
            (fc ? "【" + fc + "】 " : "") +
            t("上游", "upstream") +
            " " +
            (ue.host || "?") +
            " · HTTP " +
            (Number(ue.status) || 0) +
            (ueKindAllowed && ueKind ? " · " + ueKind : "") +
            (ueBody ? " · " + ueBody : "");
          note = (note ? note + "\n" : "") + t("上游错误：", "Upstream error: ") + ueText;
        }
        var wall = isWallClockFail(pack) || !!j.wallClockFail;
        var userText = wall
          ? wallClockUserHint()
          : t("调用失败：", "Failed: ") + errText;
        if (wall && errText && wantPipelineTrace()) {
          note = (note ? note + "\n" : "") + t("细节：", "Detail: ") + errText;
        }
        messages[thinkingIdx] = {
          role: "assistant",
          text: userText,
          model: want,
          modelBadge: (badge || "LLM") + latency,
          modelNote: note || messages[thinkingIdx].modelNote || "",
          modelMeta: j.model || null,
        };
      }
      renderThread();
    }

    function postJson(url, body) {
      return fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
        body: JSON.stringify(body),
      }).then(parseLlmResponse);
    }

    function sleepMs(ms) {
      return new Promise(function (resolve) {
        setTimeout(resolve, ms);
      });
    }

    /**
     * 断线后续看 KV 回合（服务端 waitUntil 后台写完）
     */
    function pollLlmTurn(turnId, phone, hooks) {
      hooks = hooks || {};
      var started = Date.now();
      var maxMs = 180000;
      var delay = 1200;
      if (hooks.onResume) hooks.onResume({ turnId: turnId });

      function once() {
        var url =
          "/api/llm-turn?turnId=" +
          encodeURIComponent(turnId) +
          "&phone=" +
          encodeURIComponent(phone || "");
        return fetch(url, { cache: "no-store" })
          .then(function (r) {
            return r
              .json()
              .then(function (j) {
                return { ok: r.ok, status: r.status, j: j };
              })
              .catch(function () {
                return { ok: false, status: r.status, j: null };
              });
          })
          .then(function (pack) {
            var j = (pack && pack.j) || {};
            var turn = j.turn || null;
            if (!pack.ok || !turn) {
              if (Date.now() - started > maxMs) {
                return {
                  ok: false,
                  status: (pack && pack.status) || 0,
                  j: {
                    success: false,
                    error: t(
                      "续看超时：生成可能仍在后台，请稍后重试",
                      "Resume timed out — generation may still be running; try again later"
                    ),
                    turnId: turnId,
                    resumed: true,
                  },
                  resumed: true,
                  turnId: turnId,
                };
              }
              return sleepMs(delay).then(once);
            }
            var partial = String(turn.partialReply || turn.reply || "");
            if (partial && hooks.onDelta) hooks.onDelta(partial);
            if (turn.status === "done") {
              return {
                ok: true,
                status: 200,
                j: {
                  success: true,
                  reply: turn.reply || turn.partialReply || "",
                  model: turn.model || null,
                  upstreamStatus: turn.upstreamStatus,
                  upstreamError: turn.upstreamError,
                  failureClass: turn.failureClass,
                  notes: turn.notes || [],
                  attempts: turn.attempts || [],
                  turnId: turnId,
                  resumed: true,
                },
                resumed: true,
                turnId: turnId,
              };
            }
            if (turn.status === "error") {
              return {
                ok: false,
                status: httpStatusFromFailurePayload(null, turn),
                j: {
                  success: false,
                  error:
                    turn.error ||
                    t("生成失败", "Generation failed"),
                  model: turn.model || null,
                  upstreamStatus: turn.upstreamStatus,
                  upstreamError: turn.upstreamError,
                  failureClass: turn.failureClass,
                  notes: turn.notes || [],
                  attempts: turn.attempts || [],
                  turnId: turnId,
                  resumed: true,
                },
                resumed: true,
                turnId: turnId,
              };
            }
            if (Date.now() - started > maxMs) {
              return {
                ok: false,
                status: 504,
                j: {
                  success: false,
                  error: t(
                    "续看超时：仍在生成中，请稍后重试",
                    "Resume timed out while still generating; try again later"
                  ),
                  reply: partial,
                  turnId: turnId,
                  resumed: true,
                },
                resumed: true,
                turnId: turnId,
              };
            }
            return sleepMs(delay).then(once);
          })
          .catch(function () {
            if (Date.now() - started > maxMs) {
              return {
                ok: false,
                status: 0,
                j: {
                  success: false,
                  error: t("续看失败", "Resume failed"),
                  turnId: turnId,
                  resumed: true,
                },
                resumed: true,
                turnId: turnId,
              };
            }
            return sleepMs(delay).then(once);
          });
      }

      return once();
    }

    /**
     * ③ 生成：优先 WebSocket 会话壳，失败回退 SSE；再断则轮询 /api/llm-turn
     */
    function postLlmChatStream(body, hooks) {
      return postLlmChatWs(body, hooks).catch(function () {
        return postLlmChatSse(body, hooks);
      });
    }

    /** 轻量 WS 会话壳（无 DO）：/api/llm-session */
    function postLlmChatWs(body, hooks) {
      hooks = hooks || {};
      if (typeof WebSocket === "undefined") {
        return Promise.reject(new Error("no WebSocket"));
      }

      return new Promise(function (resolve, reject) {
        var turnId = null;
        var phone = (body && body.phone) || "";
        var donePayload = null;
        var sawDelta = false;
        var settled = false;
        var resuming = false;
        var proto = location.protocol === "https:" ? "wss:" : "ws:";
        var url = proto + "//" + location.host + "/api/llm-session";
        var ws;
        try {
          ws = new WebSocket(url);
        } catch (eOpen) {
          reject(eOpen);
          return;
        }

        var openTimer = setTimeout(function () {
          try {
            ws.close();
          } catch (e) {}
          if (!settled) {
            settled = true;
            reject(new Error("ws open timeout"));
          }
        }, 4000);

        function finish(pack) {
          if (settled) return;
          settled = true;
          clearTimeout(openTimer);
          try {
            ws.close();
          } catch (e2) {}
          resolve(pack);
        }

        function maybeResume(fallbackPack) {
          if (settled || resuming) return;
          resuming = true;
          if (!turnId) {
            finish(fallbackPack);
            return;
          }
          try {
            if (ws.readyState === 1) {
              if (hooks.onResume) hooks.onResume({ turnId: turnId });
              ws.send(
                JSON.stringify({
                  type: "resume",
                  turnId: turnId,
                  phone: phone,
                })
              );
              return;
            }
          } catch (eResume) {}
          pollLlmTurn(turnId, phone, hooks).then(finish);
        }

        function dispatch(ev, data) {
          if (ev === "keepalive" || ev === "pong") return;
          if (ev === "meta") {
            if (data && data.turnId) turnId = String(data.turnId);
            if (hooks.onMeta) hooks.onMeta(data);
          } else if (ev === "note") {
            if (hooks.onNote && data && data.text) hooks.onNote(String(data.text));
          } else if (ev === "delta") {
            sawDelta = true;
            clearThinkPulse();
            if (hooks.onDelta) hooks.onDelta(String((data && data.text) || ""));
          } else if (ev === "done") {
            donePayload = data;
            finish({
              ok: !!donePayload.success,
              status: donePayload.success
                ? 200
                : httpStatusFromFailurePayload(donePayload, null),
              j: donePayload,
              streamed: true,
              viaWs: true,
              sawDelta: sawDelta,
              turnId: turnId,
              resumed: !!(donePayload && donePayload.resumed),
            });
          } else if (ev === "error") {
            donePayload = wsEventErrorPayload(data);
            var errPack = {
              ok: false,
              status: httpStatusFromFailurePayload(data, null),
              j: donePayload,
              streamed: true,
              viaWs: true,
              turnId: turnId,
            };
            if (turnId) {
              maybeResume(errPack);
            } else {
              finish(errPack);
            }
          }
        }

        ws.onopen = function () {
          clearTimeout(openTimer);
          try {
            ws.send(
              JSON.stringify(
                Object.assign({ type: "chat" }, body || {}, { stream: true })
              )
            );
          } catch (eSend) {
            if (!settled) {
              settled = true;
              reject(eSend);
            }
          }
        };

        ws.onmessage = function (ev) {
          var raw = ev && ev.data;
          var msg = null;
          try {
            msg = JSON.parse(raw);
          } catch (eParse) {
            return;
          }
          if (!msg) return;
          dispatch(String(msg.event || ""), msg.data);
        };

        ws.onerror = function () {
          if (settled) return;
          if (turnId) {
            maybeResume({
              ok: false,
              status: 0,
              j: {
                success: false,
                error: t("WebSocket 中断", "WebSocket interrupted"),
                turnId: turnId,
              },
              streamed: true,
              viaWs: true,
              turnId: turnId,
            });
          } else if (!settled) {
            settled = true;
            clearTimeout(openTimer);
            reject(new Error("ws error"));
          }
        };

        ws.onclose = function () {
          if (settled || resuming) return;
          if (donePayload) {
            finish({
              ok: !!donePayload.success,
              status: donePayload.success
                ? 200
                : httpStatusFromFailurePayload(donePayload, null),
              j: donePayload,
              streamed: true,
              viaWs: true,
              sawDelta: sawDelta,
              turnId: turnId,
            });
            return;
          }
          if (turnId) {
            maybeResume({
              ok: false,
              status: 0,
              j: {
                success: false,
                error: t(
                  "WebSocket 关闭但未收到结果",
                  "WebSocket closed without a result"
                ),
                turnId: turnId,
              },
              streamed: true,
              viaWs: true,
              turnId: turnId,
            });
          } else if (!settled) {
            settled = true;
            clearTimeout(openTimer);
            reject(new Error("ws closed early"));
          }
        };
      });
    }

    /**
     * ③ 生成：SSE 流式（WS 不可用时的回退）
     * 流断且已有 turnId 时轮询 /api/llm-turn 续看（服务端 waitUntil 后台写完）
     */
    function postLlmChatSse(body, hooks) {
      hooks = hooks || {};
      var turnId = null;
      var phone = (body && body.phone) || "";

      function maybeResume(fallbackPack) {
        if (!turnId) return Promise.resolve(fallbackPack);
        return pollLlmTurn(turnId, phone, hooks);
      }

      return fetch("/api/llm-chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        cache: "no-store",
        body: JSON.stringify(Object.assign({}, body || {}, { stream: true })),
      }).then(function (r) {
        var ct = String(r.headers.get("Content-Type") || "");
        if (!r.body || ct.indexOf("text/event-stream") < 0) {
          return parseLlmResponse(r);
        }
        var reader = r.body.getReader();
        var decoder = new TextDecoder("utf-8");
        var buf = "";
        var donePayload = null;
        var sawDelta = false;
        var lastStreamFail = null;

        function absorbStreamFail(data) {
          if (!data || typeof data !== "object" || data.success) return;
          lastStreamFail = {
            failureClass: data.failureClass,
            upstreamStatus: data.upstreamStatus,
            upstreamError: data.upstreamError,
            model: data.model,
            wallClockFail: data.wallClockFail,
            error: data.error,
          };
        }

        function dispatchBlock(block) {
          if (!block || block.charAt(0) === ":") return;
          var ev = "message";
          var dataLines = [];
          block.split(/\n/).forEach(function (line) {
            if (line.indexOf("event:") === 0) {
              ev = line.slice(6).trim() || "message";
            } else if (line.indexOf("data:") === 0) {
              dataLines.push(line.slice(5).replace(/^ /, ""));
            }
          });
          if (!dataLines.length) return;
          var raw = dataLines.join("\n");
          var data = null;
          try {
            data = JSON.parse(raw);
          } catch (eParse) {
            return;
          }
          if (ev === "meta") {
            if (data && data.turnId) turnId = String(data.turnId);
            if (hooks.onMeta) hooks.onMeta(data);
          } else if (ev === "note") {
            if (hooks.onNote && data && data.text) hooks.onNote(String(data.text));
          } else if (ev === "delta") {
            sawDelta = true;
            clearThinkPulse();
            if (hooks.onDelta) hooks.onDelta(String((data && data.text) || ""));
          } else if (ev === "done") {
            donePayload = data;
            absorbStreamFail(data);
          } else if (ev === "error") {
            donePayload = {
              success: false,
              error: (data && data.error) || "stream error",
              failureClass: data && data.failureClass,
              upstreamStatus: data && data.upstreamStatus,
              upstreamError: data && data.upstreamError,
              model: data && data.model,
            };
            absorbStreamFail(donePayload);
          }
        }

        function pump() {
          return reader.read().then(function (chunk) {
            if (chunk.value) {
              buf += decoder.decode(chunk.value, { stream: true });
              var parts = buf.split("\n\n");
              buf = parts.pop() || "";
              parts.forEach(dispatchBlock);
            }
            if (chunk.done) {
              if (buf.trim()) dispatchBlock(buf);
              if (donePayload) {
                var doneJ = enrichStreamFailJ(donePayload, lastStreamFail);
                return {
                  ok: !!donePayload.success,
                  status: donePayload.success
                    ? 200
                    : httpStatusFromFailurePayload(doneJ, null),
                  j: doneJ,
                  streamed: true,
                  sawDelta: sawDelta,
                  turnId: turnId,
                };
              }
              return maybeResume({
                ok: false,
                status: r.status || 0,
                j: enrichStreamFailJ(
                  {
                    success: false,
                    error: t(
                      "流式连接结束但未收到结果",
                      "Stream ended without a result"
                    ),
                    turnId: turnId,
                  },
                  lastStreamFail
                ),
                streamed: true,
                turnId: turnId,
              });
            }
            return pump();
          });
        }

        return pump().catch(function (err) {
          var fallback = {
            ok: false,
            status: lastStreamFail && lastStreamFail.upstreamStatus
              ? lastStreamFail.upstreamStatus
              : 0,
            j: enrichStreamFailJ(
              {
                success: false,
                error: String((err && err.message) || err || "stream failed"),
                turnId: turnId,
              },
              lastStreamFail
            ),
            streamed: true,
            turnId: turnId,
          };
          return maybeResume(fallback);
        });
      });
    }

    function isGenerateStageNote(text) {
      return /^⑥/.test(String(text || "").trim());
    }

    function streamChatWithUi(chatBody, baseNotes) {
      var notesAcc = Array.isArray(baseNotes) ? baseNotes.slice() : [];
      return postLlmChatStream(chatBody, {
        onNote: function (text) {
          if (!text) return;
          if (notesAcc.indexOf(text) === -1) notesAcc.push(text);
          if (wantPipelineTrace() || isGenerateStageNote(text)) {
            messages[thinkingIdx].modelNote = formatPipelineNote({
              notes: notesAcc,
            });
            if (isGenerateStageNote(text)) {
              var m = /⑥\s*生成\s*→\s*([^\s·]+)/.exec(String(text)) ||
                /⑥\s*Generate\s*→\s*([^\s·]+)/i.exec(String(text));
              if (m && m[1]) {
                messages[thinkingIdx].modelBadge =
                  (pipeTag || "Auto") +
                  " · " +
                  m[1] +
                  " · " +
                  t("生成中", "generating");
              }
            }
            renderThread();
          }
        },
        onDelta: function (full) {
          messages[thinkingIdx].text = full || "";
          messages[thinkingIdx].modelBadge =
            (pipeTag || "Auto") + " · " + t("生成中", "streaming");
          renderThread();
        },
        onResume: function () {
          notesAcc.push(
            t(
              "连接中断，正在从服务端续取结果…",
              "Connection lost — resuming result from server…"
            )
          );
          messages[thinkingIdx].modelBadge =
            (pipeTag || "Auto") + " · " + t("续取中", "resuming");
          if (wantPipelineTrace()) {
            messages[thinkingIdx].modelNote = formatPipelineNote({
              notes: notesAcc,
            });
          }
          renderThread();
        },
      }).then(function (pack) {
        var cj = (pack && pack.j) || {};
        cj.notes = mergeNotes(notesAcc, cj.notes);
        if (pack && pack.viaWs) {
          cj.notes = mergeNotes(cj.notes, [
            t("③ 经 WebSocket 会话壳推送", "③ Pushed via WebSocket session shell"),
          ]);
        }
        if (pack && pack.resumed) {
          cj.notes = mergeNotes(cj.notes, [t("已续取", "Resumed")]);
        }
        if (pack) pack.j = cj;
        return pack;
      });
    }

    /** Auto：intent →（如需）websearch → llm-chat；墙钟失败则恢复编排一次 */
    function mergeNotes() {
      var out = [];
      for (var i = 0; i < arguments.length; i++) {
        var arr = arguments[i];
        if (!Array.isArray(arr)) continue;
        for (var k = 0; k < arr.length; k++) {
          var n = arr[k];
          if (!n) continue;
          var s = String(n);
          if (out.indexOf(s) === -1) out.push(s);
          if (out.length >= MERGE_NOTES_CAP) return out;
        }
      }
      return out;
    }

    function recoverBannerVerbose(failClass, failReason) {
      var fc = String(failClass || "");
      if (fc === "wall_clock") {
        return t(
          "检测到超时，正在尝试自动拆步；若仍失败，请把问题拆成更小的几问…",
          "Timeout detected — trying auto split; if it still fails, please ask smaller questions…"
        );
      }
      if (fc === "quota") {
        return t(
          "额度不足导致失败，正在尝试自动拆步…",
          "Quota limit hit — trying auto split…"
        );
      }
      if (fc === "upstream_business" || fc === "upstream_http") {
        return t(
          "上游模型返回错误，正在尝试自动拆步…",
          "Upstream model error — trying auto split…"
        );
      }
      if (fc === "config") {
        return t(
          "模型配置不可用，正在尝试自动拆步…",
          "Model configuration issue — trying auto split…"
        );
      }
      if (/timeout|超时/i.test(String(failReason || ""))) {
        return t(
          "检测到超时，正在尝试自动拆步；若仍失败，请把问题拆成更小的几问…",
          "Timeout detected — trying auto split; if it still fails, please ask smaller questions…"
        );
      }
      return t(
        "调用失败，正在尝试自动拆步…",
        "Generate failed — trying auto split…"
      );
    }

    function syncPersistConversationFromPack(pack) {
      try {
        var j = pack && pack.j;
        var pr = j && j.persist;
        var cid = pr && pr.conversation_id;
        if (cid) {
          agentConversationId = String(cid);
          reqBody.conversation_id = agentConversationId;
        }
      } catch (eSyncConv) {}
    }

    function runRecoverPlan(ctx) {
      ctx = ctx && typeof ctx === "object" ? ctx : {};
      var intentObj = ctx.intentObj || null;
      var webCtx = ctx.webCtx || "";
      var allNotes = Array.isArray(ctx.allNotes)
        ? ctx.allNotes.slice(0, MERGE_NOTES_CAP)
        : [];
      var failReason = ctx.failReason || "";
      var failStatus = ctx.failStatus || 0;
      var generateFailClass = String(ctx.failClass || "");
      var failClass = generateFailClass;

      setThinkingBusy(4, {
        verbose: recoverBannerVerbose(generateFailClass, failReason),
        badge: pipeTag + " · 恢复",
      });

      // 打点可失败忽略
      var logP = postJson("/api/llm-recover-log", {
        phone: reqBody.phone,
        reason: failReason,
        phase: "generate",
        status: failStatus,
        messageSnippet: String(reqBody.message || "").slice(0, 120),
      }).catch(function () {
        return null;
      });

      return logP
        .then(function () {
          setThinkingBusy(4, {
            verbose: t(
              "恢复：正在规划分步…",
              "Recovery: planning steps…"
            ),
            badge: pipeTag + " · 规划",
          });
          return postJson("/api/llm-plan", {
            phone: reqBody.phone,
            message: reqBody.message,
            lang: reqBody.lang,
            failReason: failReason,
            hasWebCtx: !!webCtx,
            webCtx: webCtx ? String(webCtx).slice(0, 500) : "",
            intent: intentObj,
            systemSettings: reqBody.systemSettings,
          });
        })
        .then(function (planPack) {
          var pj = (planPack && planPack.j) || {};
          allNotes = mergeNotes(allNotes, pj.notes);
          allNotes.push(
            t(
              "⟳ 失败恢复编排（最多自动一次）",
              "⟳ Recovery orchestration (once per turn)"
            )
          );
          if (want && want !== "auto") {
            allNotes.push(
              t(
                "恢复：原选 " + want + " 不可用，生成改用 auto",
                "Recovery: pinned " + want + " unavailable — generate uses auto"
              )
            );
          }
          if (wantPipelineTrace()) {
            messages[thinkingIdx].modelNote = formatPipelineNote({
              notes: allNotes,
            });
          }
          var steps = Array.isArray(pj.steps) ? pj.steps : [];
          if (!steps.length) {
            var planFailClass =
              pj.failureClass || generateFailClass || "unknown";
            applyAssistantPack(
              {
                ok: false,
                status: planPack && planPack.status,
                j: {
                  success: false,
                  failureClass: planFailClass,
                  wallClockFail: planFailClass === "wall_clock",
                  upstreamStatus: pj && pj.upstreamStatus,
                  upstreamError: pj && pj.upstreamError,
                  error:
                    (pj && pj.error) ||
                    failReason ||
                    t("恢复规划失败", "Recovery plan failed"),
                  notes: allNotes,
                },
              },
              ""
            );
            return null;
          }

          var i = 0;
          function nextStep() {
            if (i >= steps.length) {
              var endClass = generateFailClass || "unknown";
              applyAssistantPack(
                {
                  ok: false,
                  j: {
                    success: false,
                    failureClass: endClass,
                    wallClockFail: endClass === "wall_clock",
                    error: t(
                      "恢复分步已执行完毕但仍无有效回答",
                      "Recovery steps finished without a usable answer"
                    ),
                    notes: allNotes,
                  },
                },
                ""
              );
              return null;
            }
            var step = steps[i] || {};
            var op = String(step.op || "").toLowerCase();
            var stepNo = i + 1;
            i += 1;

            if (op === "websearch") {
              if (webCtx) {
                allNotes.push(
                  t(
                    "恢复取舍：已有联网材料，跳过本步 websearch",
                    "Recovery prune: skip websearch (material already present)"
                  )
                );
                if (wantPipelineTrace()) {
                  messages[thinkingIdx].modelNote = formatPipelineNote({
                    notes: allNotes,
                  });
                  renderThread();
                }
                return nextStep();
              }
              setThinkingBusy(4, {
                minor: stepNo,
                verbose: t(
                  "恢复 " + stepNo + "/" + steps.length + "：联网检索…",
                  "Recovery " + stepNo + "/" + steps.length + ": web search…"
                ),
                badge: pipeTag + " · 恢复搜网",
              });
              return postJson("/api/llm-websearch", Object.assign(
                {},
                {
                  phone: reqBody.phone,
                  message: step.query || reqBody.message,
                  lang: reqBody.lang,
                  intent: intentObj, // 透传 null，禁止伪造 tier/web
                  forceWeb: true,
                  systemSettings: reqBody.systemSettings,
                  history: reqBody.history,
                },
                clientContextFields()
              )).then(function (webPack) {
                var wj = (webPack && webPack.j) || {};
                allNotes = mergeNotes(allNotes, wj.notes);
                return runWebIntelLoopAfterWebsearch(webPack, reqBody, null).then(
                  function (loopInfo) {
                    allNotes = mergeNotes(allNotes, loopInfo.notes || []);
                    if (loopInfo.webCtx) webCtx = loopInfo.webCtx;
                    else if (wj.webCtx) webCtx = wj.webCtx;
                    if (wantPipelineTrace()) {
                      messages[thinkingIdx].modelNote = formatPipelineNote({
                        notes: allNotes,
                      });
                      renderThread();
                    }
                    return nextStep();
                  }
                );
              });
            }

            if (op === "generate") {
              setThinkingBusy(4, {
                minor: stepNo,
                verbose: t(
                  "恢复 " + stepNo + "/" + steps.length + "：生成…",
                  "Recovery " + stepNo + "/" + steps.length + ": generate…"
                ),
                badge: pipeTag + " · 恢复生成",
              });
              if (wantPipelineTrace()) {
                messages[thinkingIdx].modelNote = formatPipelineNote({
                  notes: allNotes,
                });
                renderThread();
              }
              var chatMsg = reqBody.message;
              if (step.focus) {
                chatMsg =
                  String(reqBody.message || "") +
                  "\n\n" +
                  t("【本步焦点】", "[Step focus] ") +
                  step.focus;
              }
              var recoverAuto =
                pj.recoverUseAuto !== false &&
                !(
                  reqBody.systemSettings &&
                  (reqBody.systemSettings.llmRecoverUseAuto === false ||
                    reqBody.systemSettings.llmRecoverUseAuto === 0)
                );
              var recoveryModelId = recoverAuto ? "auto" : want;
              if (!recoverAuto && want && want !== "auto") {
                allNotes.push(
                  t(
                    "恢复：LLM_RECOVER_USE_AUTO 已关，生成沿用原选 " + want,
                    "Recovery: LLM_RECOVER_USE_AUTO off — generate stays on " +
                      want
                  )
                );
              }
              return postLlmChatStream(
                {
                  phone: reqBody.phone,
                  message: chatMsg,
                  modelId: recoveryModelId,
                  recoveryGenerate: true,
                  fallbackModelId: want,
                  lang: reqBody.lang,
                  ocr: reqBody.ocr,
                  systemSettings: reqBody.systemSettings,
                  intent: intentObj, // 透传 null，禁止伪造 tier/web
                  webProvided: true,
                  webCtx: webCtx || "",
                  catalogItems: ctx.catalogItems || [],
                  history: reqBody.history,
                  // R8：恢复重试沿用同一会话 / 同一条 message（幂等，不新建用户行）
                  conversation_id: agentConversationId || reqBody.conversation_id || "",
                  message_id: reqBody.message_id,
                  attachments: reqBody.attachments,
                },
                {
                  onDelta: function (full) {
                    clearThinkPulse();
                    messages[thinkingIdx].text = full || "";
                    messages[thinkingIdx].modelBadge =
                      pipeTag + " · " + t("恢复生成中", "recovery streaming");
                    renderThread();
                  },
                }
              ).then(function (chatPack) {
                var cj = (chatPack && chatPack.j) || {};
                cj.notes = mergeNotes(allNotes, cj.notes);
                chatPack.j = cj;
                if (cj.success && cj.reply) {
                  applyAssistantPack(chatPack, "");
                  return null;
                }
                // 本步生成仍失败：若还是墙钟且还有后续步骤则继续；否则结束
                allNotes.push(
                  t(
                    "恢复生成失败：" + formatFailureDetailLine(cj, chatPack),
                    "Recovery generate failed: " +
                      formatFailureDetailLine(cj, chatPack)
                  )
                );
                if (i < steps.length) return nextStep();
                if (!cj.failureClass) {
                  cj.failureClass =
                    cj.failureClass ||
                    (isWallClockFail(chatPack)
                      ? "wall_clock"
                      : generateFailClass || "unknown");
                }
                if (cj.failureClass === "wall_clock") {
                  cj.wallClockFail = true;
                } else if (isWallClockFail(chatPack)) {
                  cj.wallClockFail = classifyWallClock(cj, chatPack.status);
                }
                chatPack.j = cj;
                applyAssistantPack(chatPack, "");
                return null;
              });
            }

            allNotes.push(
              t("跳过未知步骤 op=" + op, "Skip unknown step op=" + op)
            );
            return nextStep();
          }

          return nextStep();
        });
    }

    var chain = prepareAttachments()
      .then(function () {
        return usePipe
          ? postJson("/api/llm-intent", Object.assign(
              {},
              {
                phone: reqBody.phone,
                message: reqBody.message,
                lang: reqBody.lang,
                ocr: reqBody.ocr,
                systemSettings: reqBody.systemSettings,
                // P2：小流量由服务端 rollout / plannerEnabled 决定
                planner: 1,
              },
              clientContextFields()
            )).then(function (intentPack) {
              var ij = intentPack.j || {};
              var allNotes = mergeNotes(ij.notes);
              if (allNotes.length && wantPipelineTrace()) {
                messages[thinkingIdx].modelNote = formatPipelineNote({
                  notes: allNotes,
                });
              }
              if (!intentPack.ok || ij.success === false) {
                applyAssistantPack(intentPack, "");
                return null;
              }

              if (ij.plan && ij.fallback !== true) {
                return runPlannerAutoFlow(
                  ij,
                  reqBody,
                  thinkingIdx,
                  pipeTag,
                  allNotes,
                  clearThinkPulse,
                  streamChatWithUi,
                  postJson,
                  mergeNotes
                );
              }

              var intentObj = ij.intent || null;
              var intentCatalog = !!(intentObj && intentObj.catalog);
              var companyCatalog =
                intentCatalog || isCompanyCatalogQuery(reqBody.message || "");
              var needWeb =
                !companyCatalog &&
                (!!(intentObj && intentObj.web) ||
                  /最新|今天|新闻|实时|股价|天气|latest|today|news/i.test(
                    reqBody.message || ""
                  ));
              if (companyCatalog && intentObj) {
                intentObj = Object.assign({}, intentObj, {
                  catalog: true,
                  web: false,
                });
                allNotes.push(
                  t(
                    "① 通道 catalog → 跳过联网，改用产品目录",
                    "① Channel catalog → skip web, use site catalog"
                  )
                );
              }

              setThinkingBusy(needWeb ? 2 : 3, {
                verbose: needWeb
                  ? t("② 正在联网检索…", "② Searching the web…")
                  : companyCatalog
                    ? t("③ 正在查询产品目录…", "③ Querying site catalog…")
                    : t("③ 正在生成回答…", "③ Generating answer…"),
                badge: needWeb
                  ? pipeTag + " · ②搜网"
                  : companyCatalog
                    ? pipeTag + " · 目录"
                    : pipeTag + " · ③生成",
              });

              var afterWeb = Promise.resolve({
                webCtx: "",
                webNote: null,
                webSkipped: "not_needed",
                notes: [],
              });

              if (needWeb) {
                afterWeb = postJson("/api/llm-websearch", Object.assign(
                  {},
                  {
                    phone: reqBody.phone,
                    message: reqBody.message,
                    lang: reqBody.lang,
                    intent: intentObj,
                    systemSettings: reqBody.systemSettings,
                    history: reqBody.history,
                  },
                  clientContextFields()
                )).then(function (webPack) {
                  var wj = webPack.j || {};
                  allNotes = mergeNotes(allNotes, wj.notes);
                  if (wantPipelineTrace()) {
                    messages[thinkingIdx].modelNote = formatPipelineNote({
                      notes: allNotes,
                    });
                    renderThread();
                  }
                  if (!webPack.ok || wj.success === false) {
                    allNotes.push(
                      t(
                        "② 搜网请求失败，将无联网材料继续③生成",
                        "② Websearch failed; continue to ③ generate without web"
                      )
                    );
                    return {
                      webCtx: "",
                      webSkipped: "request_failed",
                      notes: wj.notes || [],
                    };
                  }
                  return runWebIntelLoopAfterWebsearch(
                    webPack,
                    reqBody,
                    abortSignal
                  ).then(function (loopInfo) {
                    return {
                      webCtx:
                        typeof loopInfo.webCtx === "string"
                          ? loopInfo.webCtx
                          : "",
                      webSkipped: loopInfo.webSkipped || wj.skipped || null,
                      notes: mergeNotes(wj.notes || [], loopInfo.notes || []),
                      webSearch: loopInfo.webSearch || wj.webSearch || null,
                      webPack: loopInfo.webPack || wj.webPack || null,
                    };
                  });
                });
              }

              return afterWeb.then(function (webInfo) {
                var catalogWait = Promise.resolve(catalogPromise || []);
                if (companyCatalog) {
                  catalogWait = catalogWait.then(function (items) {
                    if (items && items.length) return items;
                    if (lastCatalogMeta && lastCatalogMeta.gold) {
                      return items || [];
                    }
                    return searchCatalogForShowcase(reqBody.message || "", {
                      forceBrowse: true,
                    });
                  });
                }
                return catalogWait.then(function (catalogItems) {
                  var gold = lastCatalogMeta && lastCatalogMeta.gold;
                  if (gold && gold.reply_text && !(catalogItems && catalogItems.length)) {
                    var goldText = String(gold.reply_text);
                    allNotes.push(
                      t(
                        "③ 黄金标准答命中（无展区条目）",
                        "③ Gold QA hit (no showcase items)"
                      )
                    );
                    clearThinkPulse();
                    messages[thinkingIdx] = {
                      role: "assistant",
                      text: goldText,
                      model: "auto",
                      modelBadge: pipeTag + " · 标准答",
                      modelNote: wantPipelineTrace()
                        ? formatPipelineNote({ notes: allNotes })
                        : "",
                    };
                    renderThread();
                    logEnterpriseQa({
                      question: reqBody.message || "",
                      reply_text: goldText,
                      answer_mode: "gold",
                      hits: [],
                      category: gold.category,
                      intent_catalog: true,
                      intent_tier: intentObj && intentObj.tier,
                      model_badge: pipeTag + " · 标准答",
                      enterprise: true,
                      qa_id: roundQaUpload ? roundQaUpload.qa_id : "",
                      attachments: roundQaUpload
                        ? [
                            {
                              attachment_id: roundQaUpload.attachment_id,
                              scope: "qa",
                            },
                          ]
                        : [],
                      attachFile: attachFile,
                      attachName: attachName,
                    });
                    collapseAgentAfterReplyOnMobile();
                    return null;
                  }
                  if (catalogItems && catalogItems.length) {
                    allNotes.push(
                      gold
                        ? t(
                            "③ 黄金标准答 + 主展区",
                            "③ Gold QA + showcase"
                          )
                        : t(
                            "③ 目录命中 → 主展区展示，对话仅短提示",
                            "③ Catalog hits → showcase; short chat tip only"
                          )
                    );
                    if (wantPipelineTrace()) {
                      messages[thinkingIdx].modelNote = formatPipelineNote({
                        notes: allNotes,
                      });
                    }
                    clearThinkPulse();
                    var tipText =
                      gold && gold.reply_text
                        ? String(gold.reply_text)
                        : t(
                            "相关产品/方案已在左侧展示区列出，点击缩略图可查看详情。",
                            "Matching products/solutions are in the showcase — tap a thumbnail for details."
                          );
                    messages[thinkingIdx] = {
                      role: "assistant",
                      text: tipText,
                      model: "auto",
                      modelBadge: gold ? pipeTag + " · 标准答" : pipeTag + " · 目录",
                      modelNote: wantPipelineTrace()
                        ? formatPipelineNote({ notes: allNotes })
                        : "",
                    };
                    renderThread();
                    logEnterpriseQa({
                      question: reqBody.message || "",
                      reply_text: tipText,
                      answer_mode: gold ? "gold" : "showcase_pointer",
                      hits: catalogItems,
                      category: gold && gold.category,
                      intent_catalog: true,
                      intent_tier: intentObj && intentObj.tier,
                      model_badge: gold ? pipeTag + " · 标准答" : pipeTag + " · 目录",
                      enterprise: true,
                      qa_id: roundQaUpload ? roundQaUpload.qa_id : "",
                      attachments: roundQaUpload
                        ? [
                            {
                              attachment_id: roundQaUpload.attachment_id,
                              scope: "qa",
                            },
                          ]
                        : [],
                      attachFile: attachFile,
                      attachName: attachName,
                    });
                    collapseAgentAfterReplyOnMobile();
                    return null;
                  }
                  if (companyCatalog) {
                    allNotes.push(
                      t(
                        "③ 目录无命中 → 短提示（不联网）",
                        "③ No catalog hits → short tip (no web)"
                      )
                    );
                    if (wantPipelineTrace()) {
                      messages[thinkingIdx].modelNote = formatPipelineNote({
                        notes: allNotes,
                      });
                    }
                    clearThinkPulse();
                    var missText = t(
                      "目录里暂未匹配到相关产品/方案。请确认产品目录有已启用条目；若刚录入，可在运维里点「重建向量索引」后再试。",
                      "No matching catalog items. Ensure active catalog entries exist; after edits, rebuild the vector index."
                    );
                    messages[thinkingIdx] = {
                      role: "assistant",
                      text: missText,
                      model: "auto",
                      modelBadge: pipeTag + " · 目录",
                      modelNote: wantPipelineTrace()
                        ? formatPipelineNote({ notes: allNotes })
                        : "",
                    };
                    renderThread();
                    logEnterpriseQa({
                      question: reqBody.message || "",
                      reply_text: missText,
                      answer_mode: "catalog_miss",
                      hits: [],
                      intent_catalog: true,
                      intent_tier: intentObj && intentObj.tier,
                      model_badge: pipeTag + " · 目录",
                      enterprise: true,
                      qa_id: roundQaUpload ? roundQaUpload.qa_id : "",
                      attachments: roundQaUpload
                        ? [
                            {
                              attachment_id: roundQaUpload.attachment_id,
                              scope: "qa",
                            },
                          ]
                        : [],
                      attachFile: attachFile,
                      attachName: attachName,
                    });
                    collapseAgentAfterReplyOnMobile();
                    return null;
                  }

                  setThinkingBusy(3, {
                    verbose: t("③ 正在生成回答…", "③ Generating answer…"),
                    badge: pipeTag + " · ③生成",
                  });
                  if (wantPipelineTrace()) {
                    messages[thinkingIdx].modelNote = formatPipelineNote({
                      notes: allNotes,
                    });
                    renderThread();
                  }

                  var chatBody = Object.assign({}, reqBody, {
                    intent: intentObj,
                    webProvided: true,
                    webCtx: webInfo.webCtx || "",
                    webSkipped: webInfo.webSkipped || null,
                    webSearch: webInfo.webSearch || null,
                    webPack: webInfo.webPack || null,
                    catalogItems: [],
                  });

                  var afterChat;
                  if (wantForceFailGenerate()) {
                    allNotes.push(
                      t(
                        "③ 调试：强制模拟生成墙钟失败（llmForceFailGenerate=1）",
                        "③ Debug: force-simulate generate wall-clock fail (llmForceFailGenerate=1)"
                      )
                    );
                    afterChat = Promise.resolve({
                      ok: false,
                      status: 502,
                      j: {
                        success: false,
                        wallClockFail: true,
                        error: t(
                          "（调试）强制模拟 Cloudflare HTML 502，用于测试失败恢复编排",
                          "(debug) Forced Cloudflare HTML 502 to test recovery orchestration"
                        ),
                        notes: allNotes.slice(),
                      },
                    });
                  } else {
                    afterChat = streamChatWithUi(chatBody, allNotes);
                  }

                  return afterChat.then(function (chatPack) {
                    var cj = chatPack.j || {};
                    cj.notes = mergeNotes(allNotes, cj.notes);
                    chatPack.j = cj;
                    if (cj.success && cj.reply) {
                      applyAssistantPack(chatPack, "");
                      return null;
                    }
                    if (isWallClockFail(chatPack)) {
                      syncPersistConversationFromPack(chatPack);
                      return runRecoverPlan({
                        intentObj: intentObj,
                        webCtx: chatBody.webCtx || "",
                        allNotes: cj.notes || allNotes,
                        failReason: cj.error || "",
                        failStatus: chatPack.status || 0,
                        failClass: cj.failureClass || "",
                        catalogItems: catalogItems || [],
                      });
                    }
                    applyAssistantPack(chatPack, "");
                    return null;
                  });
                });
              });
            })
          : Promise.resolve(catalogPromise || []).then(function (catalogItems) {
              return streamChatWithUi(
                Object.assign({}, reqBody, {
                  catalogItems: catalogItems || [],
                }),
                []
              ).then(function (pack) {
                applyAssistantPack(pack, "");
              });
            });
      });

    chain.catch(function (err) {
      clearThinkPulse();
      messages[thinkingIdx] = {
        role: "assistant",
        text:
          t("网络错误：", "Network error: ") +
          String((err && err.message) || err),
        model: want,
        modelBadge: formatModelBadge(null, want),
        modelNote: messages[thinkingIdx] && messages[thinkingIdx].modelNote,
      };
      renderThread();
    });
  }

  function closePlusMenuSafe() {
    if (root && typeof root._aiClosePlusMenu === "function") root._aiClosePlusMenu();
  }

  function dispatchAgentVisible() {
    try {
      document.dispatchEvent(
        new CustomEvent("hzdv:agent-visible", {
          detail: { visible: !!visible, opened: !!opened },
        })
      );
    } catch (e) {}
  }

  // 前端先用内置同义词；启动后拉 D1 表覆盖（/api/catalog-public?synonyms=1）
  var synonymMapCache = null;
  var agentSessionId =
    "s" +
    String(Date.now()) +
    Math.random().toString(16).slice(2, 8);
  /** 最近一次目录检索的附加信息（黄金答等） */
  var lastCatalogMeta = { mode: "", gold: null };
  var OUR_SITE =
    /你们|咱们|咱家|贵司|本公司|本站|迪微|HZDV|hzdv|贵公司|你们公司/i;
  var BROWSE_ASK =
    /有什么|有哪些|都有什么|介绍一下|看看|列一下|展示一下|有没有|能否介绍|想了解/;
  var SHOWCASE_NAV =
    /回到|返回|再看|再来|换回|换成|换到|换个|切换|切到|打开|展示|列表|缩略图|主展区|目录页|看下|看一下|换/;
  var DEFAULT_CATALOG_MAP = {
    product: ["产品", "单品", "设备", "阀门", "仪表", "模块", "配件", "货品", "商品"],
    solution: [
      "方案",
      "系统集成",
      "成套",
      "产线",
      "装配线",
      "集成系统",
      "交钥匙",
    ],
    case: ["案例", "例子", "实例", "应用案例", "成功案例", "项目案例", "样板"],
    service: [
      "服务",
      "售后",
      "质保",
      "保修",
      "维修",
      "培训",
      "安装调试",
      "技术支持",
      "售后服务",
      "客户服务",
    ],
  };
  var DEFAULT_CATALOG_NOUN =
    /产品|单品|设备|阀门|仪表|模块|配件|型号|货品|商品|方案|系统集成|成套|产线|装配线|集成系统|交钥匙|案例|例子|实例|应用案例|成功案例|项目案例|服务|售后|质保|保修|维修|培训|技术支持|目录|型号库/;

  var CATALOG_KIND_KEYS = ["product", "solution", "case", "service"];

  function escapeRegExp(s) {
    return String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function activeSynonymMap() {
    return synonymMapCache || DEFAULT_CATALOG_MAP;
  }

  function catalogNounRegex() {
    var map = activeSynonymMap();
    var terms = [];
    CATALOG_KIND_KEYS.forEach(function (k) {
      (map[k] || []).forEach(function (a) {
        var t = String(a || "").trim();
        if (t && terms.indexOf(t) < 0) terms.push(t);
      });
    });
    terms.push("目录", "型号库", "型号");
    terms.sort(function (a, b) {
      return b.length - a.length;
    });
    if (!terms.length) return DEFAULT_CATALOG_NOUN;
    try {
      return new RegExp(terms.map(escapeRegExp).join("|"));
    } catch (e) {
      return DEFAULT_CATALOG_NOUN;
    }
  }

  /** @returns {"product"|"solution"|"case"|"service"|null} */
  function detectCatalogKind(message) {
    var s = String(message || "").trim();
    if (!s) return null;
    var map = activeSynonymMap();
    var best = null;
    var bestIdx = Infinity;
    CATALOG_KIND_KEYS.forEach(function (kind) {
      (map[kind] || []).forEach(function (a) {
        var t = String(a || "").trim();
        if (!t) return;
        var idx = s.toLowerCase().indexOf(t.toLowerCase());
        if (idx >= 0 && idx < bestIdx) {
          bestIdx = idx;
          best = kind;
        }
      });
    });
    return best;
  }

  function ensureSynonymMap() {
    if (synonymMapCache) return Promise.resolve(synonymMapCache);
    return fetch("/api/catalog-public?synonyms=1", { cache: "no-store" })
      .then(function (r) {
        return r.json();
      })
      .then(function (j) {
        if (j && j.success && j.synonyms) synonymMapCache = j.synonyms;
        return synonymMapCache;
      })
      .catch(function () {
        return null;
      });
  }

  function isShortCatalogNav(s) {
    return /^(请|帮我|给我)?(再)?(看|换|切|回|返|打开|展示)?(到|回|成|个)?(本站|你们|咱们|公司)?(的)?(产品|方案|案例|服务|系统集成|售后|质保|培训)(展示页面|展示页|展示区|展示|列表|页面|页|目录|缩略图|说明)?(吧|啊|呀|呢|吗)?[？?！!\.。]*$/i.test(
      String(s || "").trim()
    );
  }

  function isBrowseCatalogQuery(message) {
    var s = String(message || "").trim();
    if (!s) return false;
    var noun = catalogNounRegex();
    var kind = detectCatalogKind(s);
    if (BROWSE_ASK.test(s) && noun.test(s)) return true;
    if (noun.test(s) && /(列表|一览|目录|清单)/.test(s)) return true;
    if (OUR_SITE.test(s) && BROWSE_ASK.test(s)) return true;
    if (kind && SHOWCASE_NAV.test(s)) return true;
    if (isShortCatalogNav(s)) return true;
    return false;
  }

  function isCompanyCatalogQuery(message) {
    var s = String(message || "").trim();
    if (!s) return false;
    if (isBrowseCatalogQuery(s)) return true;
    var noun = catalogNounRegex();
    var kind = detectCatalogKind(s);
    if (OUR_SITE.test(s) && noun.test(s)) return true;
    if (BROWSE_ASK.test(s) && noun.test(s)) return true;
    if (kind && SHOWCASE_NAV.test(s)) return true;
    if (isShortCatalogNav(s)) return true;
    if (
      /(有没有|有吗|推荐|适合|用于).{0,20}(装配|产线|阀门|仪表|洁净|模块|工位)/.test(
        s
      )
    ) {
      return true;
    }
    if (
      /(售后|质保|保修|维修|培训|安装调试|技术支持|怎么保修|保修多久|如何报修)/.test(
        s
      )
    ) {
      return true;
    }
    return false;
  }

  function filterItemsByKind(items, kind) {
    if (!kind || kind === "service" || !items || !items.length) {
      return items || [];
    }
    return items.filter(function (it) {
      return String((it && it.kind) || "product") === kind;
    });
  }

  /**
   * 企业问答打点（失败静默）；仅企业相关
   *
   * R8：QA 附件唯一来源=scope=qa 上传（P1）。
   * - payload.attachments 携带 qa scope 引用 + payload.qa_id（上传时服务端预生成）
   * - 未双传（预判失误）→ 服务端 400 ATTACH_SCOPE_MISMATCH → 兜底补传 scope=qa 后重打
   */
  function logEnterpriseQa(payload) {
    try {
      var phone = currentPhone();
      if (!phone || !payload || !payload.question) return;
      var body = {
        phone: phone,
        question: String(payload.question || "").slice(0, 4000),
        reply_text: String(payload.reply_text || "").slice(0, 8000),
        answer_mode: payload.answer_mode || "prose",
        hits: Array.isArray(payload.hits) ? payload.hits : [],
        category: payload.category || undefined,
        intent_catalog: payload.intent_catalog !== false,
        intent_tier: payload.intent_tier,
        session_id: agentSessionId,
        model_badge: payload.model_badge || "",
        locale: global.currentLang === "en" ? "en" : "zh",
        enterprise: !!payload.enterprise,
      };
      var atts = Array.isArray(payload.attachments) ? payload.attachments : [];
      if (atts.length) body.attachments = atts;
      if (payload.qa_id) body.qa_id = String(payload.qa_id);
      if (payload.source_assistant_message_id)
        body.source_assistant_message_id = String(payload.source_assistant_message_id);

      function postQa() {
        return fetch("/api/agent-qa-log", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          cache: "no-store",
          body: JSON.stringify(body),
        })
          .then(function (r) {
            return r
              .json()
              .catch(function () {
                return {};
              })
              .then(function (j) {
                return { ok: r.ok, status: r.status, j: j || {} };
              });
          })
          .catch(function () {
            return { ok: false, status: 0, j: {} };
          });
      }

      postQa()
        .then(function (pack) {
          if (pack.ok) return null;
          var code = String((pack.j && pack.j.code) || "");
          // P1 兜底：预判失误 → 补传 scope=qa 后重打
          if (
            code !== "ATTACH_SCOPE_MISMATCH" ||
            !payload.attachFile ||
            agentQaScopeBlocked
          ) {
            return null;
          }
          return uploadAgentAttachment(payload.attachFile, {
            scope: "qa",
            side: "q",
            name: payload.attachName || "",
          }).then(function (qaPack) {
            if (!qaPack.ok || !qaPack.j || !qaPack.j.attachment_id) {
              if (
                String((qaPack.j && qaPack.j.code) || "") ===
                "QA_SCOPE_EPHEMERAL_REJECTED"
              ) {
                agentQaScopeBlocked = true;
              }
              return null;
            }
            body.qa_id = String(qaPack.j.qa_id || "");
            body.attachments = [
              {
                attachment_id: String(qaPack.j.attachment_id),
                scope: "qa",
              },
            ];
            return postQa();
          });
        })
        .catch(function () {});
    } catch (e) {}
  }

  /** @returns {Promise<object[]>} */
  function searchCatalogForShowcase(query, opts) {
    var q = String(query || "").trim();
    lastCatalogMeta = { mode: "", gold: null };
    if (!q) return Promise.resolve([]);
    var forceBrowse = !!(opts && opts.forceBrowse);
    return ensureSynonymMap().then(function () {
      var browse = forceBrowse || isBrowseCatalogQuery(q);
      var kind = detectCatalogKind(q);
      var kindQs = kind ? "&kind=" + encodeURIComponent(kind) : "";
      var url = browse
        ? "/api/catalog-public?browse=1&topK=20" + kindQs
        : "/api/catalog-public?q=" +
          encodeURIComponent(q) +
          "&topK=8" +
          kindQs;
      return fetch(url, { cache: "no-store" })
        .then(function (r) {
          return r.json();
        })
        .then(function (j) {
          if (j && j.mode === "qa_gold" && j.gold) {
            lastCatalogMeta = { mode: "qa_gold", gold: j.gold };
            var goldItems = Array.isArray(j.items) ? j.items : [];
            if (goldItems.length) {
              try {
                if (
                  global.SolutionShowcase &&
                  typeof global.SolutionShowcase.showHits === "function"
                ) {
                  global.SolutionShowcase.showHits(goldItems, q);
                }
              } catch (eShow) {}
            }
            return goldItems;
          }
          var items = j && Array.isArray(j.items) ? j.items : [];
          items = filterItemsByKind(items, kind);
          if (
            (!j || j.success === false || !items.length) &&
            !browse &&
            isCompanyCatalogQuery(q)
          ) {
            return fetch(
              "/api/catalog-public?browse=1&topK=20" + kindQs,
              { cache: "no-store" }
            )
              .then(function (r2) {
                return r2.json();
              })
              .then(function (j2) {
                var list = j2 && Array.isArray(j2.items) ? j2.items : [];
                return filterItemsByKind(list, kind);
              })
              .catch(function () {
                return [];
              });
          }
          lastCatalogMeta = {
            mode: (j && j.mode) || "",
            gold: null,
          };
          return items;
        })
        .then(function (items) {
          if (items && items.length && lastCatalogMeta.mode !== "qa_gold") {
            try {
              if (
                global.SolutionShowcase &&
                typeof global.SolutionShowcase.showHits === "function"
              ) {
                global.SolutionShowcase.showHits(items, q);
              }
            } catch (eShow) {
              try {
                console.warn("[catalog] showcase render failed", eShow);
              } catch (eLog) {}
            }
            try {
              document.dispatchEvent(
                new CustomEvent("hzdv:catalog-hits", {
                  detail: { query: q, items: items, kind: kind },
                })
              );
            } catch (e2) {}
          }
          return items || [];
        })
        .catch(function () {
          return [];
        });
    });
  }

  function showLauncher() {
    ensureDom();
    renderCopy();
    visible = true;
    opened = false;
    root.classList.add("is-visible");
    root.classList.remove("is-open");
    closeModelMenu();
    closePlusMenuSafe();
    syncChattingClass();
    root.setAttribute("aria-hidden", "false");
    syncNavActive();
    dispatchAgentVisible();
  }

  function isNarrowPhone() {
    try {
      if (window.matchMedia && window.matchMedia("(max-width: 768px)").matches) {
        return true;
      }
    } catch (e) {}
    var w = 0;
    try {
      w =
        (window.visualViewport && window.visualViewport.width) ||
        document.documentElement.clientWidth ||
        window.innerWidth ||
        0;
    } catch (e2) {
      w = Number(window.innerWidth) || 0;
    }
    if (Number(w) <= 768) return true;
    try {
      var sc = document.getElementById("site-content");
      if (
        sc &&
        document.body.classList.contains("workspace-agent-open") &&
        window.getComputedStyle(sc).display === "none"
      ) {
        return true;
      }
    } catch (e3) {}
    return false;
  }

  function cancelMobileCollapse() {
    if (mobileCollapseTimer) {
      clearTimeout(mobileCollapseTimer);
      mobileCollapseTimer = null;
    }
  }

  /** 窄屏（含 Mac 缩窗口 ≤768px）答完后立刻收起 Agent，露出主展区 */
  function collapseAgentAfterReplyOnMobile() {
    cancelMobileCollapse();
    if (!isNarrowPhone()) return;
    mobileCollapseTimer = setTimeout(function () {
      mobileCollapseTimer = null;
      hideAll();
    }, 80);
  }

  function hideAll() {
    cancelMobileCollapse();
    visible = false;
    opened = false;
    try {
      if (asrMic && asrMic.recording) stopMicCapture();
    } catch (e0) {}
    try {
      closeModelMenu();
    } catch (e1) {}
    try {
      closePlusMenuSafe();
    } catch (e2) {}
    try {
      closeLightbox();
    } catch (e3) {}
    try {
      clearAttachment();
    } catch (e4) {}
    if (root) {
      root.classList.remove("is-visible", "is-open");
      root.setAttribute("aria-hidden", "true");
    }
    try {
      syncNavActive();
    } catch (e5) {}
    try {
      dispatchAgentVisible();
    } catch (e6) {}
  }

  function openChat() {
    ensureDom();
    renderCopy();
    visible = true;
    opened = true;
    root.classList.add("is-visible", "is-open");
    syncChattingClass();
    root.setAttribute("aria-hidden", "false");
    syncSendState();
    syncNavActive();
    setTimeout(function () {
      try {
        inputEl.focus();
      } catch (e) {}
    }, 40);
    dispatchAgentVisible();
  }

  function closeChat() {
    // 不再收成底部/侧栏卷帘条，关闭即整组消失
    hideAll();
  }

  function syncNavActive() {
    var link = document.getElementById("topNavAiAssist");
    if (!link) return;
    link.classList.toggle("is-active", !!visible);
    link.setAttribute("aria-expanded", visible ? "true" : "false");
  }

  function toggleFromNav() {
    ensureDom();
    // 顶栏「AI助手」：直接展开对话，不再先出卷帘条再点一次
    if (visible) hideAll();
    else openChat();
    syncNavActive();
  }

  function bindNav() {
    var link = document.getElementById("topNavAiAssist");
    if (!link || link.dataset.aiBound === "1") return;
    link.dataset.aiBound = "1";
    link.setAttribute("aria-expanded", "false");
    link.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      toggleFromNav();
    });
  }

  function onLangChange() {
    if (root) renderCopy();
  }

  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape") return;
    if (root && root.querySelector(".ai-assist__plus.is-open")) {
      closePlusMenuSafe();
      return;
    }
    if (modelWrap && modelWrap.classList.contains("is-open")) {
      closeModelMenu();
      return;
    }
    if (opened || visible) hideAll();
  });

  document.addEventListener("hzdv:catalog-item-open", function (e) {
    var d = (e && e.detail) || {};
    if (!d.name || !opened) return;
    var kindZh =
      d.kind === "solution"
        ? t("方案", "solution")
        : d.kind === "case"
          ? t("案例", "case")
          : t("产品", "product");
    var tip =
      t("已在左侧打开", "Opened on the left: ") +
      kindZh +
      "「" +
      d.name +
      "」" +
      (d.model ? "（" + d.model + "）" : "") +
      t("。", ".");
    appendAssistant(tip, { modelBadge: t("目录", "Catalog") });
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindNav);
  } else {
    bindNav();
  }

  global.AiAssist = {
    show: showLauncher,
    open: openChat,
    hide: hideAll,
    close: closeChat,
    refreshLang: onLangChange,
    reloadModels: reloadModels,
    getModel: function () {
      return selectedModelId;
    },
    setModel: function (id) {
      if (findModel(id)) saveModel(id);
    },
    listModels: function () {
      return MODEL_OPTIONS.slice();
    },
  };

  // 首次拉取注册表
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      reloadModels();
    });
  } else {
    reloadModels();
  }
})(typeof window !== "undefined" ? window : this);
