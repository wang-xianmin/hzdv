/**
 * Passkey QR 登录 · 桌面控制器。
 * init → 本地渲染二维码（不外发 sid）→ 倒计时 → 轮询 → 检测到请求（掩码手机号短暂可见）
 * → 自动 claim 取一次性 token → setSessionCookie（真会话）→ 关闭弹层。
 */
(function (global) {
  "use strict";

  var POLL_INTERVAL_MS = 1500;
  /** 掩码手机号展示多久后自动 claim（保证用户能看清「谁在登录」） */
  var CLAIM_DELAY_MS = 500;
  /** claim 失败后的可见重试按钮（由本文件动态创建，见 showRetry 注释） */
  var RETRY_BTN_ID = "registerPasskeyQrRetryBtn";
  var state = {
    sid: "",
    qrUrl: "",
    expiresAt: 0,
    pollTimer: null,
    tickTimer: null,
    claimTimer: null,
    polling: false,
    /** claim 锁：一次会话只允许 claim 一次（自动 claim / 重试 / 旧 confirm 入口并发时也只走一遍） */
    claiming: false,
  };

  function el(id) {
    return document.getElementById(id);
  }

  function authApi() {
    return global.HZDVPasskeyAuth;
  }

  /** 可观测性：ready / claim 结果各一行；sid 只留头尾，避免日志泄露完整会话 id */
  function logInfo(msg) {
    try {
      if (global.console && typeof global.console.info === "function") {
        global.console.info("[passkey-qr] " + msg);
      }
    } catch (e) {}
  }

  function maskSid(sid) {
    var s = String(sid || "");
    if (!s) return "";
    if (s.length <= 6) return "***";
    return s.slice(0, 3) + "***" + s.slice(-3);
  }

  function setStatus(text, kind) {
    var status = el("registerLoginStatusPasskey");
    if (!status) return;
    status.textContent = text || "";
    status.classList.remove("is-ok", "is-error", "is-pending");
    if (kind) status.classList.add("is-" + kind);
  }

  function setAccount(text) {
    var box = el("registerPasskeyQrAccount");
    if (!box) return;
    box.textContent = text || "";
    box.hidden = !text;
  }

  /**
   * claim 失败后的可见重试入口（文案 + 可点击按钮）。
   * 按钮由本文件动态创建，不依赖 login-shell markup：
   *   ① 本次上线可以只动 passkey-qr.js（线上 login-shell.js 已是「无确认按钮」版，天然成对）；
   *   ② 跨文件 DOM 契约不再漂移 —— 本次 split-brain 正是跨文件契约漂移造成的。
   * 显隐一律走 inline style.display：.lreg-root .register-primary-btn{display:block}
   * 的优先级高于浏览器默认的 [hidden]{display:none}，用 hidden 属性会让按钮常驻可见。
   */
  function hideRetry() {
    var btn = el(RETRY_BTN_ID);
    if (btn) btn.style.display = "none";
  }

  function showRetry() {
    var btn = el(RETRY_BTN_ID);
    if (!btn) {
      var host = el("registerLoginStatusPasskey");
      if (!host || !host.parentNode) return;
      btn = document.createElement("button");
      btn.id = RETRY_BTN_ID;
      btn.type = "button";
      btn.className = "register-primary-btn";
      btn.textContent = "重试登录";
      btn.style.display = "none";
      btn.addEventListener("click", function () {
        btn.style.display = "none";
        claimAndFinish();
      });
      host.parentNode.insertBefore(btn, host.nextSibling);
    }
    btn.style.display = "block";
  }

  function stop() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    if (state.tickTimer) clearInterval(state.tickTimer);
    if (state.claimTimer) clearTimeout(state.claimTimer);
    state.pollTimer = null;
    state.tickTimer = null;
    state.claimTimer = null;
    state.polling = false;
  }

  /** 登录弹层未打开时停止轮询/倒计时，避免后台空转。 */
  function isModalOpen() {
    var panel = document.getElementById("registerPanel");
    if (!panel) return true;
    return !!panel.classList.contains("show");
  }

  function renderQr(url) {
    var box = el("registerPasskeyQrBox");
    if (!box) return false;
    var factory = global.qrcode;
    if (typeof factory !== "function") {
      setStatus("二维码组件加载失败，请刷新页面重试。", "error");
      return false;
    }
    try {
      var qr = factory(0, "M");
      qr.addData(url);
      qr.make();
      box.innerHTML = qr.createSvgTag({
        cellSize: 4,
        margin: 2,
        scalable: true,
        alt: { text: "用手机扫码登录 HZDV" },
        title: { text: "HZDV 通行密钥登录" },
      });
      var svg = box.querySelector("svg");
      if (svg) {
        svg.style.width = "160px";
        svg.style.height = "160px";
        svg.style.display = "block";
      }
      return true;
    } catch (e) {
      setStatus("二维码生成失败，请刷新页面重试。", "error");
      return false;
    }
  }

  function startCountdown() {
    if (state.tickTimer) clearInterval(state.tickTimer);
    state.tickTimer = setInterval(function () {
      if (!isModalOpen()) {
        stop();
        return;
      }
      var box = el("registerPasskeyQrCountdown");
      var remain = Math.max(0, Math.ceil((state.expiresAt - Date.now()) / 1000));
      if (box) box.textContent = remain > 0 ? "二维码将在 " + remain + " 秒后刷新" : "";
      if (remain <= 0) {
        stop();
        start();
      }
    }, 1000);
  }

  function startPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.polling = true;
    state.pollTimer = setInterval(poll, POLL_INTERVAL_MS);
    poll();
  }

  async function poll() {
    if (!state.polling || !state.sid) return;
    if (!isModalOpen()) {
      stop();
      return;
    }
    var auth = authApi();
    if (!auth || typeof auth.fetchJSON !== "function") return;
    try {
      var data = await auth.fetchJSON("/api/passkey/qr/poll?sid=" + encodeURIComponent(state.sid));
      var status = data && data.status;
      if (status === "pending") return;
      if (status === "ready") {
        state.polling = false;
        if (state.pollTimer) clearInterval(state.pollTimer);
        state.pollTimer = null;
        var masked = (data.user && data.user.userKeyMasked) || "";
        setAccount(masked ? "检测到登录请求：" + masked : "检测到登录请求");
        setStatus("正在完成登录…", "pending");
        logInfo("ready sid=" + maskSid(state.sid) + " account=" + (masked || "?"));
        // 产品拍板：手机验通后电脑自动登录，不再等用户点「确认登录」。
        // 掩码手机号短暂可见（CLAIM_DELAY_MS）后自动 claim；弹层已关则放弃，避免无感知登录。
        if (state.claimTimer) clearTimeout(state.claimTimer);
        state.claimTimer = setTimeout(function () {
          state.claimTimer = null;
          if (!isModalOpen()) {
            // 弹层已被关掉 → 放弃本次自动登录，不要在用户无感知的情况下登进去
            logInfo("abandon: modal closed sid=" + maskSid(state.sid));
            setAccount("");
            return;
          }
          claimAndFinish();
        }, CLAIM_DELAY_MS);
        return;
      }
      if (status === "success") {
        state.polling = false;
        if (state.pollTimer) clearInterval(state.pollTimer);
        state.pollTimer = null;
        setStatus("登录会话已交接，请重新扫码。", "error");
        logInfo("session already handed over sid=" + maskSid(state.sid));
        return;
      }
      if (status === "expired") {
        stop();
        start();
        return;
      }
      // unknown / 其它
      state.polling = false;
      if (state.pollTimer) clearInterval(state.pollTimer);
      state.pollTimer = null;
      setStatus("二维码已失效，请重新扫码。", "error");
    } catch (err) {
      // 轮询失败不致命：继续轮询直到超时
    }
  }

  async function start() {
    stop();
    // 新会话：解锁 claim（stop 已清掉上一轮挂起的自动 claim 定时器）
    state.claiming = false;
    hideRetry();
    setAccount("");
    var auth = authApi();
    if (!auth || typeof auth.fetchJSON !== "function") {
      setStatus("功能暂不可用，请稍后再试。", "error");
      return;
    }
    setStatus("正在生成二维码…", "pending");
    try {
      var data = await auth.fetchJSON("/api/passkey/qr/init", { method: "POST" });
      if (!data || !data.session_id || !data.qr_url) throw new Error("bad_init");
      state.sid = String(data.session_id);
      state.qrUrl = String(data.qr_url);
      state.expiresAt = Number(data.expires_at) || Date.now() + 300000;
      if (!renderQr(state.qrUrl)) return;
      setStatus("请使用手机扫码登录。", "pending");
      startCountdown();
      startPolling();
    } catch (err) {
      var status = err && err.status;
      if (status === 503) {
        setStatus("功能暂不可用（服务端尚未启用扫码登录）。", "error");
      } else if (status === 429) {
        setStatus("尝试过于频繁，请稍后再试。", "error");
      } else {
        setStatus("二维码生成失败，请稍后再试。", "error");
      }
    }
  }

  /**
   * type 掩码归一：统一成 9 位二进制串再交给 applyCurrentUserGlobals。
   * 原因：app-stubs.js 的 parseUserTypeMask 把「纯 0/1 串」按二进制解析，
   * 十进制掩码 10 / 11 / 100 / 101 / 110 / 111 会被误读（10 → 2、100 → 4），
   * 桌面端登录后九 FLAG 会少位。9 位二进制串与 KV metadata.type、
   * user-list-grid.js / login.js 的写入口径一致（只改表示、不改 D3 语义）。
   */
  function normalizeTypeMask(type) {
    var mask = 0;
    if (typeof type === "number" && isFinite(type)) {
      mask = type >>> 0;
    } else {
      var raw = String(type == null ? "" : type).trim();
      if (!raw) mask = 0;
      else if (/^[01]+$/.test(raw)) mask = parseInt(raw, 2) >>> 0;
      else mask = (Number(raw) || 0) >>> 0;
    }
    return mask.toString(2).padStart(9, "0");
  }

  /**
   * 桌面端登录收尾：写入服务端签发的会话 Cookie + 复用既有客户端登录态逻辑 + 关闭弹层。
   * @param {Object} user 服务端回带的用户投影，两种形态都要兼容：
   *   扫码 claim（平铺）：{userKey, userUuid, type, stored_username, stored_email}
   *   本机 verify（嵌套）：{userKey, userUuid, stored_username, stored_email, user_data:{type, …}}
   *   type 分别落在 info.type 与 info.user_data.type（九位掩码，拍板 D3）。
   */
  function applyDesktopLogin(user) {
    var info = user || {};
    var phone = String(info.userKey || "").replace(/^phone:/, "");
    var uuid = String(info.userUuid || "");
    /**
     * 用户名/邮箱：优先服务端回带的 stored_username / stored_email
     * （扫码 claim 与本机 verify 用的是同一对字段名），其次 user_data.name / user_data.email；
     * 都没有就空串 ⇒ 顶栏按 app-stubs 的 username||phone||"已登录" 显示手机号。
     * 禁中文假名兜底：假名会被写进 leng_user.username，污染客服署名与资料页回显。
     */
    var username = String(info.stored_username || (info.user_data && info.user_data.name) || "");
    var email = String(info.stored_email || (info.user_data && info.user_data.email) || "");
    /**
     * type 双形态：扫码 claim 平铺（info.type），本机 verify 嵌套（info.user_data.type）。
     * 只读平铺会让本机通行密钥登录的九位 FLAG 全 0（运维菜单不解锁）。
     * 用 != null 而不是 ||：type=0 是合法掩码，不能被当成空值吞掉。
     */
    var rawType = info.type != null ? info.type : info.user_data ? info.user_data.type : undefined;
    /** user_data 透传（保住 wxu_prefix / other_data / avatar 等），再覆盖归一后的 type */
    var userData = {};
    if (info.user_data && typeof info.user_data === "object") {
      for (var uk in info.user_data) {
        if (Object.prototype.hasOwnProperty.call(info.user_data, uk)) userData[uk] = info.user_data[uk];
      }
    }
    userData.type = normalizeTypeMask(rawType);
    if (typeof global.markProfileNavUnlockedByLogin === "function") {
      global.markProfileNavUnlockedByLogin(phone, username, email, "", uuid, userData);
    }
    if (global.L_ENG_Register && typeof global.L_ENG_Register.close === "function") {
      global.L_ENG_Register.close();
    }
    if (typeof global.syncAuthMenuMode === "function") global.syncAuthMenuMode();
  }

  /**
   * claim 一次性 sessionToken 并完成登录。
   * state.claiming 锁：保证一次会话只 claim 一次
   * （自动 claim、重试按钮与旧 confirm 入口同时触发时也只有一次请求真正发出；
   *  服务端 claim 本身是一次性 CAS，第二次会 409）。
   */
  async function claimAndFinish() {
    if (!state.sid) return;
    if (state.claiming) return;
    var auth = authApi();
    if (!auth || typeof auth.fetchJSON !== "function") return;
    state.claiming = true;
    setStatus("正在完成登录…", "pending");
    var token = null;
    var user = null;
    try {
      var data = await auth.fetchJSON("/api/passkey/qr/claim?sid=" + encodeURIComponent(state.sid), {
        method: "POST",
      });
      token = data && data.sessionToken;
      user = (data && data.user) || {};
      if (!token) throw new Error("no_token");
    } catch (err) {
      // 允许重试：解锁 claim，并把可见重试入口亮出来（不再静默卡死）
      state.claiming = false;
      var st = err && err.status;
      logInfo("claim failed sid=" + maskSid(state.sid) + " status=" + (st || "?"));
      if (st === 409) {
        // 一次性 token 已被领取：重试无意义，只能重新扫码
        setStatus("登录会话已被领取，请重新扫码。", "error");
        hideRetry();
      } else {
        setStatus("登录未完成，请重试。", "error");
        showRetry();
      }
      return;
    }
    /**
     * 成功路径：一次性 token 已到手，**不再回到失败分支**。
     * UI 收尾（写 Cookie / 关弹层 / 刷登录态）单独 try：
     * applyDesktopLogin 抛错时若落进上面的 catch，就会解锁 claiming + 亮出重试按钮，
     * 而 token 已被服务端消费，再 claim 必 409，反而把「已登录」显示成「登录未完成」。
     */
    logInfo("claim ok sid=" + maskSid(state.sid));
    try {
      // 真会话：服务端签发的 token 写入 Cookie（hzdv_session）
      auth.setSessionCookie(token);
    } catch (cookieErr) {
      logInfo("claim ok but setSessionCookie failed: " + (cookieErr && (cookieErr.message || cookieErr)));
    }
    try {
      stop();
      hideRetry();
      applyDesktopLogin(user);
      setStatus("登录成功", "ok");
    } catch (uiErr) {
      logInfo("claim ok but ui finalize failed: " + (uiErr && (uiErr.message || uiErr)));
      try {
        setStatus("登录成功", "ok");
      } catch (e) {}
    }
  }

  /**
   * 兼容旧绑定：产品已改为「检测到请求即自动登录」，这里保留为转调 claim 的入口，
   * 不再有「确认登录」按钮。
   */
  function confirm() {
    return claimAndFinish();
  }

  global.HZDVPasskeyQr = {
    start: start,
    stop: stop,
    confirm: confirm,
    claim: claimAndFinish,
    applyDesktopLogin: applyDesktopLogin,
    /** 版本戳：与 index.html 里 passkey-qr.js?v= 必须同源（改客户端内容就同步 bump 两处） */
    version: "20261208qr2",
  };
  logInfo("loaded version=" + global.HZDVPasskeyQr.version);
})(typeof window !== "undefined" ? window : globalThis);
