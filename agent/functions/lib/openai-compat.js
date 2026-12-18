/**
 * OpenAI 兼容 Chat Completions（fetch）
 * 供分类器、试通、后续 /api/chat 共用。
 */

import {
  canStreamLengthContentRetry,
  canTokenBudgetLengthRetry,
} from "./llm-round-deadline.js";
import { startLlmStreamTrace } from "./llm-debug-log.js";

function stopStreamTrace(traceCtl, status) {
  if (!traceCtl || typeof traceCtl.stop !== "function") return;
  try {
    traceCtl.stop(status || "error");
  } catch (e) {
    /* ignore */
  }
}

export function resolveApiKey(env, apiKeyEnv) {
  const name = String(apiKeyEnv || "").trim();
  if (!name) return "";
  return String((env && env[name]) || "").trim();
}

export function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || "")
    .trim()
    .replace(/\/+$/, "");
}

/** 请求体是否包含 reasoning 扩展字段 */
export function extraBodyHasReasoning(extraBody) {
  return !!(extraBody && typeof extraBody === "object" && extraBody.reasoning);
}

/**
 * HTTP 400 因未知 reasoning 字段拒收时，可去掉 extraBody 重试一次。
 */
export function shouldRetryWithoutReasoning400(
  status,
  errText,
  rawText,
  extraBody
) {
  if (Number(status) !== 400) return false;
  if (!extraBodyHasReasoning(extraBody)) return false;
  const low = (String(errText || "") + " " + String(rawText || "")).toLowerCase();
  if (!/reasoning/.test(low)) return false;
  return (
    /unknown name/.test(low) ||
    /invalid_argument/.test(low) ||
    /invalid argument/.test(low)
  );
}

/**
 * OpenAI 兼容根路径：去掉误填的 /chat/completions，并补上 /v1。
 * llm-proxy 只挂 POST /v1/chat/completions；缺 /v1 会直接 HTTP 404。
 */
export function normalizeOpenAiCompatBase(baseUrl) {
  let u = normalizeBaseUrl(baseUrl);
  if (!u) return "";
  u = u.replace(/\/chat\/completions$/i, "").replace(/\/+$/, "");
  if (!/\/v\d+$/i.test(u)) u += "/v1";
  return u;
}

/** upstreamError.kind 白名单（防上游把任意串塞进 kind 造成注入） */
const UPSTREAM_ERROR_KINDS = [
  "http",
  "business",
  "network",
  "timeout",
  "stream_frame",
];

/**
 * 上游主机名：
 *   - 代理链路（viaProxy）⇒ 取真实云端 upstreamBaseUrl 的 host（如 openrouter.ai）
 *     （否则会把「云端额度耗尽」误标成 llm.hzdv.net，恰好毁掉可观测性目标）
 *   - 直连链路 ⇒ 取实际请求 URL 的 host（如 intent.hzdv.net / llm.hzdv.net）
 * URL 解析失败 ⇒ ""（不抛、不阻断）
 */
function upstreamErrorHost(url, viaProxy, upstreamBaseUrl) {
  try {
    if (viaProxy && upstreamBaseUrl) {
      return new URL(normalizeBaseUrl(upstreamBaseUrl)).host || "";
    }
    return new URL(String(url || "")).host || "";
  } catch (e) {
    return "";
  }
}

/**
 * 构造 upstreamError（新增可选字段，只在失败分支出现）。
 * M3 红线：body 的语义是「上游返回的原始体摘要」⇒ 超时/网络异常一律 ""，
 * 禁止把本地文案（如「请求超时」）写进 body（上游从未返回过该串 ⇒ 制造新的溯源误导）。
 * body 截断 ≤200 字符；只截响应体，绝不含请求头 / API Key。
 */
function buildUpstreamError({ host, status, body, kind } = {}) {
  const k = String(kind);
  return {
    host: String(host || ""),
    status: Number(status) || 0,
    body: String(body == null ? "" : body).slice(0, 200),
    kind: UPSTREAM_ERROR_KINDS.indexOf(k) >= 0 ? k : "http",
  };
}

/**
 * 若配置了 LLM_PROXY_SERVICE_URL + LLM_PROXY_API_KEY，
 * 云端生成经 VPS 长超时转发（意图分类器仍直连 INTENT_*）。
 * @returns {{ baseUrl: string, apiKey: string } | null}
 */
export function llmProxyConfig(env) {
  const baseUrl = normalizeOpenAiCompatBase(env && env.LLM_PROXY_SERVICE_URL);
  const apiKey = String((env && env.LLM_PROXY_API_KEY) || "").trim();
  if (!baseUrl || !apiKey) return null;
  return { baseUrl, apiKey };
}

function stringifyErr(v) {
  if (v == null || v === "") return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try {
    if (typeof v === "object") {
      if (typeof v.message === "string" && v.message) return v.message;
      if (typeof v.msg === "string" && v.msg) return v.msg;
      if (typeof v.code === "string" && v.code) {
        return v.code + (v.message ? ": " + v.message : "");
      }
      return JSON.stringify(v).slice(0, 400);
    }
  } catch (e) {}
  return String(v);
}

/** 从上游 JSON 抽出可读错误（兼容 OpenAI / 阿里云百炼 / 方舟） */
export function extractUpstreamError(data, httpStatus) {
  if (!data || typeof data !== "object") {
    return httpStatus ? "HTTP " + httpStatus : "";
  }
  const candidates = [
    data.error && data.error.message,
    data.error && typeof data.error === "string" ? data.error : null,
    data.detail,
    data.message,
    data.msg,
    data.error_msg,
    data.code && data.message ? data.code + ": " + data.message : null,
    data.code,
  ];
  for (const c of candidates) {
    const s = stringifyErr(c);
    if (s && s !== "{}" && s !== "[object Object]") return s;
  }
  if (data.raw) return String(data.raw).slice(0, 400);
  if (httpStatus) return "HTTP " + httpStatus;
  return "";
}

/**
 * 阿里云等可能 HTTP 200 但 body 带 code/message 表示失败
 */
function looksLikeBusinessError(data) {
  if (!data || typeof data !== "object") return false;
  if (Array.isArray(data.choices) && data.choices.length) return false;
  const code = data.code != null ? String(data.code) : "";
  if (!code) return false;
  if (code === "0" || code === "Success" || code === "success") return false;
  return true;
}

/** 仅 message.content / choices[].text，不含 reasoning 字段 */
function extractAssistantTextContentOnly(data) {
  try {
    const c = data && data.choices && data.choices[0] && data.choices[0].message;
    if (!c) {
      const t0 = data && data.choices && data.choices[0] && data.choices[0].text;
      return t0 != null ? String(t0) : "";
    }
    if (typeof c.content === "string") return c.content;
    if (Array.isArray(c.content)) {
      return c.content
        .map((p) => {
          if (typeof p === "string") return p;
          if (!p) return "";
          if (typeof p.text === "string") return p.text;
          if (typeof p.content === "string") return p.content;
          return "";
        })
        .join("");
    }
    return c.content != null ? String(c.content) : "";
  } catch (e) {
    return "";
  }
}

/** OpenAI usage 摘要（含 reasoning_tokens） */
export function extractCompletionUsage(data) {
  const u = data && data.usage;
  if (!u || typeof u !== "object") return null;
  let reasoning = 0;
  if (u.reasoning_tokens != null) {
    reasoning = Number(u.reasoning_tokens) || 0;
  } else if (u.completion_tokens_details && typeof u.completion_tokens_details === "object") {
    reasoning = Number(u.completion_tokens_details.reasoning_tokens) || 0;
  }
  return {
    completion_tokens: Number(u.completion_tokens) || 0,
    reasoning_tokens: reasoning,
    total_tokens: Number(u.total_tokens) || 0,
  };
}

export function finishLengthReasoningOnly(data) {
  try {
    const ch = data && data.choices && data.choices[0];
    if (!ch) return false;
    const fr = String(ch.finish_reason || ch.finishReason || "");
    if (fr !== "length") return false;
    if (String(extractAssistantTextContentOnly(data) || "").trim()) return false;
    return detectReasoningOnly(data);
  } catch (e) {
    return false;
  }
}

export function finishLengthWithContent(data) {
  try {
    const ch = data && data.choices && data.choices[0];
    if (!ch) return false;
    const fr = String(ch.finish_reason || ch.finishReason || "");
    if (fr !== "length") return false;
    return !!String(extractAssistantTextContentOnly(data) || "").trim();
  } catch (e) {
    return false;
  }
}

function withTokenTelemetry(result, data, requestedMaxTokens) {
  const out = result && typeof result === "object" ? Object.assign({}, result) : {};
  if (requestedMaxTokens != null) {
    out.requestedMaxTokens = Number(requestedMaxTokens) || 0;
  }
  const usage = extractCompletionUsage(data);
  if (usage) out.completionUsage = usage;
  return out;
}

/** particle 类：仅有 reasoning、无可见正文 */
export function detectReasoningOnly(data) {
  try {
    const c = data && data.choices && data.choices[0] && data.choices[0].message;
    if (!c || typeof c !== "object") return false;
    if (String(extractAssistantTextContentOnly(data) || "").trim()) return false;
    if (typeof c.reasoning_content === "string" && c.reasoning_content.trim()) {
      return true;
    }
    if (typeof c.reasoning === "string" && c.reasoning.trim()) return true;
    if (c.reasoning && typeof c.reasoning === "object") {
      const s = stringifyErr(c.reasoning);
      if (String(s || "").trim()) return true;
    }
    return false;
  } catch (e) {
    return false;
  }
}

/** 业务错文案附上 model / provider，便于定位 OpenRouter 体错误 */
export function annotateUpstreamBusinessError(error, model, data) {
  const msg = String(error || "上游业务错误").trim();
  const mid = String(model || "").trim() || "unknown";
  let prov = "";
  try {
    const err = data && data.error;
    if (err && typeof err === "object") {
      if (err.provider) prov = String(err.provider);
      else if (err.metadata && err.metadata.provider) {
        prov = String(err.metadata.provider);
      }
    }
    if (!prov && data && data.provider) prov = String(data.provider);
  } catch (e) {
    prov = "";
  }
  const bits = [msg, "model=" + mid];
  if (prov) bits.push("provider=" + prov);
  return bits.join(" · ");
}

/** HTTP 200 + error / code 业务错且无正文（非流 + 流结束整包共用） */
export function businessErrorFromHttp200Body(data) {
  if (!data || typeof data !== "object") return null;
  if (looksLikeBusinessError(data)) {
    return {
      error: extractUpstreamError(data, 200) || "上游业务错误",
      body: JSON.stringify(data == null ? {} : data).slice(0, 200),
    };
  }
  if (data.error && !extractAssistantTextContentOnly(data)) {
    return {
      error: extractUpstreamError(data, 200) || "上游业务错误",
      body: JSON.stringify(data == null ? {} : data).slice(0, 200),
    };
  }
  return null;
}

/**
 * 非空流式结束判定（finish_reason / [DONE]）；空内容返回 null 由 finalizeEmptyStreamOutcome 处理。
 */
export function classifyStreamOutcome(opts) {
  const full = opts && opts.full;
  const trimmed = String(full || "").trim();
  if (!trimmed) return null;
  const finishReason = String((opts && opts.finishReason) || "");
  const sawDone = !!(opts && opts.sawDone);
  const env = opts && opts.env;
  const strictOff = env && String(env.STREAM_TERMINAL_STRICT_OFF || "") === "1";
  const resStatus = opts && opts.resStatus;
  const started = opts && opts.started;
  const url = opts && opts.url;
  const viaProxy = opts && opts.viaProxy;
  const upstreamBaseUrl = opts && opts.upstreamBaseUrl;
  const host = upstreamErrorHost(url, viaProxy, upstreamBaseUrl);
  const base = {
    status: resStatus,
    latencyMs: Date.now() - (Number(started) || Date.now()),
    viaProxy,
  };
  if (finishReason === "length") {
    return Object.assign({}, base, {
      ok: false,
      text: "",
      error: "finish=length · 内容被截断",
      skippableReason: "length_truncated",
      needsLengthRetry: true,
      upstreamError: buildUpstreamError({
        host,
        status: resStatus,
        body: "",
        kind: "timeout",
      }),
    });
  }
  if (!strictOff && !sawDone && !finishReason) {
    return Object.assign({}, base, {
      ok: false,
      text: "",
      error: "流式响应未正常结束（无 [DONE]/finish_reason）",
      skippableReason: "stream_truncated",
      upstreamError: buildUpstreamError({
        host,
        status: resStatus,
        body: "",
        kind: "timeout",
      }),
    });
  }
  return Object.assign({}, base, {
    ok: true,
    text: trimmed,
  });
}

export function finalizeEmptyStreamOutcome(opts) {
  const full = opts.full;
  const sawReasoning = opts.sawReasoning;
  const resStatus = opts.resStatus;
  const buffer = opts.buffer;
  const started = opts.started;
  const url = opts.url;
  const viaProxy = opts.viaProxy;
  const upstreamBaseUrl = opts.upstreamBaseUrl;
  const trimmed = String(full || "").trim();
  if (trimmed) return null;
  if (sawReasoning) {
    return {
      ok: false,
      status: resStatus,
      text: "",
      latencyMs: Date.now() - started,
      error: "reasoning_only",
      reasoningOnly: true,
      skippableReason: "reasoning_only",
      sawReasoning: true,
      viaProxy,
      upstreamError: buildUpstreamError({
        host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
        status: resStatus,
        body: "",
        kind: "business",
      }),
    };
  }
  let data = null;
  try {
    const buf = String(buffer || "").trim();
    if (buf) {
      const lines = buf.split("\n").filter((l) => l.startsWith("data:"));
      const lastLine = lines.length ? lines[lines.length - 1] : "";
      if (lastLine) {
        const payload = lastLine.slice(5).trim();
        if (payload && payload !== "[DONE]") data = JSON.parse(payload);
      }
    }
  } catch (e) {
    data = null;
  }
  const be = data ? businessErrorFromHttp200Body(data) : null;
  if (be) {
    return {
      ok: false,
      status: resStatus,
      text: "",
      latencyMs: Date.now() - started,
      error: annotateUpstreamBusinessError(
        be.error,
        opts.model,
        data
      ),
      viaProxy,
      upstreamError: buildUpstreamError({
        host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
        status: resStatus,
        body: be.body,
        kind: "business",
      }),
    };
  }
  return {
    ok: false,
    status: resStatus,
    text: "",
    latencyMs: Date.now() - started,
    error: "empty stream",
    viaProxy,
  };
}


/**
 * @returns {Promise<{ ok: boolean, status: number, data: any, latencyMs: number, error?: string }>}
 */
export async function chatCompletions({
  baseUrl,
  apiKey,
  model,
  messages,
  temperature = 0.2,
  max_tokens = 256,
  timeoutMs = 45000,
  extraBody = null,
  /** FIX13：整轮截止；单次 fetch timeout=min(perAttemptCap, remaining) */
  roundDeadline = null,
  perAttemptCap = 0,
  /** 经 VPS llm-proxy 时：真实云端 baseUrl */
  upstreamBaseUrl = null,
  /** 经 VPS llm-proxy 时：真实云端 API Key */
  upstreamApiKey = null,
}) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) {
    return { ok: false, status: 0, data: null, latencyMs: 0, error: "缺少 baseUrl" };
  }
  if (!apiKey) {
    return { ok: false, status: 0, data: null, latencyMs: 0, error: "缺少 API Key" };
  }
  if (!model) {
    return { ok: false, status: 0, data: null, latencyMs: 0, error: "缺少 model" };
  }

  const viaProxy = !!(upstreamBaseUrl && upstreamApiKey);
  if (viaProxy) {
    const up = normalizeBaseUrl(upstreamBaseUrl);
    if (!up) {
      return {
        ok: false,
        status: 0,
        data: null,
        latencyMs: 0,
        error: "缺少 upstreamBaseUrl",
      };
    }
  }

  // base 已是 …/v1（或上游兼容根）；禁止再拼出 …/v1/chat/completions/chat/completions
  const url = /\/chat\/completions$/i.test(base)
    ? base
    : base + "/chat/completions";
  const started = Date.now();
  const attemptCap =
    Number(perAttemptCap) > 0 ? Number(perAttemptCap) : Number(timeoutMs) || 45000;
  let lengthRetryCount = 0;

  try {
    const headers = {
      Authorization: "Bearer " + apiKey,
      "Content-Type": "application/json",
    };
    if (viaProxy) {
      headers["X-Upstream-Base-Url"] = normalizeBaseUrl(upstreamBaseUrl);
      headers["X-Upstream-Api-Key"] = String(upstreamApiKey);
    }
    let activeExtra = extraBody;
    let droppedReasoningRetry = false;
    let activeMax = max_tokens;
    let tokenBudgetRetried = false;
    for (let pass = 0; pass < 4; pass++) {
      if (roundDeadline && roundDeadline.isExpired()) {
        const latencyMs = Date.now() - started;
        return {
          ok: false,
          status: 504,
          data: null,
          latencyMs,
          error: "整轮墙钟预算已用尽",
          upstreamError: buildUpstreamError({
            host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
            status: 504,
            body: "",
            kind: "timeout",
          }),
        };
      }
      const attemptMs = roundDeadline
        ? roundDeadline.attemptTimeoutMs(attemptCap, 1000)
        : timeoutMs;
      const ctrl =
        typeof AbortController !== "undefined" ? new AbortController() : null;
      let timer = null;
      if (ctrl && attemptMs > 0) {
        timer = setTimeout(function () {
          ctrl.abort();
        }, attemptMs);
      }
      let res;
      let latencyMs;
      try {
        res = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model,
            messages: messages || [{ role: "user", content: "ping" }],
            temperature,
            max_tokens: activeMax,
            ...(activeExtra || {}),
          }),
          signal: ctrl ? ctrl.signal : undefined,
        });
        latencyMs = Date.now() - started;
      let data = null;
      const text = await res.text();
      try {
        data = text ? JSON.parse(text) : null;
      } catch (e) {
        data = { raw: String(text).slice(0, 800) };
      }
      if (!res.ok) {
        let err = extractUpstreamError(data, res.status) || "HTTP " + res.status;
        if (
          !droppedReasoningRetry &&
          shouldRetryWithoutReasoning400(res.status, err, text, activeExtra)
        ) {
          droppedReasoningRetry = true;
          activeExtra = null;
          continue;
        }
        try {
          const path = new URL(url).pathname;
          if (res.status === 404) {
            err += " @ " + path;
            if (/\/chat\/completions\/chat\/completions$/i.test(path)) {
              err +=
                "（基址勿含 /chat/completions，应类似 https://intent.hzdv.net/v1）";
            } else if (path === "/chat/completions") {
              err += "（基址须带 /v1，如 https://llm.hzdv.net/v1）";
            }
          } else if (
            res.status === 401 &&
            /invalid api key|unauthorized/i.test(err)
          ) {
            err += " · 与 VPS 服务密钥不一致？";
          }
        } catch (e) {}
        return withTokenTelemetry(
          {
            ok: false,
            status: res.status,
            data,
            latencyMs,
            error: err,
            reasoningRetryDropped: droppedReasoningRetry,
            upstreamError: buildUpstreamError({
              host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
              status: res.status,
              body: text.slice(0, 200),
              kind: "http",
            }),
          },
          data,
          activeMax
        );
      }
      if (finishLengthReasoningOnly(data)) {
        if (canTokenBudgetLengthRetry(roundDeadline, lengthRetryCount)) {
          lengthRetryCount += 1;
          tokenBudgetRetried = true;
          activeMax = Math.min(8192, Math.max(activeMax * 4, 512));
          continue;
        }
        return withTokenTelemetry(
          {
            ok: false,
            status: res.status,
            data,
            latencyMs,
            error: "finish=length · 预算不足无法扩大 max_tokens",
            tokenBudgetRetried,
            upstreamError: buildUpstreamError({
              host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
              status: res.status,
              body: "",
              kind: "timeout",
            }),
          },
          data,
          activeMax
        );
      }
      if (finishLengthWithContent(data)) {
        if (canStreamLengthContentRetry(roundDeadline, lengthRetryCount)) {
          lengthRetryCount += 1;
          tokenBudgetRetried = true;
          activeMax = Math.min(8192, Math.max(activeMax * 4, 512));
          continue;
        }
        return withTokenTelemetry(
          {
            ok: false,
            status: res.status,
            data: null,
            latencyMs,
            error: "finish=length · 内容被截断",
            skippableReason: "length_truncated",
            tokenBudgetRetried,
            upstreamError: buildUpstreamError({
              host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
              status: res.status,
              body: "",
              kind: "timeout",
            }),
          },
          data,
          activeMax
        );
      }
      if (looksLikeBusinessError(data)) {
        const rawErr =
          extractUpstreamError(data, res.status) || "上游业务错误";
        return {
          ok: false,
          status: res.status,
          data,
          latencyMs,
          error: annotateUpstreamBusinessError(rawErr, model, data),
          upstreamError: buildUpstreamError({
            host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
            status: res.status,
            body: JSON.stringify(data == null ? {} : data).slice(0, 200),
            kind: "business",
          }),
        };
      }
      if (data && data.error && !extractAssistantText(data)) {
        const rawErr =
          extractUpstreamError(data, res.status) || "上游业务错误";
        return {
          ok: false,
          status: res.status,
          data,
          latencyMs,
          error: annotateUpstreamBusinessError(rawErr, model, data),
          upstreamError: buildUpstreamError({
            host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
            status: res.status,
            body: JSON.stringify(data == null ? {} : data).slice(0, 200),
            kind: "business",
          }),
        };
      }
      if (detectReasoningOnly(data)) {
        return withTokenTelemetry(
          {
            ok: false,
            status: res.status,
            data,
            latencyMs,
            error: "reasoning_only",
            reasoningOnly: true,
            skippableReason: "reasoning_only",
            tokenBudgetRetried,
            upstreamError: buildUpstreamError({
              host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
              status: res.status,
              body: "",
              kind: "business",
            }),
          },
          data,
          activeMax
        );
      }
      return withTokenTelemetry(
        {
          ok: true,
          status: res.status,
          data,
          latencyMs,
          reasoningRetryDropped: droppedReasoningRetry,
          tokenBudgetRetried,
        },
        data,
        activeMax
      );
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  } catch (e) {
    const latencyMs = Date.now() - started;
    const isAbort = !!(e && e.name === "AbortError");
    const msg = isAbort ? "请求超时" : String((e && e.message) || e);
    return {
      ok: false,
      status: 0,
      data: null,
      latencyMs,
      error: msg,
      upstreamError: buildUpstreamError({
        host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
        status: 0,
        body: "",
        kind: isAbort ? "timeout" : "network",
      }),
    };
  }
}

export function extractAssistantText(data) {
  try {
    const c = data && data.choices && data.choices[0] && data.choices[0].message;
    if (!c) {
      // 少数兼容实现用 choices[0].text
      const t0 = data && data.choices && data.choices[0] && data.choices[0].text;
      return t0 != null ? String(t0) : "";
    }
    if (typeof c.content === "string") return c.content;
    if (Array.isArray(c.content)) {
      return c.content
        .map((p) => {
          if (typeof p === "string") return p;
          if (!p) return "";
          if (typeof p.text === "string") return p.text;
          if (typeof p.content === "string") return p.content;
          return "";
        })
        .join("");
    }
    return c.content != null ? String(c.content) : "";
  } catch (e) {
    return "";
  }
}

/**
 * OpenAI 兼容流式 chat/completions。
 * onDelta(fullTextSoFar, piece) 每有新 token 调用；返回最终全文。
 * 支持经 VPS llm-proxy（upstreamBaseUrl / upstreamApiKey）。
 */
export async function chatCompletionsStream({
  baseUrl,
  apiKey,
  model,
  messages,
  temperature = 0.2,
  max_tokens = 512,
  timeoutMs = 180000,
  roundDeadline = null,
  perAttemptCap = 0,
  // 与 chatCompletions L106 对称：调用方注入的非协议字段（如 reasoning.effort）
  extraBody = null,
  onDelta = null,
  signal = null,
  upstreamBaseUrl = null,
  upstreamApiKey = null,
  env = null,
  streamTrace = null,
}) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) {
    return { ok: false, status: 0, text: "", error: "缺少 baseUrl" };
  }
  if (!apiKey) {
    return { ok: false, status: 0, text: "", error: "缺少 API Key" };
  }
  if (!model) {
    return { ok: false, status: 0, text: "", error: "缺少 model" };
  }

  const viaProxy = !!(upstreamBaseUrl && upstreamApiKey);
  const url = /\/chat\/completions$/i.test(base)
    ? base
    : base + "/chat/completions";
  const started = Date.now();
  const attemptCap =
    Number(perAttemptCap) > 0 ? Number(perAttemptCap) : Number(timeoutMs) || 180000;
  let lengthRetryCount = 0;

  try {
    let activeMax = max_tokens;
    let tokenBudgetRetried = false;
    while (true) {
    let traceCtl = null;
    if (roundDeadline && roundDeadline.isExpired()) {
      return {
        ok: false,
        status: 504,
        text: "",
        latencyMs: Date.now() - started,
        error: "整轮墙钟预算已用尽",
        viaProxy,
        upstreamError: buildUpstreamError({
          host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
          status: 504,
          body: "",
          kind: "timeout",
        }),
      };
    }
    const attemptMs = roundDeadline
      ? roundDeadline.attemptTimeoutMs(attemptCap, 1000)
      : timeoutMs;
    const ctrl =
      typeof AbortController !== "undefined" ? new AbortController() : null;
    let timer = null;
    if (ctrl && attemptMs > 0) {
      timer = setTimeout(function () {
        ctrl.abort();
      }, attemptMs);
    }
    if (signal && ctrl) {
      if (signal.aborted) ctrl.abort();
      else {
        signal.addEventListener(
          "abort",
          function () {
            ctrl.abort();
          },
          { once: true }
        );
      }
    }
    const headers = {
      Authorization: "Bearer " + apiKey,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    };
    if (viaProxy) {
      headers["X-Upstream-Base-Url"] = normalizeBaseUrl(upstreamBaseUrl);
      headers["X-Upstream-Api-Key"] = String(upstreamApiKey);
    }
    let activeExtra = extraBody;
    let droppedReasoningRetry = false;
    let res = null;
    for (let pass = 0; pass < 2; pass++) {
      res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model,
          messages: messages || [],
          temperature,
          max_tokens: activeMax,
          stream: true,
          ...(activeExtra || {}),
        }),
        signal: ctrl ? ctrl.signal : signal || undefined,
      });

      if (!res.ok) {
        const text = await res.text();
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch (e) {
          data = { raw: String(text).slice(0, 800) };
        }
        const errMsg =
          extractUpstreamError(data, res.status) || "HTTP " + res.status;
        if (
          !droppedReasoningRetry &&
          shouldRetryWithoutReasoning400(res.status, errMsg, text, activeExtra)
        ) {
          droppedReasoningRetry = true;
          activeExtra = null;
          stopStreamTrace(traceCtl, "error");
          traceCtl = null;
          continue;
        }
        return {
          ok: false,
          status: res.status,
          text: "",
          latencyMs: Date.now() - started,
          error: errMsg,
          reasoningRetryDropped: droppedReasoningRetry,
          viaProxy,
          upstreamError: buildUpstreamError({
            host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
            status: res.status,
            body: text.slice(0, 200),
            kind: "http",
          }),
        };
      }
      break;
    }

    if (!res.body || typeof res.body.getReader !== "function") {
      // 少数网关忽略 stream：退回整包
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch (e) {
        return {
          ok: false,
          status: res.status,
          text: "",
          latencyMs: Date.now() - started,
          error: "非流式响应无法解析",
          viaProxy,
        };
      }
      const be = businessErrorFromHttp200Body(data);
      if (be) {
        return {
          ok: false,
          status: res.status,
          text: "",
          latencyMs: Date.now() - started,
          error: annotateUpstreamBusinessError(be.error, model, data),
          viaProxy,
          upstreamError: buildUpstreamError({
            host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
            status: res.status,
            body: be.body,
            kind: "business",
          }),
        };
      }
      if (finishLengthReasoningOnly(data)) {
        if (canTokenBudgetLengthRetry(roundDeadline, lengthRetryCount)) {
          lengthRetryCount += 1;
          tokenBudgetRetried = true;
          activeMax = Math.min(8192, Math.max(activeMax * 4, 512));
          if (timer) clearTimeout(timer);
          stopStreamTrace(traceCtl, "error");
          traceCtl = null;
          continue;
        }
        if (timer) clearTimeout(timer);
        return withTokenTelemetry(
          {
            ok: false,
            status: res.status,
            text: "",
            latencyMs: Date.now() - started,
            error: "finish=length · 预算不足无法扩大 max_tokens",
            tokenBudgetRetried,
            viaProxy,
            upstreamError: buildUpstreamError({
              host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
              status: res.status,
              body: "",
              kind: "timeout",
            }),
          },
          null,
          activeMax
        );
      }
      if (detectReasoningOnly(data)) {
        if (timer) clearTimeout(timer);
        return withTokenTelemetry(
          {
            ok: false,
            status: res.status,
            text: "",
            latencyMs: Date.now() - started,
            error: "reasoning_only",
            reasoningOnly: true,
            skippableReason: "reasoning_only",
            tokenBudgetRetried,
            viaProxy,
            upstreamError: buildUpstreamError({
              host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
              status: res.status,
              body: "",
              kind: "business",
            }),
          },
          data,
          activeMax
        );
      }
      const full = extractAssistantText(data).trim();
      const frN =
        data &&
        data.choices &&
        data.choices[0] &&
        (data.choices[0].finish_reason || data.choices[0].finishReason);
      if (String(frN) === "length" && full) {
        if (canStreamLengthContentRetry(roundDeadline, lengthRetryCount)) {
          lengthRetryCount += 1;
          tokenBudgetRetried = true;
          activeMax = Math.min(8192, Math.max(activeMax * 4, 512));
          if (timer) clearTimeout(timer);
          stopStreamTrace(traceCtl, "error");
          traceCtl = null;
          continue;
        }
        if (timer) clearTimeout(timer);
        return withTokenTelemetry(
          {
            ok: false,
            status: res.status,
            text: "",
            latencyMs: Date.now() - started,
            error: "finish=length · 内容被截断",
            skippableReason: "length_truncated",
            tokenBudgetRetried,
            viaProxy,
            upstreamError: buildUpstreamError({
              host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
              status: res.status,
              body: "",
              kind: "timeout",
            }),
          },
          data,
          activeMax
        );
      }
      if (onDelta && full) onDelta(full, full);
      return withTokenTelemetry(
        {
          ok: !!full,
          status: res.status,
          text: full,
          latencyMs: Date.now() - started,
          error: full ? undefined : "empty",
          tokenBudgetRetried,
          viaProxy,
        },
        data,
        activeMax
      );
    }

    const reader = res.body.getReader();
    traceCtl = startLlmStreamTrace(env, streamTrace);
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let full = "";
    let sawReasoning = false;
    let finishReason = "";
    let sawDone = false;
    let done = false;
    let errorFrame = null;

    while (!done) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value && chunk.value.byteLength) {
        traceCtl.sampler.onTransportChunk(chunk.value.byteLength);
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      const parts = buffer.split("\n");
      buffer = parts.pop() || "";
      for (const rawLine of parts) {
        const line = rawLine.replace(/\r$/, "");
        if (!line || line.startsWith(":")) continue;
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === "[DONE]") {
          sawDone = true;
          done = true;
          break;
        }
        let obj;
        try {
          obj = JSON.parse(payload);
        } catch (e) {
          continue;
        }
        // 错误帧：VPS llm-proxy 把上游 ≥400 改写成单条 SSE 错误帧（HTTP 仍是 200）：
        //   data: {"error":{"message":"<上游 body 原文 ≤800 字>","status":<上游状态码>}}
        // 不识别它 ⇒ 上游 429 / insufficient_quota 等文案全被静默吞成 "empty stream"。
        // 护栏：仅当还没吐出任何内容（full 为空）时才回填；已流出的 partial 一律保住。
        if (obj && obj.error && !String(full).trim()) {
          const ef = obj.error;
          const msg =
            typeof ef === "string"
              ? ef
              : (ef && (ef.message || ef.msg || ef.code || ef.detail)) || "";
          const st = Number(ef && ef.status) || res.status;
          errorFrame = {
            status: st,
            message: String(msg).slice(0, 800),
          };
          done = true;
          break;
        }
        const ch0 = obj && obj.choices && obj.choices[0];
        const frChunk = ch0 && (ch0.finish_reason || ch0.finishReason);
        if (frChunk) finishReason = String(frChunk);
        const delta =
          ch0 && ch0.delta && ch0.delta.content;
        const rd =
          obj &&
          obj.choices &&
          obj.choices[0] &&
          obj.choices[0].delta &&
          (obj.choices[0].delta.reasoning_content || obj.choices[0].delta.reasoning);
        if (rd && String(rd).trim()) {
          sawReasoning = true;
          traceCtl.sampler.onTokenDelta(null, rd);
        }
        if (delta == null || delta === "") continue;
        const piece = String(delta);
        full += piece;
        traceCtl.sampler.onTokenDelta(piece, null);
        if (typeof onDelta === "function") onDelta(full, piece);
      }
    }

    if (errorFrame) {
      stopStreamTrace(traceCtl, "error");
      return {
        ok: false,
        status: errorFrame.status,
        text: "",
        latencyMs: Date.now() - started,
        error: errorFrame.message || "HTTP " + errorFrame.status,
        viaProxy,
        upstreamError: buildUpstreamError({
          host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
          status: errorFrame.status,
          body: String(errorFrame.message || "").slice(0, 200),
          kind: "stream_frame",
        }),
      };
    }

    let streamOut = null;
    const classified = classifyStreamOutcome({
      full,
      finishReason,
      sawDone,
      env,
      resStatus: res.status,
      started,
      url,
      viaProxy,
      upstreamBaseUrl,
    });
    if (classified) {
      if (classified.needsLengthRetry) {
        if (canStreamLengthContentRetry(roundDeadline, lengthRetryCount)) {
          lengthRetryCount += 1;
          tokenBudgetRetried = true;
          activeMax = Math.min(8192, Math.max(activeMax * 4, 512));
          if (timer) clearTimeout(timer);
          stopStreamTrace(traceCtl, "error");
          traceCtl = null;
          continue;
        }
      }
      streamOut = Object.assign({}, classified);
    }
    if (!streamOut) {
      streamOut = finalizeEmptyStreamOutcome({
        full,
        sawReasoning,
        resStatus: res.status,
        buffer,
        started,
        url,
        viaProxy,
        upstreamBaseUrl,
        model,
      });
    }
    if (
      streamOut &&
      !streamOut.ok &&
      (streamOut.skippableReason === "reasoning_only" || streamOut.sawReasoning)
    ) {
      if (canTokenBudgetLengthRetry(roundDeadline, lengthRetryCount)) {
        lengthRetryCount += 1;
        tokenBudgetRetried = true;
        activeMax = Math.min(8192, Math.max(activeMax * 4, 512));
        if (timer) clearTimeout(timer);
        stopStreamTrace(traceCtl, "error");
        traceCtl = null;
        continue;
      }
      streamOut = Object.assign({}, streamOut, {
        error:
          streamOut.error ||
          "finish=length · 预算不足无法扩大 max_tokens",
        upstreamError: streamOut.upstreamError ||
          buildUpstreamError({
            host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
            status: res.status,
            body: "",
            kind: "timeout",
          }),
      });
    }
    if (timer) clearTimeout(timer);
    stopStreamTrace(traceCtl, streamOut.ok ? "done" : "error");
    return withTokenTelemetry(
      Object.assign({}, streamOut, { tokenBudgetRetried }),
      null,
      activeMax
    );
    }
  } catch (e) {
    const isAbort = !!(e && e.name === "AbortError");
    const msg = isAbort ? "请求超时" : String((e && e.message) || e);
    return {
      ok: false,
      status: 0,
      text: "",
      latencyMs: Date.now() - started,
      error: msg,
      viaProxy,
      upstreamError: buildUpstreamError({
        host: upstreamErrorHost(url, viaProxy, upstreamBaseUrl),
        status: 0,
        body: "",
        kind: isAbort ? "timeout" : "network",
      }),
    };
  }
}
