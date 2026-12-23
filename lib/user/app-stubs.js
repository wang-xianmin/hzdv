(function () {
  "use strict";

  [
    "topMoreDigitTpl",
    "userListModalCloseBtn",
    "avatarManageModalCloseBtn",
    "avatarManageModalOverlay",
    "avatarManageSaveBtn",
    "avatarManageDeleteBtn",
    "avatarManageResetBtn",
    "avatarManageDropZone",
    "avatarManagePreviewImg",
    "avatarManagePlaceholder",
    "avatarManageIsBgCheckbox",
    "avatarManagePendingThumbDataUrl",
    "avatarManagePendingIsRound",
    "avatarManageModalBodyOverflowPrev",
    "avatarManageSelectedSaved",
    "avatarSavedRoundStrip",
    "avatarSavedSquareStrip",
  ].forEach(function (name) {
    if (typeof window[name] === "undefined") {
      window[name] = null;
    }
  });

  window.avatarSavedRoundList = window.avatarSavedRoundList || [];
  window.avatarSavedSquareList = window.avatarSavedSquareList || [];
  window.syncHomeComposerAvatar = window.syncHomeComposerAvatar || function () {};

  window.dbgTagged = function (code, body) {
    return "[" + String(code || "dbg") + "] " + String(body || "");
  };

  window.loginDebugDockEmit = function (level, message) {
    var fn = console[level] || console.log;
    fn.call(console, message);
  };

  window.bindPasswordHalfwidthInput = function (el) {
    if (!el) return;
    el.addEventListener("input", function () {
      var v = el.value;
      if (typeof v.normalize === "function") {
        var n = v.normalize("NFKC");
        if (n !== v) el.value = n;
      }
    });
  };

  window.stopPolling = function () {
    if (window.qrTimer) {
      clearInterval(window.qrTimer);
      window.qrTimer = null;
    }
  };

  if (typeof window.qrTimer === "undefined") {
    window.qrTimer = null;
  }

  /**
   * KV metadata.type 掩位（type_layout=v2 九位，与 DVDoc KV 设计一致）：
   * 0x01 超级用户 / 0x02 技术调试员 / 0x04 内容审核总负责 / 0x08 内容审核员 /
   * 0x10 内容开发 / 0x20 内容未分类 / 0x40 A类用户 / 0x80 B类用户 / 0x100 C类用户。
   * 纪律：MASK_* 才参与按位与运算；USER_TYPE_* 仅为 0|1 登录态 FLAG。
   */
  window.MASK_SUPERUSER = 0x01; // 000000001 超级用户
  window.MASK_DBG_STF = 0x02; // 000000010 网站技术调试员
  window.MASK_CNT_MGR = 0x04; // 000000100 内容审核总负责
  window.MASK_CNT_STF = 0x08; // 000001000 内容审核人员
  window.MASK_CNT_DEV = 0x10; // 000010000 内容开发
  window.MASK_CNT_UNSPEC = 0x20; // 000100000 内容未分类
  window.MASK_UA = 0x40; // 001000000 A类用户
  window.MASK_UB = 0x80; // 010000000 B类用户
  window.MASK_UC = 0x100; // 100000000 C类用户

  /** 九个登录态 FLAG（0|1）：仅 applyCurrentUserGlobals 写入，仅 clearCurrentUserGlobals 清零 */
  window.USER_TYPE_SUPERUSER = 0; // 超级用户
  window.USER_TYPE_DBG_STF = 0; // 网站技术调试员
  window.USER_TYPE_CNT_MGR = 0; // 内容审核总负责
  window.USER_TYPE_CNT_STF = 0; // 内容审核人员
  window.USER_TYPE_CNT_DEV = 0; // 内容开发
  window.USER_TYPE_CNT_UNSPEC = 0; // 内容未分类
  window.USER_TYPE_UA = 0; // A类用户
  window.USER_TYPE_UB = 0; // B类用户
  window.USER_TYPE_UC = 0; // C类用户

  /** 系统运维下拉：超管 | 技术员 | 内容审核岗（具体子项再细分）；组长靠 g_role */
  var MASK_OPS_MENU =
    window.MASK_SUPERUSER |
    window.MASK_DBG_STF |
    window.MASK_CNT_MGR |
    window.MASK_CNT_STF;

  /** 完整运维子项（AI 模型库、系统设置等） */
  var MASK_OPS_FULL = window.MASK_SUPERUSER | window.MASK_DBG_STF;

  /** 网站背景 / 产品目录 / 企业问答 */
  var MASK_OPS_HERO =
    MASK_OPS_FULL | window.MASK_CNT_MGR | window.MASK_CNT_STF;

  /** 正式收紧：不再对任意登录开放运维/口译 */
  window.OPS_TEMP_OPEN_TO_ANY_LOGIN = false;
  window.TRANSLATOR_TEMP_OPEN_TO_ANY_LOGIN = false;

  /**
   * 归一 metadata.type 为数值掩码：纯 0/1 串按二进制解析，其它按十进制。
   * 兼容层（D2 过渡期）：type 为空而 legacy uA 非空时只读回退解析 uA（存量已是新位，不移位）；
   * 该回退为临时兼容，list-kv-users 审计（type 空 && uA 非空）归零后删除。
   */
  function parseUserTypeMask(userData) {
    if (!userData) return 0;
    var raw = "";
    if (userData.type != null && String(userData.type) !== "") {
      raw = String(userData.type);
    } else if (userData.uA != null && String(userData.uA) !== "") {
      raw = String(userData.uA);
    }
    raw = String(raw).trim();
    if (!raw) return 0;
    if (/^[01]+$/.test(raw)) return parseInt(raw, 2) || 0;
    var n = Number(raw);
    return isFinite(n) ? n >>> 0 : 0;
  }

  function parseUserGRole(userData) {
    return userData && Number(userData.g_role) === 1 ? 1 : 0;
  }

  function parseUserGroup(userData) {
    return userData && userData.group != null ? String(userData.group) : "";
  }

  function resolveTypeMask(roleOrMask) {
    if (typeof roleOrMask === "number") return roleOrMask >>> 0;
    if (roleOrMask && typeof roleOrMask === "object") {
      return parseUserTypeMask(roleOrMask);
    }
    if (window.__currentUserRole) {
      return Number(window.__currentUserRole.type) || 0;
    }
    return Number(window.__currentUserTypeMask) || 0;
  }

  /** 登录后写入文档约定的全局变量 */
  window.applyCurrentUserGlobals = function (userData) {
    var data = userData && typeof userData === "object" ? userData : {};
    var typeMask = parseUserTypeMask(data);
    var gRole = parseUserGRole(data);
    var group = parseUserGroup(data);
    window.__currentUserGroup = group;
    window.__currentUserRole = { type: typeMask, g_role: gRole };
    window.__currentUserTypeMask = typeMask;
    /** 组长：KV value.g_role === 1；与 type 掩码独立 */
    window.__currentUserGRole = gRole;
    /** 九个 0|1 FLAG 与 MASK_* 九位一一对应；本函数是唯一写入点 */
    window.USER_TYPE_SUPERUSER = (typeMask & window.MASK_SUPERUSER) !== 0 ? 1 : 0;
    window.USER_TYPE_DBG_STF = (typeMask & window.MASK_DBG_STF) !== 0 ? 1 : 0;
    window.USER_TYPE_CNT_MGR = (typeMask & window.MASK_CNT_MGR) !== 0 ? 1 : 0;
    window.USER_TYPE_CNT_STF = (typeMask & window.MASK_CNT_STF) !== 0 ? 1 : 0;
    window.USER_TYPE_CNT_DEV = (typeMask & window.MASK_CNT_DEV) !== 0 ? 1 : 0;
    window.USER_TYPE_CNT_UNSPEC = (typeMask & window.MASK_CNT_UNSPEC) !== 0 ? 1 : 0;
    window.USER_TYPE_UA = (typeMask & window.MASK_UA) !== 0 ? 1 : 0;
    window.USER_TYPE_UB = (typeMask & window.MASK_UB) !== 0 ? 1 : 0;
    window.USER_TYPE_UC = (typeMask & window.MASK_UC) !== 0 ? 1 : 0;
    return window.__currentUserRole;
  };

  /** 规范化并写入当前登录手机号（个人资料 / KV 键 phone:xxx） */
  window.setCurrentUserPhone = function (phone) {
    var digits = String(phone || "").replace(/\D/g, "");
    window.__currentUserPhone = digits;
    try {
      if (digits) localStorage.setItem("leng_phone", digits);
      else localStorage.removeItem("leng_phone");
    } catch (e) {}
    return digits;
  };

  window.getCurrentUserPhone = function () {
    var p = String(window.__currentUserPhone || "").replace(/\D/g, "");
    if (p) return p;
    try {
      p = String(localStorage.getItem("leng_phone") || "").replace(/\D/g, "");
      if (p) {
        window.__currentUserPhone = p;
        return p;
      }
    } catch (e) {}
    var u = window.__LENG_USER;
    if (u && u.phone) {
      p = String(u.phone).replace(/\D/g, "");
      if (p) {
        window.__currentUserPhone = p;
        return p;
      }
    }
    return "";
  };

  /** KV 逻辑键，如 phone:13800138000 */
  window.getCurrentUserPhoneKey = function () {
    var p = window.getCurrentUserPhone();
    return p ? "phone:" + p : "";
  };

  window.clearCurrentUserGlobals = function () {
    window.__currentUserGroup = "";
    window.__currentUserRole = { type: 0, g_role: 0 };
    window.__currentUserTypeMask = 0;
    window.__currentUserGRole = 0;
    /** 九个 0|1 FLAG 清零；本函数是唯一清除点（登出 / 会话失效 / 启动初始化） */
    window.USER_TYPE_SUPERUSER = 0;
    window.USER_TYPE_DBG_STF = 0;
    window.USER_TYPE_CNT_MGR = 0;
    window.USER_TYPE_CNT_STF = 0;
    window.USER_TYPE_CNT_DEV = 0;
    window.USER_TYPE_CNT_UNSPEC = 0;
    window.USER_TYPE_UA = 0;
    window.USER_TYPE_UB = 0;
    window.USER_TYPE_UC = 0;
    window.__currentUserPhone = "";
    try {
      localStorage.removeItem("leng_phone");
    } catch (e) {}
  };

  window.userIsLoggedIn = function () {
    try {
      return localStorage.getItem("leng_logged_in") === "1";
    } catch (e) {
      return false;
    }
  };

  /** 各组组长（value.g_role === 1） */
  window.userIsGroupLeader = function () {
    if (Number(window.__currentUserGRole) === 1) return true;
    if (window.__currentUserRole && Number(window.__currentUserRole.g_role) === 1) {
      return true;
    }
    return false;
  };

  window.userIsOpsFull = function (roleOrMask) {
    return (resolveTypeMask(roleOrMask) & MASK_OPS_FULL) !== 0;
  };

  window.userCanSeeOpsUserList = function (roleOrMask) {
    return window.userIsOpsFull(roleOrMask) || window.userIsGroupLeader();
  };

  window.userCanManageHeroBackground = function (roleOrMask) {
    return (resolveTypeMask(roleOrMask) & MASK_OPS_HERO) !== 0;
  };

  window.userCanSeeOpsAiModels = function (roleOrMask) {
    return window.userIsOpsFull(roleOrMask);
  };

  window.userCanSeeOpsCatalog = function (roleOrMask) {
    // 与网站背景相同：超管 | 技术员 | 内容审核总负责 | 内容审核员
    return (resolveTypeMask(roleOrMask) & MASK_OPS_HERO) !== 0;
  };

  /** 企业问答修订：与网站背景 / 产品目录同权 */
  window.userCanSeeOpsAgentQa = function (roleOrMask) {
    return window.userCanSeeOpsCatalog(roleOrMask);
  };

  /** 聊天记录运维：仅超管 | 技术调试员 */
  window.userCanSeeOpsAgentConversations = function (roleOrMask) {
    return window.userIsOpsFull(roleOrMask);
  };

  window.userCanSeeOpsWebsearchRefine = function (roleOrMask) {
    return window.userIsOpsFull(roleOrMask);
  };

  window.userCanSeeOpsSystemSettings = function (roleOrMask) {
    return window.userIsOpsFull(roleOrMask);
  };

  /** 聊天范围：仅超级用户可见（技术调试员不可见，服务端 /api/chat-scope-topics 同样强制） */
  window.userCanSeeChatScope = function (roleOrMask) {
    return (resolveTypeMask(roleOrMask) & window.MASK_SUPERUSER) !== 0;
  };

  /** 翻译器：仅超级用户 */
  window.userCanUseTranslator = function (roleOrMask) {
    if (window.TRANSLATOR_TEMP_OPEN_TO_ANY_LOGIN) {
      return window.userIsLoggedIn();
    }
    return (resolveTypeMask(roleOrMask) & window.MASK_SUPERUSER) !== 0;
  };

  window.syncTranslatorNavVisibility = function () {
    var allow =
      window.userIsLoggedIn() && window.userCanUseTranslator();
    document.querySelectorAll(".auth-menu-translator").forEach(function (el) {
      el.hidden = !allow;
    });
  };

  /** 系统运维入口：有任一子项权限即显示（含组长） */
  window.userHasOpsMenuAccess = function (roleOrMask) {
    if (window.OPS_TEMP_OPEN_TO_ANY_LOGIN) {
      return window.userIsLoggedIn();
    }
    if (!window.userIsLoggedIn()) return false;
    var mask = resolveTypeMask(roleOrMask);
    if ((mask & MASK_OPS_MENU) !== 0) return true;
    if (window.userIsGroupLeader()) return true;
    return false;
  };

  function setOpsItemVisible(el, visible) {
    if (!el) return;
    var li = el.closest ? el.closest("li") : null;
    if (li) li.hidden = !visible;
    else el.hidden = !visible;
  }

  window.syncOpsMenuVisibility = function () {
    var loggedIn = window.userIsLoggedIn();
    var allowShell = loggedIn && window.userHasOpsMenuAccess();
    document.querySelectorAll(".auth-menu-ops").forEach(function (el) {
      el.hidden = !allowShell;
    });

    var showUserList = loggedIn && window.userCanSeeOpsUserList();
    var showHero = loggedIn && window.userCanManageHeroBackground();
    var showAi = loggedIn && window.userCanSeeOpsAiModels();
    var showCatalog =
      loggedIn &&
      (typeof window.userCanSeeOpsCatalog === "function"
        ? window.userCanSeeOpsCatalog()
        : window.userCanSeeOpsAiModels());
    var showAgentQa =
      loggedIn &&
      (typeof window.userCanSeeOpsAgentQa === "function"
        ? window.userCanSeeOpsAgentQa()
        : showCatalog);
    var showAgentConversations =
      loggedIn &&
      (typeof window.userCanSeeOpsAgentConversations === "function"
        ? window.userCanSeeOpsAgentConversations()
        : false);
    var showWebRefine =
      loggedIn &&
      (typeof window.userCanSeeOpsWebsearchRefine === "function"
        ? window.userCanSeeOpsWebsearchRefine()
        : window.userCanSeeOpsAiModels());
    var showSettings = loggedIn && window.userCanSeeOpsSystemSettings();
    var showChatScope =
      loggedIn &&
      (typeof window.userCanSeeChatScope === "function"
        ? window.userCanSeeChatScope()
        : false);

    setOpsItemVisible(document.getElementById("topNavUserList"), showUserList);
    setOpsItemVisible(document.getElementById("topNavHeroBackground"), showHero);
    setOpsItemVisible(document.getElementById("topNavCatalogAdmin"), showCatalog);
    setOpsItemVisible(document.getElementById("topNavAgentQa"), showAgentQa);
    setOpsItemVisible(
      document.getElementById("topNavAgentConversations"),
      showAgentConversations
    );
    setOpsItemVisible(document.getElementById("topNavAiModels"), showAi);
    setOpsItemVisible(document.getElementById("topNavWebsearchRefine"), showWebRefine);
    setOpsItemVisible(document.getElementById("topNavSystemSettings"), showSettings);
    setOpsItemVisible(document.getElementById("topNavChatScope"), showChatScope);

    if (!allowShell) {
      var opsMenu = document.getElementById("ops-menu");
      var opsToggle = document.getElementById("topNavSystemOps");
      if (opsMenu) opsMenu.classList.remove("open");
      if (opsToggle) opsToggle.setAttribute("aria-expanded", "false");
    }
  };

  window.unlockProfileNavPersist = function () {
    try {
      localStorage.setItem("leng_profile_unlocked", "1");
    } catch (e) {}
  };

  window.persistRegistrationReceiptFailure = function () {};

  /** 仅记录超管运维解锁状态；顶栏运维入口改由「系统运维」下拉控制，不再弹出旧运维条 */
  window.setAdminMenusVisible = function (visible) {
    try {
      sessionStorage.setItem(
        "L_ENG_admin_menu_unlocked_v1",
        visible ? "1" : "0"
      );
    } catch (e) {}
    var nav = document.getElementById("userAdminNav");
    if (nav) nav.hidden = true;
  };

  window.markProfileNavUnlockedByLogin = function (
    phone,
    username,
    email,
    password,
    uuid,
    userData
  ) {
    var data = userData || {};
    var user = {
      user_id: phone,
      phone: phone,
      username: username || "",
      email: email || "",
      password: password || (data && data.pwd) || "",
      uuid: uuid || "",
      user_data: data,
    };
    window.__LENG_USER = user;
    window.setCurrentUserPhone(phone);
    window.applyCurrentUserGlobals(data);
    try {
      localStorage.setItem("leng_user", JSON.stringify(user));
      localStorage.setItem("leng_logged_in", "1");
      localStorage.setItem("leng_profile_unlocked", "1");
    } catch (e) {}
    var loginLink = document.getElementById("topNavUserLogin");
    if (loginLink) {
      loginLink.textContent = username || phone || "已登录";
    }
    if (typeof window.syncTopMoreMenuAccess === "function") {
      window.syncTopMoreMenuAccess();
    }
    var typeMask = Number(window.__currentUserTypeMask) || 0;
    var isSuper = (typeMask & window.MASK_SUPERUSER) !== 0;
    /** 超管登录后直接展开运维条；调试员先靠「系统运维」入口再开 */
    window.setAdminMenusVisible(!!isSuper);
    if (typeof window.syncAuthMenuMode === "function") {
      window.syncAuthMenuMode();
    }
    if (typeof window.syncOpsMenuVisibility === "function") {
      window.syncOpsMenuVisibility();
    }
    if (typeof window.syncTranslatorNavVisibility === "function") {
      window.syncTranslatorNavVisibility();
    }
  };

  /** 顶栏登出：先恢复「登录」菜单；会话/收据清理后续再完善 */
  window.clearProfileNavOnLogout = function () {
    try {
      localStorage.removeItem("leng_logged_in");
      localStorage.removeItem("leng_profile_unlocked");
      localStorage.removeItem("leng_user");
    } catch (e) {}
    window.__LENG_USER = null;
    window.clearCurrentUserGlobals();
    window.setAdminMenusVisible(false);
    var loginLink = document.getElementById("topNavUserLogin");
    if (loginLink) {
      var lang = document.documentElement.lang === "en" ? "en" : "zh";
      loginLink.textContent = lang === "en" ? "Login" : "登录";
    }
    if (typeof window.syncTopMoreMenuAccess === "function") {
      window.syncTopMoreMenuAccess();
    }
    if (typeof window.syncAuthMenuMode === "function") {
      window.syncAuthMenuMode();
    }
    if (typeof window.syncOpsMenuVisibility === "function") {
      window.syncOpsMenuVisibility();
    }
    if (typeof window.syncTranslatorNavVisibility === "function") {
      window.syncTranslatorNavVisibility();
    }
    try {
      if (window.L_ENG_Register) {
        if (typeof window.L_ENG_Register.close === "function") {
          window.L_ENG_Register.close();
        }
        if (typeof window.L_ENG_Register.closeNew === "function") {
          window.L_ENG_Register.closeNew();
        }
      }
    } catch (e2) {}
  };

  window.clearCurrentUserGlobals();

  /** —— 个人资料弹窗依赖（与旧站 registration receipt 对齐，数据源为 leng_user） —— */
  window.ENABLE_AVATAR_DEBUG_TO_DOCK = window.ENABLE_AVATAR_DEBUG_TO_DOCK || false;
  window.DBG_A0002_2 = window.DBG_A0002_2 || "A0002-2";
  window.dbgEmitNetworkUpdateKvHint = window.dbgEmitNetworkUpdateKvHint || function () {};
  window.emitAvatarDiagnosticsToDebugDock =
    window.emitAvatarDiagnosticsToDebugDock || function () {};
  window.mergeAvatarHttpsFromDiagnostics =
    window.mergeAvatarHttpsFromDiagnostics ||
    function (val) {
      return val;
    };
  window.applyHomeComposerAvatarFromProfileSave =
    window.applyHomeComposerAvatarFromProfileSave || function () {};
  window.syncHomeComposerAvatar = window.syncHomeComposerAvatar || function () {};

  window.showBriefAppHint = function (msg) {
    try {
      if (typeof window.loginDebugDockEmit === "function") {
        window.loginDebugDockEmit("log", "[提示] " + String(msg || ""));
      }
    } catch (e) {}
    alert(String(msg || ""));
  };

  window.refreshTopAuthChrome = function () {
    var u = window.__LENG_USER;
    var link = document.getElementById("topNavUserLogin");
    if (link) {
      if (u && (u.username || u.phone)) {
        link.textContent = u.username || u.phone || "已登录";
      }
    }
    if (typeof window.syncAuthMenuMode === "function") {
      window.syncAuthMenuMode();
    }
    if (typeof window.syncOpsMenuVisibility === "function") {
      window.syncOpsMenuVisibility();
    }
  };

  window.normalizeStoredPlainPasswordForProfile = function (pwd) {
    var p = String(pwd == null ? "" : pwd);
    if (!p) return "";
    if (p.indexOf("$") === 0) return "";
    if (p.length > 80) return "";
    return p;
  };

  window.applyPinyinInitialsToEl = function (name, el) {
    if (!el) return;
    var s = String(name || "").trim();
    var ch = "";
    for (var i = s.length - 1; i >= 0; i--) {
      if (/[\u4e00-\u9fff]/.test(s.charAt(i))) {
        ch = s.charAt(i);
        break;
      }
    }
    if (!ch && s) ch = s.charAt(0).toUpperCase();
    el.textContent = ch || "?";
  };

  window.getCurrentAvatarOwnerId = function () {
    var u = window.__LENG_USER;
    if (u && u.uuid) return String(u.uuid);
    if (u && u.user_data && u.user_data.other_data) {
      return String(u.user_data.other_data);
    }
    if (u && u.phone) return "phone-" + String(u.phone);
    return "";
  };

  window.getReceiptAvatarUrl = function (rec) {
    var v = rec && rec.value;
    return (v && v.avatar_url && String(v.avatar_url)) || "";
  };

  window.getReceiptAvatarDataUrl = function (rec) {
    var v = rec && rec.value;
    return (v && v.avatar_data_url && String(v.avatar_data_url)) || "";
  };

  window.readStoredProfileAvatar = function (phone, ownerId) {
    try {
      var k = "L_ENG_profile_avatar_" + String(ownerId || phone || "");
      return localStorage.getItem(k) || "";
    } catch (e) {
      return "";
    }
  };

  window.writeStoredProfileAvatar = function (phone, ownerId, url) {
    try {
      var k = "L_ENG_profile_avatar_" + String(ownerId || phone || "");
      if (url) localStorage.setItem(k, String(url));
      else localStorage.removeItem(k);
    } catch (e) {}
  };

  window.clearStoredProfileAvatar = function (phone, ownerId) {
    window.writeStoredProfileAvatar(phone, ownerId, "");
  };

  window.readRegistrationReceipt = function () {
    try {
      if (localStorage.getItem("leng_logged_in") !== "1") return null;
      var raw = localStorage.getItem("leng_user");
      if (!raw) return null;
      var u = JSON.parse(raw);
      if (!u || !u.phone) return null;
      var ud = u.user_data && typeof u.user_data === "object" ? u.user_data : {};
      var phone = String(u.phone).replace(/\D/g, "") || String(u.phone);
      return {
        version: 1,
        keyStr: "phone:" + phone,
        value: {
          name: String(u.username || ud.name || ""),
          email: String(u.email || ud.email || ""),
          pwd: String(u.password || ud.pwd || ""),
          avatar_url: String(ud.avatar_url || u.avatar_url || ""),
          avatar_data_url: String(ud.avatar_data_url || u.avatar_data_url || ""),
          avatar_r2_key: String(ud.avatar_r2_key || ""),
          other_data: String(ud.other_data || u.uuid || ""),
        },
        metadata: {
          type: ud.type,
          group: ud.group,
          g_role: ud.g_role,
          status: ud.status,
        },
        pendingKvSave: false,
        kvSaveOk: true,
        updatedAt: Date.now(),
      };
    } catch (e) {
      return null;
    }
  };

  window.isRegistrationReceiptActive = function (rec) {
    try {
      if (localStorage.getItem("leng_logged_in") !== "1") return false;
    } catch (e) {
      return false;
    }
    return !!(rec && rec.keyStr && rec.value && rec.kvSaveOk !== false);
  };

  window.writeRegistrationReceipt = function (rec) {
    if (!rec || !rec.keyStr || !rec.value) return;
    var phone =
      rec.keyStr.indexOf("phone:") === 0 ? rec.keyStr.slice(6) : String(rec.keyStr);
    var v = rec.value || {};
    var prev = {};
    try {
      prev = JSON.parse(localStorage.getItem("leng_user") || "{}") || {};
    } catch (e) {
      prev = {};
    }
    var prevUd =
      prev.user_data && typeof prev.user_data === "object" ? prev.user_data : {};
    var meta = rec.metadata && typeof rec.metadata === "object" ? rec.metadata : {};
    var user = {
      user_id: phone,
      phone: phone,
      username: String(v.name || ""),
      email: String(v.email || ""),
      password: String(
        v.pwd != null && String(v.pwd) !== ""
          ? v.pwd
          : prev.password || (prevUd && prevUd.pwd) || ""
      ),
      uuid: String(v.other_data || prev.uuid || ""),
      user_data: Object.assign({}, prevUd, {
        name: v.name,
        email: v.email,
        avatar_url: v.avatar_url,
        avatar_data_url: v.avatar_data_url,
        avatar_r2_key: v.avatar_r2_key,
        other_data: v.other_data || prevUd.other_data || prev.uuid || "",
        type: meta.type != null ? meta.type : prevUd.type,
        group: meta.group != null ? meta.group : prevUd.group,
        g_role: meta.g_role != null ? meta.g_role : prevUd.g_role,
        status: meta.status != null ? meta.status : prevUd.status,
      }),
    };
    try {
      localStorage.setItem("leng_user", JSON.stringify(user));
      localStorage.setItem("leng_logged_in", "1");
    } catch (e2) {}
    window.__LENG_USER = user;
    window.setCurrentUserPhone(phone);
    window.applyCurrentUserGlobals(user.user_data);
    window.refreshTopAuthChrome();
  };

  window.persistRegistrationReceiptSuccess = function (keyStr, value, metadata) {
    window.writeRegistrationReceipt({
      version: 1,
      keyStr: keyStr,
      value: value || {},
      metadata: metadata || {},
      pendingKvSave: false,
      kvSaveOk: true,
      updatedAt: Date.now(),
    });
  };

  try {
    var raw = localStorage.getItem("leng_user");
    if (raw) {
      var parsed = JSON.parse(raw);
      if (parsed && parsed.phone) {
        window.__LENG_USER = parsed;
        window.setCurrentUserPhone(parsed.phone);
        window.applyCurrentUserGlobals(parsed.user_data || {});
        var link = document.getElementById("topNavUserLogin");
        if (link && localStorage.getItem("leng_logged_in") === "1") {
          link.textContent = parsed.username || parsed.phone || "已登录";
        }
        var unlocked =
          sessionStorage.getItem("L_ENG_admin_menu_unlocked_v1") === "1";
        var typeMask = Number(window.__currentUserTypeMask) || 0;
        var isSuper = (typeMask & window.MASK_SUPERUSER) !== 0;
        window.setAdminMenusVisible(unlocked && isSuper);
      }
    }
  } catch (e) {}

  if (typeof window.syncAuthMenuMode === "function") {
    window.syncAuthMenuMode();
  }
  if (typeof window.syncOpsMenuVisibility === "function") {
    window.syncOpsMenuVisibility();
  }
  if (typeof window.syncTranslatorNavVisibility === "function") {
    window.syncTranslatorNavVisibility();
  }
  if (typeof window.syncOpsMenuVisibility !== "function") {
    document.addEventListener("DOMContentLoaded", function () {
      if (typeof window.syncAuthMenuMode === "function") {
        window.syncAuthMenuMode();
      }
      if (typeof window.syncOpsMenuVisibility === "function") {
        window.syncOpsMenuVisibility();
      }
      if (typeof window.syncTranslatorNavVisibility === "function") {
        window.syncTranslatorNavVisibility();
      }
    });
  }
})();
