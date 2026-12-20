/**
 * 聊天范围话题（运维，仅超级用户）
 * 入口：系统运维 → 聊天范围
 * 勾选启用的话题：命中后非 gate 登录用户的对话可落库并自动转存 QA（测试范围）。
 */
(function () {
  "use strict";

  var overlay = null;
  var statusEl = null;
  var listEl = null;
  var topicInput = null;
  var keywordsInput = null;
  var enabledInput = null;
  var saveBtn = null;
  var cancelBtn = null;
  var editingId = "";

  function t(zh, en) {
    if (window.currentLang === "en") return en;
    var htmlLang = String(document.documentElement.lang || "").toLowerCase();
    return htmlLang.indexOf("en") === 0 ? en : zh;
  }

  function currentPhone() {
    try {
      if (window.__LENG_USER && window.__LENG_USER.phone) {
        return String(window.__LENG_USER.phone);
      }
      if (typeof window.getCurrentUserPhone === "function") {
        var p = window.getCurrentUserPhone();
        if (p) return String(p);
      }
      var raw = localStorage.getItem("leng_user");
      if (!raw) return "";
      var u = JSON.parse(raw);
      return String((u && u.phone) || "");
    } catch (e) {
      return "";
    }
  }

  function canAccess() {
    return typeof window.userCanSeeChatScope === "function"
      ? window.userCanSeeChatScope()
      : false;
  }

  function setStatus(msg, kind) {
    if (!statusEl) return;
    statusEl.textContent = msg || "";
    statusEl.className =
      "catalog-admin-status" +
      (kind === "error" ? " is-error" : kind === "ok" ? " is-ok" : "");
  }

  function escHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function apiCall(method, payload) {
    var phone = currentPhone();
    var url = "/api/chat-scope-topics";
    var init = { method: method, cache: "no-store" };
    if (method === "GET") {
      url += "?phone=" + encodeURIComponent(phone);
    } else {
      init.headers = { "Content-Type": "application/json" };
      init.body = JSON.stringify(Object.assign({ phone: phone }, payload || {}));
    }
    return fetch(url, init)
      .then(function (r) {
        return r
          .json()
          .catch(function () {
            return {};
          })
          .then(function (j) {
            return { ok: r.ok && j && j.success !== false, status: r.status, j: j || {} };
          });
      })
      .catch(function () {
        return { ok: false, status: 0, j: {} };
      });
  }

  function resetForm() {
    editingId = "";
    if (topicInput) topicInput.value = "";
    if (keywordsInput) keywordsInput.value = "";
    if (enabledInput) enabledInput.checked = true;
    if (saveBtn) saveBtn.textContent = t("新增话题", "Add topic");
    if (cancelBtn) cancelBtn.hidden = true;
  }

  function renderTopics(topics) {
    if (!listEl) return;
    var rows = Array.isArray(topics) ? topics : [];
    if (!rows.length) {
      listEl.innerHTML =
        '<div class="catalog-admin-hint">' +
        escHtml(t("暂无聊天范围话题，新增一条试试。", "No chat scope topics yet. Add one to try.")) +
        "</div>";
      return;
    }
    var html = "";
    rows.forEach(function (row) {
      var id = escHtml(row.id || "");
      var checked = row.enabled ? " checked" : "";
      var kws = (row.keywords || []).join("、");
      html +=
        '<div class="chat-scope-row" data-id="' +
        id +
        '" style="display:flex;gap:8px;align-items:center;padding:6px 0;border-bottom:1px solid rgba(128,128,128,.25)">' +
        '<label><input type="checkbox" class="chat-scope-enabled" data-id="' +
        id +
        '"' +
        checked +
        " /> " +
        escHtml(t("启用", "Enabled")) +
        "</label>" +
        '<span style="flex:1;min-width:0">' +
        escHtml(row.topic || "") +
        (kws ? ' <span style="opacity:.65">（' + escHtml(kws) + "）</span>" : "") +
        "</span>" +
        '<button type="button" class="catalog-admin-btn catalog-admin-btn--ghost chat-scope-edit" data-id="' +
        id +
        '">' +
        escHtml(t("编辑", "Edit")) +
        "</button>" +
        '<button type="button" class="catalog-admin-btn catalog-admin-btn--ghost chat-scope-delete" data-id="' +
        id +
        '">' +
        escHtml(t("删除", "Delete")) +
        "</button></div>";
    });
    listEl.innerHTML = html;
    listEl.querySelectorAll(".chat-scope-enabled").forEach(function (cb) {
      cb.addEventListener("change", function () {
        var id = cb.getAttribute("data-id");
        var enabled = cb.checked ? 1 : 0;
        apiCall("POST", { action: "set_enabled", id: id, enabled: enabled }).then(function (pack) {
          if (!pack.ok) {
            cb.checked = !cb.checked;
            setStatus((pack.j && pack.j.error) || t("切换失败", "Failed"), "error");
            return;
          }
          setStatus(t("已保存", "Saved"), "ok");
        });
      });
    });
    listEl.querySelectorAll(".chat-scope-edit").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var id = btn.getAttribute("data-id");
        var row = rows.find(function (r) {
          return String(r.id) === String(id);
        });
        if (!row) return;
        editingId = String(row.id || "");
        if (topicInput) topicInput.value = row.topic || "";
        if (keywordsInput) keywordsInput.value = (row.keywords || []).join("、");
        if (enabledInput) enabledInput.checked = !!row.enabled;
        if (saveBtn) saveBtn.textContent = t("保存修改", "Save changes");
        if (cancelBtn) cancelBtn.hidden = false;
        if (topicInput) topicInput.focus();
      });
    });
    listEl.querySelectorAll(".chat-scope-delete").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var id = btn.getAttribute("data-id");
        if (!window.confirm(t("确定删除该话题？", "Delete this topic?"))) return;
        apiCall("POST", { action: "delete", id: id }).then(function (pack) {
          if (!pack.ok) {
            setStatus((pack.j && pack.j.error) || t("删除失败", "Delete failed"), "error");
            return;
          }
          setStatus(t("已删除", "Deleted"), "ok");
          if (editingId === id) resetForm();
          loadTopics();
        });
      });
    });
  }

  function loadTopics() {
    setStatus(t("加载中…", "Loading…"));
    return apiCall("GET")
      .then(function (pack) {
        if (!pack.ok) {
          setStatus((pack.j && pack.j.error) || t("加载失败", "Load failed"), "error");
          return;
        }
        renderTopics(pack.j.topics || []);
        setStatus("");
      })
      .catch(function (e) {
        setStatus(String((e && e.message) || e), "error");
      });
  }

  function saveTopic() {
    var topic = topicInput ? String(topicInput.value || "").trim() : "";
    var keywords = keywordsInput ? String(keywordsInput.value || "") : "";
    var enabled = enabledInput && enabledInput.checked ? 1 : 0;
    if (!topic) {
      setStatus(t("话题不能为空", "Topic is required"), "error");
      return;
    }
    var payload = editingId
      ? { action: "update", id: editingId, topic: topic, keywords: keywords, enabled: enabled }
      : { action: "add", topic: topic, keywords: keywords, enabled: enabled };
    setStatus(t("保存中…", "Saving…"));
    apiCall("POST", payload).then(function (pack) {
      if (!pack.ok) {
        setStatus((pack.j && pack.j.error) || t("保存失败", "Save failed"), "error");
        return;
      }
      setStatus(t("已保存", "Saved"), "ok");
      resetForm();
      loadTopics();
    });
  }

  function ensureUi() {
    if (overlay) return overlay;
    overlay = document.createElement("div");
    overlay.className = "catalog-admin-overlay";
    overlay.id = "chatScopeAdminOverlay";
    overlay.hidden = true;
    overlay.innerHTML =
      '<div class="catalog-admin-dialog" role="dialog" aria-modal="true" aria-labelledby="chatScopeTitle">' +
      '<div class="catalog-admin-head">' +
      '<h2 id="chatScopeTitle">' +
      t("聊天范围", "Chat Scope") +
      "</h2>" +
      '<button type="button" class="catalog-admin-close" id="chatScopeClose" aria-label="关闭">&times;</button>' +
      "</div>" +
      '<p class="catalog-admin-hint">' +
      escHtml(
        t(
          "勾选启用的话题：命中后已登录用户的对话会落库并自动转存到企业问答候选池（pending），供测试与去重。匹配为字面关键词优先，未命中时按语义相似度匹配，仍无法确定时用聊天模型结合最近对话判别兜底。",
          "Enabled topics: matching logged-in chats are stored and auto-transferred to the Q&A pool (pending) for testing and dedupe. Matching is literal-keyword first, then semantic similarity, then a chat-model judge with recent history."
        )
      ) +
      "</p>" +
      '<div class="catalog-admin-actions" style="flex-wrap:wrap;gap:8px">' +
      '<input id="chatScopeTopicInput" type="text" maxlength="500" style="flex:1;min-width:180px" placeholder="' +
      escHtml(t("话题（如要测试的问法关键词）", "Topic (tested phrasing)")) +
      '" />' +
      '<input id="chatScopeKeywordsInput" type="text" style="flex:1;min-width:160px" placeholder="' +
      escHtml(t("关键词（逗号/顿号分隔，可选）", "Keywords (comma separated, optional)")) +
      '" />' +
      '<label><input id="chatScopeEnabledInput" type="checkbox" checked /> ' +
      escHtml(t("启用", "Enabled")) +
      "</label>" +
      '<button type="button" class="catalog-admin-btn" id="chatScopeSaveBtn">' +
      escHtml(t("新增话题", "Add topic")) +
      "</button>" +
      '<button type="button" class="catalog-admin-btn catalog-admin-btn--ghost" id="chatScopeCancelBtn" hidden>' +
      escHtml(t("取消编辑", "Cancel edit")) +
      "</button>" +
      '<button type="button" class="catalog-admin-btn catalog-admin-btn--ghost" id="chatScopeReloadBtn">' +
      escHtml(t("刷新", "Reload")) +
      "</button></div>" +
      '<div id="chatScopeTopicList"></div>' +
      '<p class="catalog-admin-status" id="chatScopeAdminStatus" aria-live="polite"></p>' +
      "</div>";
    document.body.appendChild(overlay);
    statusEl = overlay.querySelector("#chatScopeAdminStatus");
    listEl = overlay.querySelector("#chatScopeTopicList");
    topicInput = overlay.querySelector("#chatScopeTopicInput");
    keywordsInput = overlay.querySelector("#chatScopeKeywordsInput");
    enabledInput = overlay.querySelector("#chatScopeEnabledInput");
    saveBtn = overlay.querySelector("#chatScopeSaveBtn");
    cancelBtn = overlay.querySelector("#chatScopeCancelBtn");
    overlay.querySelector("#chatScopeClose").addEventListener("click", close);
    saveBtn.addEventListener("click", saveTopic);
    cancelBtn.addEventListener("click", resetForm);
    overlay.querySelector("#chatScopeReloadBtn").addEventListener("click", loadTopics);
    overlay.addEventListener("click", function (e) {
      if (e.target === overlay) close();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && overlay && !overlay.hidden) close();
    });
    return overlay;
  }

  function open() {
    if (!canAccess()) {
      alert(t("无权限：仅超级用户可维护聊天范围。", "No access: superusers only."));
      return;
    }
    if (!currentPhone()) {
      alert(t("请先登录", "Please log in first"));
      return;
    }
    ensureUi();
    overlay.hidden = false;
    loadTopics();
  }

  function close() {
    if (overlay) overlay.hidden = true;
  }

  document.addEventListener("DOMContentLoaded", function () {
    var menuBtn = document.getElementById("topNavChatScope");
    if (menuBtn) {
      menuBtn.addEventListener("click", function () {
        open();
        var opsMenu = document.getElementById("ops-menu");
        if (opsMenu) opsMenu.classList.remove("open");
        var opsToggle = document.getElementById("topNavSystemOps");
        if (opsToggle) opsToggle.setAttribute("aria-expanded", "false");
      });
    }
  });

  window.openChatScopeAdmin = open;
  window.closeChatScopeAdmin = close;
})();
