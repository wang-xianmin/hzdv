/**
 * 聊天记录运维：浏览 / 软删 / 硬删
 * 入口：系统运维 → 聊天记录（仅超管 | 技术调试员）
 */
(function () {
  "use strict";

  var overlay = null;
  var statusEl = null;
  var listEl = null;
  var detailEl = null;
  var offset = 0;
  var pageLimit = 20;
  var selectedId = "";

  var TRASH_ICON_SVG =
    '<svg class="catalog-admin-trash-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M8 4h8"/><path d="M10 4V3h4v1"/><path d="M5 7h14"/><path d="M7 7v13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V7"/><path d="M10 11v6"/><path d="M14 11v6"/>' +
    "</svg>";

  function t(zh, en) {
    if (window.currentLang === "en") return en;
    var htmlLang = String(document.documentElement.lang || "").toLowerCase();
    return htmlLang.indexOf("en") === 0 ? en : zh;
  }

  function canAccess() {
    return (
      typeof window.userCanSeeOpsAgentConversations === "function" &&
      window.userCanSeeOpsAgentConversations()
    );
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

  function fmtTime(ms) {
    var n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return "—";
    try {
      return new Date(n).toLocaleString();
    } catch (e) {
      return String(n);
    }
  }

  function attachmentUrl(key, conversationId) {
    return (
      "/api/agent-attachment?key=" +
      encodeURIComponent(String(key || "")) +
      "&scope=chat&conversation_id=" +
      encodeURIComponent(String(conversationId || ""))
    );
  }

  function renderAttachmentList(list, conversationId) {
    var atts = Array.isArray(list) ? list : [];
    if (!atts.length) return "";
    var parts = [];
    atts.forEach(function (a) {
      if (!a) return;
      var key = String(a.r2_key || "");
      if (!key) return;
      var url = attachmentUrl(key, conversationId);
      var mime = String(a.mime || "");
      var cap = String(a.caption || "");
      var label =
        cap ||
        (mime.indexOf("image/") === 0 ? t("图片", "Image") : t("附件", "Attachment"));
      if (mime.indexOf("image/") === 0) {
        parts.push(
          '<a class="agent-qa-attach-thumb" href="' +
            escHtml(url) +
            '" target="_blank" rel="noopener"><img src="' +
            escHtml(url) +
            '" alt="' +
            escHtml(label) +
            '" style="max-width:72px;max-height:72px;border-radius:6px;border:1px solid rgba(0,0,0,.12)" /></a>'
        );
      } else {
        parts.push(
          '<a href="' + escHtml(url) + '" target="_blank" rel="noopener">' +
            escHtml(label) +
            "</a>"
        );
      }
    });
    if (!parts.length) return "";
    return (
      '<div class="agent-qa-attach-row">' + parts.join(" ") + "</div>"
    );
  }

  function convApiUrl(extra) {
    return "/api/agent-conversations" + (extra || "");
  }

  function softDeleteConfirmText() {
    return t(
      "软删本会话？消息标记删除，R2 附件保留。企业问答记录不受影响。",
      "Soft-delete this chat? Messages hidden; R2 kept. Enterprise Q&A unchanged."
    );
  }

  function hardDeleteConfirmText() {
    return t(
      "彻底删除不可恢复：D1 行与 agent/chat 下该会话 R2 附件将清空。企业问答记录仍在，请到企业问答清理。",
      "Permanent delete: D1 rows and chat R2 for this conversation removed. Enterprise Q&A records remain."
    );
  }

  function ensureUi() {
    if (overlay) return overlay;
    if (!document.getElementById("agentConvAdminStyles")) {
      var st = document.createElement("style");
      st.id = "agentConvAdminStyles";
      st.textContent =
        ".agent-conv-admin-split{display:grid;grid-template-columns:minmax(200px,1fr) minmax(240px,1.3fr);gap:12px;max-height:62vh;overflow:auto}" +
        ".agent-conv-row{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;width:100%;text-align:left;border:1px solid rgba(0,0,0,.08);box-sizing:border-box}" +
        ".agent-conv-row-main{flex:1;min-width:0;cursor:pointer}" +
        ".agent-conv-row.is-selected{outline:2px solid rgba(0,120,200,.45)}" +
        ".agent-conv-msg{border-top:1px dashed rgba(0,0,0,.1);padding:6px 0;margin-top:6px}";
      document.head.appendChild(st);
    }
    overlay = document.createElement("div");
    overlay.className = "catalog-admin-overlay";
    overlay.id = "agentConvAdminOverlay";
    overlay.hidden = true;
    overlay.innerHTML =
      '<div class="catalog-admin-dialog agent-qa-admin-dialog" role="dialog" aria-modal="true" aria-labelledby="agentConvAdminTitle">' +
      '<div class="catalog-admin-head">' +
      '<h2 id="agentConvAdminTitle">' +
      t("聊天记录", "Chat Records") +
      "</h2>" +
      '<button type="button" class="catalog-admin-close" id="agentConvAdminClose" aria-label="关闭">&times;</button>' +
      "</div>" +
      '<p class="catalog-admin-hint" id="agentConvAdminHint"></p>' +
      '<div class="catalog-admin-actions">' +
      '<button type="button" class="catalog-admin-btn catalog-admin-btn--ghost" id="agentConvAdminReload">' +
      t("刷新", "Reload") +
      "</button>" +
      '<button type="button" class="catalog-admin-btn catalog-admin-btn--ghost" id="agentConvAdminMore">' +
      t("加载更多", "Load more") +
      "</button>" +
      '<label class="agent-qa-filter">' +
      t("用户手机", "User phone") +
      ' <input type="text" id="agentConvPhoneFilter" placeholder="' +
      t("可选筛选", "Optional") +
      '" size="14" /></label>' +
      "</div>" +
      '<div class="agent-conv-admin-split">' +
      '<div id="agentConvAdminList" class="catalog-admin-qa-list agent-qa-admin-list"></div>' +
      '<div id="agentConvAdminDetail" class="agent-conv-admin-detail"></div>' +
      "</div>" +
      '<p class="catalog-admin-status" id="agentConvAdminStatus" aria-live="polite"></p>' +
      "</div>";
    document.body.appendChild(overlay);

    statusEl = overlay.querySelector("#agentConvAdminStatus");
    listEl = overlay.querySelector("#agentConvAdminList");
    detailEl = overlay.querySelector("#agentConvAdminDetail");
    overlay.querySelector("#agentConvAdminHint").textContent = t(
      "临时会话清理。删除聊天不会自动删除「企业问答」里已转存的记录，请到企业问答单独处理。手机号列表已脱敏；点开会话可查看全号（审计留痕）。无批量删除。",
      "Cleanup temporary chats. Deleting here does NOT remove Enterprise Q&A records already transferred. Phone numbers are masked in the list; open a row for full number (audited). No bulk delete."
    );
    overlay.querySelector("#agentConvAdminClose").addEventListener("click", close);
    overlay.querySelector("#agentConvAdminReload").addEventListener("click", function () {
      offset = 0;
      loadList(true);
    });
    overlay.querySelector("#agentConvAdminMore").addEventListener("click", function () {
      offset += pageLimit;
      loadList(false);
    });
    overlay.addEventListener("click", function (e) {
      if (e.target === overlay) close();
    });
    return overlay;
  }

  function loadList(replace) {
    ensureUi();
    setStatus(t("加载中…", "Loading…"));
    var phoneFilter = "";
    var inp = overlay.querySelector("#agentConvPhoneFilter");
    if (inp) phoneFilter = String(inp.value || "").replace(/\D/g, "");
    var url =
      convApiUrl("?all=1&include_deleted=1&limit=" + pageLimit + "&offset=" + offset);
    if (phoneFilter) url += "&user_phone=" + encodeURIComponent(phoneFilter);
    fetch(url, { cache: "no-store" })
      .then(function (r) {
        return r.json().then(function (j) {
          return { ok: r.ok, j: j || {} };
        });
      })
      .then(function (pack) {
        if (!pack.ok || !pack.j.success) {
          setStatus((pack.j && pack.j.error) || t("加载失败", "Load failed"), "error");
          return;
        }
        renderList(pack.j.conversations || [], replace);
        setStatus(
          t("已加载 ", "Loaded ") +
            (pack.j.conversations || []).length +
            t(" 条（offset=", " (offset=") +
            offset +
            ")",
          "ok"
        );
      })
      .catch(function (e) {
        setStatus(String((e && e.message) || e), "error");
      });
  }

  function renderList(rows, replace) {
    if (!listEl) return;
    if (replace) listEl.innerHTML = "";
    (rows || []).forEach(function (c) {
      if (!c || !c.id) return;
      var row = document.createElement("div");
      row.className = "catalog-admin-qa-card agent-conv-row";
      row.dataset.id = c.id;
      if (c.id === selectedId) row.classList.add("is-selected");
      var title = c.title || c.id.slice(0, 8);
      row.innerHTML =
        '<div class="agent-conv-row-main" role="button" tabindex="0">' +
        '<div class="catalog-admin-qa-meta">' +
        escHtml(c.masked_phone || "—") +
        " · " +
        escHtml(c.status || "") +
        " · " +
        escHtml(fmtTime(c.updated_at)) +
        "</div>" +
        '<div class="catalog-admin-qa-q">' +
        escHtml(title) +
        " (" +
        escHtml(String(c.message_count || 0)) +
        ")</div></div>" +
        '<button type="button" class="catalog-admin-del" data-act="list-hard-delete" title="' +
        t("删除", "Delete") +
        '" aria-label="' +
        t("删除", "Delete") +
        '">' +
        TRASH_ICON_SVG +
        "</button>";
      var main = row.querySelector(".agent-conv-row-main");
      function selectRow() {
        selectedId = c.id;
        listEl.querySelectorAll(".agent-conv-row").forEach(function (el) {
          el.classList.toggle("is-selected", el.dataset.id === selectedId);
        });
        loadDetail(c.id);
      }
      if (main) {
        main.addEventListener("click", selectRow);
        main.addEventListener("keydown", function (ev) {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            selectRow();
          }
        });
      }
      var delBtn = row.querySelector('[data-act="list-hard-delete"]');
      if (delBtn) {
        delBtn.addEventListener("click", function (ev) {
          ev.stopPropagation();
          ev.preventDefault();
          if (!window.confirm(hardDeleteConfirmText())) return;
          doDelete(c.id, true);
        });
      }
      listEl.appendChild(row);
    });
  }

  function loadDetail(convId) {
    if (!detailEl) return;
    detailEl.innerHTML = "<p>" + t("加载消息…", "Loading messages…") + "</p>";
    fetch(convApiUrl("?conversation_id=" + encodeURIComponent(convId)), {
      cache: "no-store",
    })
      .then(function (r) {
        return r.json().then(function (j) {
          return { ok: r.ok, j: j || {} };
        });
      })
      .then(function (pack) {
        if (!pack.ok || !pack.j.success) {
          detailEl.innerHTML =
            '<p class="is-error">' +
            escHtml((pack.j && pack.j.error) || t("失败", "Failed")) +
            "</p>";
          return;
        }
        renderDetail(pack.j.conversation, pack.j.messages || []);
      })
      .catch(function (e) {
        detailEl.innerHTML =
          '<p class="is-error">' + escHtml(String((e && e.message) || e)) + "</p>";
      });
  }

  function renderDetail(conv, messages) {
    if (!detailEl || !conv) return;
    var msgsHtml = (messages || [])
      .map(function (m) {
        return (
          '<div class="agent-conv-msg"><div class="catalog-admin-qa-meta">' +
          escHtml(m.role || "") +
          " · " +
          escHtml(fmtTime(m.created_at)) +
          (m.model_badge ? " · " + escHtml(m.model_badge) : "") +
          "</div><div>" +
          escHtml((m.content_text || "").slice(0, 4000)) +
          "</div>" +
          renderAttachmentList(m.attachments, conv.id) +
          "</div>"
        );
      })
      .join("");
    detailEl.innerHTML =
      '<div class="catalog-admin-qa-meta">' +
      t("用户", "User") +
      ": " +
      escHtml(conv.user_phone || "") +
      " · ID: " +
      escHtml(conv.id) +
      " · " +
      escHtml(conv.status || "") +
      "</div>" +
      '<div class="catalog-admin-actions" style="padding:8px 0">' +
      '<button type="button" class="catalog-admin-btn catalog-admin-btn--ghost" data-act="soft">' +
      t("软删", "Soft delete") +
      "</button>" +
      '<button type="button" class="catalog-admin-btn" data-act="hard">' +
      t("彻底删除", "Hard delete") +
      "</button>" +
      "</div>" +
      '<div class="agent-conv-msgs">' +
      msgsHtml +
      "</div>";

    detailEl.querySelector('[data-act="soft"]').onclick = function () {
      if (!window.confirm(softDeleteConfirmText())) return;
      doDelete(conv.id, false);
    };
    detailEl.querySelector('[data-act="hard"]').onclick = function () {
      if (!window.confirm(hardDeleteConfirmText())) return;
      doDelete(conv.id, true);
    };
  }

  function doDelete(convId, hard) {
    var url = convApiUrl("?conversation_id=" + encodeURIComponent(convId));
    if (hard) url += "&hard=1";
    setStatus(hard ? t("硬删中…", "Hard deleting…") : t("软删中…", "Soft deleting…"));
    fetch(url, { method: "DELETE", cache: "no-store" })
      .then(function (r) {
        return r.json().then(function (j) {
          return { ok: r.ok, j: j || {} };
        });
      })
      .then(function (pack) {
        if (!pack.ok || !pack.j.success) {
          setStatus((pack.j && pack.j.error) || t("删除失败", "Delete failed"), "error");
          return;
        }
        setStatus(t("已删除", "Deleted"), "ok");
        if (selectedId === convId) {
          selectedId = "";
          if (detailEl) detailEl.innerHTML = "";
        }
        offset = 0;
        loadList(true);
      })
      .catch(function (e) {
        setStatus(String((e && e.message) || e), "error");
      });
  }

  function open() {
    if (!canAccess()) {
      alert(t("无权限", "Forbidden"));
      return;
    }
    ensureUi();
    overlay.hidden = false;
    offset = 0;
    selectedId = "";
    if (detailEl) detailEl.innerHTML = "";
    loadList(true);
  }

  function close() {
    if (overlay) overlay.hidden = true;
  }

  document.addEventListener("DOMContentLoaded", function () {
    var menuBtn = document.getElementById("topNavAgentConversations");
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

  window.openAgentConversationsAdmin = open;
  window.closeAgentConversationsAdmin = close;
})();