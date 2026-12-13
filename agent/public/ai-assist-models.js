/**
 * AI 助手 · 模型库管理
 * 入口：顶栏「系统运维」→「AI 模型库」
 *
 * 第一/二/三梯队全部存 KV，可增删改、排序、试通。
 * 密钥只填环境变量名（如 ARK_API_KEY），真实 Key 配在 Cloudflare Pages。
 *
 * 管理入口在「系统运维」→「AI 模型库」，写接口走 assertOpsAccess（超管/技术员）。
 * 对话接口 /api/llm-chat 与运维解耦，任意已注册用户可用。
 */
(function (global) {
  "use strict";

  var overlay = null;
  var listEl = null;
  var statusEl = null;
  var cache = [];
  /** 保存中标记：key -> true（单飞锁：防重复提交 / 关闭弹层时提示） */
  var inflight = {};
  var lastSavedAt = 0;

  function t(zh, en) {
    if (global.currentLang === "en") return en;
    var htmlLang = String(document.documentElement.lang || "").toLowerCase();
    return htmlLang.indexOf("en") === 0 ? en : zh;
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

  /** 登录态问题：未登录 / 手机号被掩码（掩码号会被服务端当 6 位数字查库 → 404） */
  function phoneProblem() {
    var p = currentPhone();
    if (!p) return t("请先登录后再操作", "Please log in first");
    if (p.indexOf("*") >= 0 || p.indexOf("＊") >= 0) {
      return t(
        "登录手机号被掩码，无法定位账号，请重新登录",
        "Logged-in phone is masked; please log in again"
      );
    }
    return "";
  }

  function ensureUi() {
    if (overlay) return overlay;
    overlay = document.createElement("div");
    overlay.className = "ai-models-overlay";
    overlay.id = "aiModelsOverlay";
    overlay.hidden = true;
    overlay.innerHTML =
      '<div class="ai-models-dialog" role="dialog" aria-modal="true" aria-labelledby="aiModelsTitle">' +
      '<div class="ai-models-head">' +
      '<h2 id="aiModelsTitle">模型库</h2>' +
      '<button type="button" class="ai-models-close" id="aiModelsClose" aria-label="关闭">&times;</button>' +
      "</div>" +
      // 顶部错误条：置顶 sticky，滚动时也可见；与底部状态行分离，
      // 不会被下一次 loadAdmin 的统计文案覆盖（内联样式，不改 ai-assist.css）
      '<div class="ai-models-alert" id="aiModelsAlert" role="alert" style="position:sticky;top:0;z-index:3;margin:0 0 10px;padding:8px 10px;border:1px solid #fca5a5;border-radius:8px;background:#fef2f2;color:#b91c1c;font-size:13px;line-height:1.5;white-space:pre-wrap;display:none;"></div>' +
      '<p class="ai-models-hint" id="aiModelsHint"></p>' +
      '<div class="ai-models-actions">' +
      '<button type="button" class="ai-models-btn ai-models-btn--ghost" id="aiModelsReload">刷新</button>' +
      '<button type="button" class="ai-models-btn ai-models-btn--ghost" id="aiModelsResetSeed">重置默认种子</button>' +
      "</div>" +
      '<div class="ai-models-list" id="aiModelsList"></div>' +
      '<p class="ai-models-status" id="aiModelsStatus" aria-live="polite"></p>' +
      "</div>";
    document.body.appendChild(overlay);

    listEl = overlay.querySelector("#aiModelsList");
    statusEl = overlay.querySelector("#aiModelsStatus");

    overlay.addEventListener("click", function (e) {
      if (e.target === overlay) close();
    });
    overlay.querySelector("#aiModelsClose").addEventListener("click", close);
    overlay.querySelector("#aiModelsReload").addEventListener("click", function () {
      loadAdmin(true);
    });
    overlay.querySelector("#aiModelsResetSeed").addEventListener("click", function () {
      if (
        !confirm(
          t(
            "将用推荐默认配置覆盖当前模型库（含阿里 MaaS 新 baseUrl）。确定？",
            "Overwrite model library with recommended defaults (incl. new Aliyun baseUrl)?"
          )
        )
      ) {
        return;
      }
      runAction({
        id: "__seed__",
        body: { action: "reset_seed" },
        busyText: t("重置中…", "Resetting…"),
        text: t("已重置为默认种子 @", "Reset done @") + "{ts}" + t("，可逐一点「试通」", " — ping each model"),
      });
    });
    return overlay;
  }

  function setStatus(msg, isErr) {
    if (!statusEl) return;
    statusEl.textContent = msg || "";
    statusEl.classList.toggle("is-error", !!isErr);
  }

  /** 顶部错误条（可见且不被下次 load 覆盖） */
  function showError(msg) {
    if (!overlay) return;
    var el = overlay.querySelector("#aiModelsAlert");
    if (el) {
      el.textContent = msg || "";
      el.style.display = msg ? "block" : "none";
    }
    setStatus(msg, true);
  }

  function clearError() {
    if (!overlay) return;
    var el = overlay.querySelector("#aiModelsAlert");
    if (el) {
      el.textContent = "";
      el.style.display = "none";
    }
  }

  function errText(err) {
    var s = String((err && err.message) || err || "");
    return s || t("未知错误", "unknown error");
  }

  /** Response → {ok,status,data}；**永不 reject**：非 JSON / 空体都转成 {success:false,error} */
  function readResponse(r) {
    return r.text().then(function (txt) {
      var data = null;
      try {
        data = txt ? JSON.parse(txt) : null;
      } catch (e) {
        data = null;
      }
      if (!data || typeof data !== "object") {
        data = {
          success: false,
          error:
            "HTTP " + r.status +
            t(" 返回非 JSON：", " returned non-JSON: ") +
            String(txt || "").replace(/\s+/g, " ").slice(0, 120),
        };
      }
      return { ok: r.ok, status: r.status, data: data };
    });
  }

  /** 把失败翻译成人能一眼看懂的原因（403/404/400/网络异常各给文案） */
  function describeError(x) {
    var d = (x && x.data) || {};
    var status = x && x.status;
    var msg = String(d.error || d.message || "");
    if (status === 403) {
      return (
        t(
          "HTTP 403 权限不足（账号权限位异常，已另开工单）",
          "HTTP 403 Forbidden (account permission bits look wrong; tracked separately)"
        ) + (msg ? "：" + msg : "")
      );
    }
    if (status === 404 && /User not found/i.test(msg)) {
      return (
        t(
          "HTTP 404 账号不存在或登录手机号不匹配（请重新登录）",
          "HTTP 404 account not found (please log in again)"
        ) + (msg ? "：" + msg : "")
      );
    }
    if (status === 400) return withStatus(status, msg || t("参数不合法", "bad request"));
    if (status === 0) {
      if (/网络异常|Network error/i.test(msg)) return msg;
      return (
        t("网络异常：", "Network error: ") +
        (msg || t("请求未送达服务器", "request never reached the server"))
      );
    }
    return withStatus(status, msg || t("操作失败", "operation failed"));
  }

  /** 拼 HTTP 状态码；消息里已带状态码时不重复前缀 */
  function withStatus(status, msg) {
    var prefix = "HTTP " + (status || "?");
    var s = String(msg || "");
    return s.indexOf(prefix) === 0 ? s : prefix + " " + s;
  }

  /** 时间戳 → 本地时间字符串（避免 toISOString 的 UTC 与本地差 8 小时） */
  function fmtTs(ms) {
    var d = new Date(Number(ms));
    if (!d || isNaN(d.getTime())) return "";
    function p(n) {
      return (n < 10 ? "0" : "") + n;
    }
    return (
      d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) +
      " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds())
    );
  }

  /** fetch + readResponse + 兜底：任何网络/解析异常都变成 {ok:false,status:0,data:{error}} */
  function fetchJson(url, init) {
    return fetch(url, init || { cache: "no-store" })
      .then(readResponse)
      .catch(function (err) {
        return {
          ok: false,
          status: 0,
          data: {
            success: false,
            error: t("网络异常：", "Network error: ") + errText(err),
          },
        };
      });
  }

  function api(method, body) {
    var phone = currentPhone();
    var url = "/api/llm-models";
    var init = { cache: "no-store" };
    if (method === "GET") {
      url += "?admin=1&phone=" + encodeURIComponent(phone);
    } else {
      var payload = JSON.stringify(Object.assign({ phone: phone }, body || {}));
      init.method = method;
      init.headers = { "Content-Type": "application/json" };
      init.body = payload;
      // keepalive：点完保存就关页/刷新时，请求不丢（浏览器上限 64KB，载荷远小于此）
      if (payload.length <= 60000) init.keepalive = true;
    }
    return fetchJson(url, init);
  }

  function capsLabel(caps) {
    var c = caps || {};
    var bits = [];
    if (c.text !== false) bits.push(t("文本", "Text"));
    if (c.vision) bits.push(t("视觉", "Vision"));
    if (c.video) bits.push(t("视频", "Video"));
    if (c.audio) bits.push(t("音频", "Audio"));
    if (c.ocr) bits.push("OCR");
    if (!bits.length) bits.push(t("未勾选能力", "No capability"));
    return bits.join(" · ");
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function escapeAttr(s) {
    return escapeHtml(s).replace(/'/g, "&#39;");
  }

  function render() {
    if (!listEl) return;
    var hint = overlay.querySelector("#aiModelsHint");
    if (hint) {
      hint.textContent = t(
        "三个梯队均可编辑排序，同梯队内越靠前越优先。密钥填环境变量名（如 ARK_API_KEY），不在此粘贴真实 Key。点「试通」验证连通。能力区：「文本」= 是否支持纯文本对话（默认勾选），其余为额外模态；「启用」= 是否出现在用户的模型下拉里——两者互相独立。",
        "All three tiers are editable; order within a tier decides priority. Use API key env var names only. Ping to verify. Capabilities: 'Text' = plain-text chat support (on by default), others are extra modalities; 'On' = whether it appears in the user model picker — independent."
      );
    }
    overlay.querySelector("#aiModelsTitle").textContent = t("模型库", "Models");
    overlay.querySelector("#aiModelsReload").textContent = t("刷新", "Reload");
    var resetBtn = overlay.querySelector("#aiModelsResetSeed");
    if (resetBtn) resetBtn.textContent = t("重置默认种子", "Reset seed");

    listEl.innerHTML = "";

    [1, 2, 3].forEach(function (tier) {
      var section = document.createElement("section");
      section.className = "ai-models-tier";
      var title = document.createElement("h3");
      title.textContent =
        tier === 1
          ? t("第一梯队（前锋 · 闲聊/快问快答）", "Tier 1 (Front · chit-chat)")
          : tier === 2
            ? t("第二梯队（主力 · RAG / OCR）", "Tier 2 (Main · RAG / OCR)")
            : t("第三梯队（军师 · 复杂/长上下文）", "Tier 3 (Strategist · complex)");
      section.appendChild(title);

      var peers = cache
        .filter(function (m) {
          return m.tier === tier;
        })
        .sort(function (a, b) {
          return a.order - b.order;
        });

      if (!peers.length) {
        var empty = document.createElement("p");
        empty.className = "ai-models-empty";
        empty.textContent = t("暂无模型，点下方「新增模型」", "No models yet — click Add below");
        section.appendChild(empty);
      }

      peers.forEach(function (m, idx) {
        var card = document.createElement("article");
        card.className = "ai-models-card";
        card.dataset.id = m.id;

        card.innerHTML =
          '<div class="ai-models-card-top">' +
          '<span class="ai-models-order">#' +
          (idx + 1) +
          "</span>" +
          '<input class="ai-models-input ai-models-input--label" data-f="label" />' +
          '<div class="ai-models-order-btns">' +
          '<button type="button" data-act="up" title="上移">↑</button>' +
          '<button type="button" data-act="down" title="下移">↓</button>' +
          '<button type="button" data-act="del" class="is-danger" title="删除">×</button>' +
          "</div></div>" +
          '<label class="ai-models-field">Model ID<input class="ai-models-input" data-f="modelId" /></label>' +
          '<label class="ai-models-field">Base URL<input class="ai-models-input" data-f="baseUrl" /></label>' +
          '<label class="ai-models-field">' +
          t("密钥环境变量", "API key env") +
          '<input class="ai-models-input" data-f="apiKeyEnv" placeholder="SILICONFLOW_API_KEY" /></label>' +
          '<label class="ai-models-field">' +
          t("推理档位（空 = 不传）", "Reasoning effort (empty = off)") +
          '<select class="ai-models-input" data-f="effort">' +
          '<option value="">' +
          t("不传（用上游默认）", "Off (upstream default)") +
          "</option>" +
          '<option value="none">' +
          t("none（关推理）", "none (no reasoning)") +
          "</option>" +
          '<option value="low">low</option>' +
          '<option value="high">high</option>' +
          '<option value="max">max</option>' +
          "</select></label>" +
          '<label class="ai-models-field">' +
          t("单次超时 ms（空=自动，5–40s）", "Per-attempt timeout ms (empty=auto, 5–40s)") +
          '<input class="ai-models-input" data-f="attemptTimeoutMs" type="number" min="5000" max="40000" step="1000" placeholder="" /></label>' +
          '<div class="ai-models-caps">' +
          '<label><input type="checkbox" data-c="text" /> ' +
          t("文本", "Text") +
          "</label>" +
          '<label><input type="checkbox" data-c="vision" /> ' +
          t("视觉", "Vision") +
          "</label>" +
          '<label><input type="checkbox" data-c="video" /> ' +
          t("视频", "Video") +
          "</label>" +
          '<label><input type="checkbox" data-c="audio" /> ' +
          t("音频", "Audio") +
          "</label>" +
          '<label><input type="checkbox" data-c="ocr" /> OCR</label>' +
          '<label><input type="checkbox" data-c="enabled" /> ' +
          t("启用", "On") +
          "</label>" +
          "</div>" +
          '<div class="ai-models-card-foot">' +
          '<span class="ai-models-caps-preview"></span>' +
          '<div class="ai-models-card-actions">' +
          '<button type="button" class="ai-models-btn ai-models-btn--ghost" data-act="ping">' +
          t("试通", "Ping") +
          "</button>" +
          '<button type="button" class="ai-models-btn" data-act="save">' +
          t("保存", "Save") +
          "</button></div></div>";

        card.querySelector('[data-f="label"]').value = m.label || "";
        card.querySelector('[data-f="modelId"]').value = m.modelId || "";
        card.querySelector('[data-f="baseUrl"]').value = m.baseUrl || "";
        card.querySelector('[data-f="apiKeyEnv"]').value = m.apiKeyEnv || "";
        card.querySelector('[data-f="effort"]').value = m.effort || "";
        card.querySelector('[data-f="attemptTimeoutMs"]').value =
          m.attemptTimeoutMs != null && m.attemptTimeoutMs !== ""
            ? String(m.attemptTimeoutMs)
            : "";
        card.querySelector('[data-c="text"]').checked = !(m.caps && m.caps.text === false);
        card.querySelector('[data-c="vision"]').checked = !!(m.caps && m.caps.vision);
        card.querySelector('[data-c="video"]').checked = !!(m.caps && m.caps.video);
        card.querySelector('[data-c="audio"]').checked = !!(m.caps && m.caps.audio);
        card.querySelector('[data-c="ocr"]').checked = !!(m.caps && m.caps.ocr);
        card.querySelector('[data-c="enabled"]').checked = m.enabled !== false;
        card.querySelector(".ai-models-caps-preview").textContent = capsLabel(m.caps);

        card.addEventListener("click", function (e) {
          var btn = e.target.closest("[data-act]");
          if (!btn) return;
          var act = btn.getAttribute("data-act");
          if (act === "up" || act === "down") move(m.id, act);
          else if (act === "del") remove(m.id);
          else if (act === "save") saveCard(card, m.id);
          else if (act === "ping") pingModel(m.id, card);
        });

        section.appendChild(card);
      });

      var addWrap = document.createElement("div");
      addWrap.className = "ai-models-tier-add";
      var addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "ai-models-btn ai-models-btn--ghost";
      addBtn.textContent = t("+ 新增模型", "+ Add model");
      addBtn.addEventListener("click", function () {
        addBlank(tier);
      });
      addWrap.appendChild(addBtn);
      section.appendChild(addWrap);

      listEl.appendChild(section);
    });
  }

  /** 加载失败时清掉旧画面：避免把上一次渲染的旧数据当成最新数据 */
  function renderListError(msg) {
    if (!listEl) return;
    listEl.innerHTML = "";
    var p = document.createElement("p");
    p.className = "ai-models-empty";
    p.textContent = msg || "";
    listEl.appendChild(p);
  }

  function readCard(card) {
    var baseUrl = card.querySelector('[data-f="baseUrl"]').value.trim();
    var apiKeyEnv = card.querySelector('[data-f="apiKeyEnv"]').value.trim();
    // 纠错：密钥栏误贴 URL / 与 Base URL 对调
    if (/^https?:\/\//i.test(apiKeyEnv) || apiKeyEnv.indexOf("://") >= 0) {
      if (!baseUrl || /^[A-Z][A-Z0-9_]*$/.test(baseUrl)) {
        var prev = baseUrl;
        baseUrl = apiKeyEnv.replace(/\/+$/, "");
        apiKeyEnv = /^[A-Z][A-Z0-9_]*$/.test(prev) ? prev : "";
      } else {
        apiKeyEnv = "";
      }
    }
    if (!apiKeyEnv && baseUrl) {
      var u = baseUrl.toLowerCase();
      if (u.indexOf("aliyuncs.com") >= 0 || u.indexOf("dashscope") >= 0) {
        apiKeyEnv = "ALIYUN_MAAS_API_KEY";
      } else if (u.indexOf("siliconflow") >= 0) {
        apiKeyEnv = "SILICONFLOW_API_KEY";
      } else if (u.indexOf("deepseek") >= 0) {
        apiKeyEnv = "DEEPSEEK_API_KEY";
      } else if (u.indexOf("volces.com") >= 0 || u.indexOf("ark.") >= 0) {
        apiKeyEnv = "ARK_API_KEY";
      }
    }
    var attemptRaw = card.querySelector('[data-f="attemptTimeoutMs"]').value.trim();
    var attemptPatch;
    if (attemptRaw === "") {
      attemptPatch = null;
    } else {
      var attemptN = Number(attemptRaw);
      attemptPatch = Number.isFinite(attemptN) ? Math.floor(attemptN) : attemptRaw;
    }
    return {
      label: card.querySelector('[data-f="label"]').value.trim(),
      modelId: card.querySelector('[data-f="modelId"]').value.trim(),
      baseUrl: baseUrl,
      apiKeyEnv: apiKeyEnv,
      enabled: card.querySelector('[data-c="enabled"]').checked,
      // 总是带 effort 键：merge 语义下既能保留现值，也能显式清空（选回「不传」）
      effort: card.querySelector('[data-f="effort"]').value,
      attemptTimeoutMs: attemptPatch,
      caps: {
        // 文本能力按卡片实际勾选回传（不再硬编码 true，避免把 caps.text=false 悄悄改回 true）
        text: card.querySelector('[data-c="text"]').checked,
        vision: card.querySelector('[data-c="vision"]').checked,
        video: card.querySelector('[data-c="video"]').checked,
        audio: card.querySelector('[data-c="audio"]').checked,
        ocr: card.querySelector('[data-c="ocr"]').checked,
      },
    };
  }

  function pingPayload(extra) {
    return Object.assign({ phone: currentPhone() }, extra || {});
  }

  /** 保存进行中：禁用该卡片的所有按钮 */
  function setCardBusy(card, busy) {
    if (!card) return;
    var btns = card.querySelectorAll("button");
    for (var i = 0; i < btns.length; i++) {
      btns[i].disabled = !!busy;
    }
  }

  /**
   * 统一的「提交 → 判定 → 反馈」封装。
   * 任何分支都有明确可见的结果：成功给「已保存 @<ISO>（服务器已确认）」，
   * 失败给顶部错误条（含 HTTP 状态码与服务端 error），且失败时**不重绘**（保留用户正在编辑的输入）。
   */
  function runAction(opts) {
    var o = opts || {};
    var id = String(o.id || "");
    var card = o.card || null;
    if (id && inflight[id]) return Promise.resolve(null);
    if (id) inflight[id] = true;
    if (card) setCardBusy(card, true);
    if (o.busyText) setStatus(o.busyText);
    return api(o.method || "POST", o.body)
      .then(function (x) {
        if (!x.ok || !x.data || !x.data.success) {
          showError(describeError(x));
          return null;
        }
        clearError();
        var d = x.data;
        if (d.models) cache = d.models;
        var tsText = d.updatedAt ? fmtTs(d.updatedAt) : "";
        if (d.updatedAt) lastSavedAt = Number(d.updatedAt) || 0;
        if (o.text) {
          setStatus(String(o.text).replace("{ts}", tsText));
        } else if (tsText) {
          setStatus(
            t("已保存 @", "Saved @") + tsText + t("（服务器已确认）", " (server confirmed)")
          );
        } else if (o.okText) {
          setStatus(o.okText);
        }
        render();
        notifyChanged();
        return d;
      })
      .catch(function (err) {
        showError(t("操作失败：", "Failed: ") + errText(err));
        return null;
      })
      .then(function (d) {
        if (id) delete inflight[id];
        if (card) setCardBusy(card, false);
        return d;
      });
  }

  function pingModel(id, card) {
    var problem = phoneProblem();
    if (problem) {
      showError(problem);
      return;
    }
    // 试通前先按卡片当前填写值保存，避免 KV 里还是旧 baseUrl
    var patch = readCard(card);
    patch.id = id;
    var existing = cache.find(function (m) {
      return m.id === id;
    });
    if (existing) {
      patch.tier = existing.tier;
      patch.order = existing.order;
    }
    setStatus(t("保存并试通中…", "Saving & pinging…"));
    api("POST", { action: "update", id: id, model: patch })
      .then(function (x) {
        if (!x.ok || !x.data || !x.data.success) {
          showError(describeError(x));
          return null;
        }
        cache = x.data.models || cache;
        return fetchJson("/api/llm-ping", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          cache: "no-store",
          body: JSON.stringify(pingPayload({ id: id })),
        });
      })
      .then(function (pack) {
        if (!pack) return;
        if (!pack.ok || !pack.data) {
          showError(describeError(pack));
          return;
        }
        clearError();
        showPingResult(pack.data);
        render();
      })
      .catch(function (err) {
        showError(t("试通失败：", "Ping failed: ") + errText(err));
      });
  }

  function showPingResult(j) {
    if (!j) {
      setStatus("empty response", true);
      return;
    }
    var label = (j.target && (j.target.label || j.target.modelId)) || "";
    if (j.success) {
      setStatus(
        "✓ " +
          label +
          "  " +
          (j.latencyMs || 0) +
          "ms  →  " +
          String(j.reply || "").replace(/\s+/g, " ").slice(0, 80)
      );
    } else {
      setStatus(
        "✗ " + label + "  " + (j.error || "failed") + "  (" + (j.latencyMs || 0) + "ms)",
        true
      );
    }
  }

  function saveCard(card, id) {
    var problem = phoneProblem();
    if (problem) {
      showError(problem);
      return;
    }
    var patch = readCard(card);
    patch.id = id;
    var existing = cache.find(function (m) {
      return m.id === id;
    });
    if (existing) {
      patch.tier = existing.tier;
      patch.order = existing.order;
    }
    runAction({
      id: id,
      card: card,
      body: { action: "update", id: id, model: patch },
      busyText: t("保存中…", "Saving…"),
    });
  }

  function addBlank(tier) {
    var problem = phoneProblem();
    if (problem) {
      showError(problem);
      return;
    }
    runAction({
      id: "__add__" + tier,
      body: {
        action: "add",
        model: {
          tier: tier,
          label: tier === 1 ? "新前锋模型" : tier === 2 ? "新主力模型" : "新军师模型",
          modelId: "model-id",
          baseUrl: "https://api.example.com/v1",
          apiKeyEnv: "",
          caps: { text: true, vision: false, video: tier === 3, audio: false, ocr: false },
        },
      },
      busyText: t("添加中…", "Adding…"),
      text: t("已添加 @", "Added @") + "{ts}" + t("，请改成真实配置后点保存", " — edit then Save"),
    });
  }

  function move(id, direction) {
    var problem = phoneProblem();
    if (problem) {
      showError(problem);
      return;
    }
    runAction({
      id: id,
      body: { action: "move", id: id, direction: direction },
      busyText: t("调整顺序中…", "Reordering…"),
      text: t("顺序已调整 @", "Order updated @") + "{ts}",
    });
  }

  function remove(id) {
    var problem = phoneProblem();
    if (problem) {
      showError(problem);
      return;
    }
    if (!confirm(t("确定删除该模型？", "Delete this model?"))) return;
    runAction({
      id: id,
      body: { action: "delete", id: id },
      busyText: t("删除中…", "Deleting…"),
      text: t("已删除 @", "Deleted @") + "{ts}",
    });
  }

  function loadAdmin(force) {
    ensureUi();
    var problem = phoneProblem();
    if (problem) setStatus(problem, true);
    setStatus(t("加载中…", "Loading…"));
    var phone = currentPhone();
    var url = phone
      ? "/api/llm-models?admin=1&phone=" + encodeURIComponent(phone)
      : "/api/llm-models";
    // 响应统一走 readResponse：非 JSON / 断网也走同一条错误出口（见 Debugger 注记 2）
    return fetchJson(url)
      .then(function (x) {
        if (!x.ok || !x.data || !x.data.success) {
          showError(describeError(x));
          renderListError(
            t(
              "加载失败：以下不是最新数据，请点「刷新」重试。",
              "Load failed — the list below is not up to date. Click Reload."
            )
          );
          return;
        }
        cache = x.data.models || [];
        var counts = [1, 2, 3].map(function (tier) {
          return cache.filter(function (m) {
            return m.tier === tier;
          }).length;
        });
        setStatus(
          t("一/二/三梯队：", "Tier 1/2/3: ") +
            counts.join(" / ") +
            t(" 个模型", " models") +
            (x.data.migrated
              ? t("（已把原内置第一梯队迁入模型库）", " (built-in tier 1 migrated)")
              : "") +
            (x.data.seeded ? t("（已写入默认种子）", " (seeded)") : "") +
            (lastSavedAt
              ? t("｜上次保存 @", " | last saved @") + fmtTs(lastSavedAt)
              : "")
        );
        render();
        if (force) notifyChanged();
      })
      .catch(function (err) {
        showError(t("加载失败：", "Load failed: ") + errText(err));
        renderListError(
          t(
            "加载失败：以下不是最新数据，请点「刷新」重试。",
            "Load failed — the list below is not up to date. Click Reload."
          )
        );
      });
  }

  function notifyChanged() {
    try {
      if (global.AiAssist && typeof global.AiAssist.reloadModels === "function") {
        global.AiAssist.reloadModels();
      }
    } catch (e) {}
    try {
      global.dispatchEvent(new CustomEvent("hzdv-llm-models-changed"));
    } catch (e2) {}
  }

  function open() {
    ensureUi();
    overlay.hidden = false;
    document.body.classList.add("ai-models-open");
    loadAdmin(false);
  }

  function close() {
    if (!overlay) return;
    // 保存进行中：先确认，不静默吞掉正在提交的请求
    if (Object.keys(inflight).length > 0) {
      if (
        !confirm(
          t(
            "有保存操作正在进行，确定关闭？",
            "A save is in progress. Close anyway?"
          )
        )
      ) {
        return;
      }
    }
    overlay.hidden = true;
    document.body.classList.remove("ai-models-open");
  }

  /** 公开列表，供 agent 下拉 */
  function fetchPickerModels() {
    return fetch("/api/llm-models", { cache: "no-store" })
      .then(function (r) {
        return r.json();
      })
      .then(function (j) {
        if (!j || !j.success) return [];
        return j.models || [];
      })
      .catch(function () {
        return [];
      });
  }

  global.AiAssistModels = {
    open: open,
    close: close,
    fetchPickerModels: fetchPickerModels,
  };

  function bindOpsMenuEntry() {
    var menuBtn = document.getElementById("topNavAiModels");
    if (!menuBtn || menuBtn.dataset.aiModelsBound === "1") return;
    menuBtn.dataset.aiModelsBound = "1";
    menuBtn.addEventListener("click", function () {
      if (localStorage.getItem("leng_logged_in") !== "1") {
        alert(
          t("请先登录后再打开 AI 模型库", "Please log in to open AI Models")
        );
        return;
      }
      // 开发期：任意登录用户可调试；正式改为仅超管
      open();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindOpsMenuEntry);
  } else {
    bindOpsMenuEntry();
  }
})(typeof window !== "undefined" ? window : this);
