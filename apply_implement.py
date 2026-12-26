#!/usr/bin/env python3
"""Apply webintel material rev2 on VPS worktree."""
from pathlib import Path

ROOT = Path("/root/hzdv-webintel-material")
LIB = ROOT / "agent/functions/lib"
API = ROOT / "agent/functions/api"


def write_new_modules():
    src_hints = Path("/tmp/web-intel-material-hints.js")
    src_prefix = Path("/tmp/intel-webctx-prefix.js")
    if not src_hints.exists():
        raise SystemExit("missing /tmp/web-intel-material-hints.js")
    (LIB / "web-intel-material-hints.js").write_text(src_hints.read_text())
    (LIB / "intel-webctx-prefix.js").write_text(src_prefix.read_text())
    print("wrote material-hints + intel-webctx-prefix")


def patch_official_run():
    p = LIB / "official-web-run.js"
    src = p.read_text()
    if "OFFICIAL_MAX_DIRECT_ATTEMPTS" in src:
        print("official-web-run already patched")
        return
    src = src.replace(
        "export const OFFICIAL_FETCH_MAX_MS = 7000;",
        "export const OFFICIAL_FETCH_MAX_MS = 7000;\nexport const OFFICIAL_MAX_DIRECT_ATTEMPTS = 4;",
        1,
    )
    src = src.replace(
        "    domain,\n    2\n  );",
        "    domain,\n    OFFICIAL_MAX_DIRECT_ATTEMPTS\n  );",
        1,
    )
    old = """      const disclaimer = formatOfficialNoDirectDisclaimer(uiLang);
      searchSection = disclaimer + "\\n\\n" + domainLine + "\\n\\n" + searchSection;"""
    new = """      let disclaimer = formatOfficialNoDirectDisclaimer(uiLang);
      if (!direct && candidates.length) {
        disclaimer +=
          uiLang === "en"
            ? " All direct-read candidates failed (empty/JS-only pages)."
            : " 直读候选均未读到正文。";
      }
      searchSection = disclaimer + "\\n\\n" + domainLine + "\\n\\n" + searchSection;"""
    assert old in src, "disclaimer block missing"
    src = src.replace(old, new, 1)
    p.write_text(src)
    print("official-web-run patched")


def patch_tavily():
    p = LIB / "tavily.js"
    src = p.read_text()
    if "intel_step" in src:
        print("tavily already patched")
        return
    old = """export function formatWebContext(pack, replyLang) {
  if (!pack || !pack.results || !pack.results.length) return "";
  const lines = [];
  const en = replyLang === "en";
  const via =
    pack.source === "hn"
      ? "Hacker News API"
      : pack.source === "economist"
        ? "The Economist RSS"
        : pack.source === "bloomberg"
          ? "Bloomberg RSS"
          : "Tavily";
  lines.push(
    en
      ? "CURRENT materials (via " +
        via +
        "). These ARE the latest/front-page items to report. Copy each title and URL verbatim. Do not say materials are empty."
      : "【当前联网材料·来源：" +
        via +
        "】下列即为最新/首页热门。请用中文汇报：中文译名 + 原文标题 + 原样 URL。" +
        "URL 必须逐字符复制。禁止说材料为空或没有今天的新闻。"
  );"""
    new = """export function formatWebContext(pack, replyLang, opts) {
  if (!pack || !pack.results || !pack.results.length) return "";
  const lines = [];
  const en = replyLang === "en";
  const intel = opts && opts.context === "intel_step";
  const via =
    pack.source === "hn"
      ? "Hacker News API"
      : pack.source === "economist"
        ? "The Economist RSS"
        : pack.source === "bloomberg"
          ? "Bloomberg RSS"
          : "Tavily";
  if (intel) {
    lines.push(
      en
        ? "Step research materials (via " +
          via +
          "). Copy titles/URLs verbatim. Say if materials cannot answer the question."
        : "【分步调研材料·来源：" +
          via +
          "】摘录标题与 URL；若不足以回答问题可说明材料不足。"
    );
  } else {
    lines.push(
      en
        ? "CURRENT materials (via " +
          via +
          "). These ARE the latest/front-page items to report. Copy each title and URL verbatim. Do not say materials are empty."
        : "【当前联网材料·来源：" +
          via +
          "】下列即为最新/首页热门。请用中文汇报：中文译名 + 原文标题 + 原样 URL。" +
          "URL 必须逐字符复制。禁止说材料为空或没有今天的新闻。"
    );
  }"""
    assert old in src
    src = src.replace(old, new, 1)
    p.write_text(src)
    print("tavily patched")


def patch_decide():
    p = LIB / "web-intel-level-decide.js"
    src = p.read_text()
    if "enforceIntelDecisionGuard" in src:
        print("decide already patched")
        return
    imp = 'import { normalizePendingQuery, normalizePendingUrl } from "./web-intel-loop-store.js";\n'
    imp2 = """import { normalizePendingQuery, normalizePendingUrl } from "./web-intel-loop-store.js";
import {
  enforceIntelDecisionGuard,
  parseWebCtxMaterialFlags,
  parseOpenFailedUrls,
} from "./web-intel-material-hints.js";
"""
    src = src.replace(imp, imp2, 1)

    src = src.replace(
        '"Use stop when context is enough. search needs a short query (1-200 chars). " +',
        '"Use stop only when materials answer the user question. Without [Official direct read], do not stop just because snippets mention old names. " '
        '"If body not read or snippets conflict, prefer search or open. Never open URLs listed under Open failed URLs. " +'
        '"Use stop when context is enough. search needs a short query (1-200 chars). " +',
        1,
    )
    src = src.replace(
        '"材料足够则 stop。search 时 query 为短检索词（1-200 字）。" +',
        '"仅当材料能回答问题才可 stop；无【官网直查】时不要因摘要出现旧称呼就 stop；正文未读到或材料冲突时应 search/open；勿打开【调研·打开失败】中列出的 URL。" +'
        '"材料足够则 stop。search 时 query 为短检索词（1-200 字）。" +',
        1,
    )

    guard_fn = """

function applyDecisionGuard(validated, ctx) {
  const message = String((ctx && ctx.message) || "");
  const webCtx = String((ctx && ctx.webCtx) || "");
  const stepCount = Number(ctx && ctx.stepCount) || 0;
  const maxSteps = Number(ctx && ctx.maxSteps) || 4;
  const guarded = enforceIntelDecisionGuard({
    decision: validated,
    message,
    webCtx,
    stepCount,
    maxSteps,
  });
  if (guarded.action === "search") {
    const query = normalizePendingQuery(guarded.query);
    if (!query) return { ok: false, error: "guard_missing_query" };
    return {
      ok: true,
      action: "search",
      query,
      reason: guarded.reason || "",
      guarded: !!guarded.guarded,
    };
  }
  if (guarded.action === "open") {
    const url = normalizePendingUrl(guarded.url);
    const parsed = parseHttpUrl(url, "");
    if (!parsed) return { ok: false, error: "guard_bad_url" };
    return {
      ok: true,
      action: "open",
      url: parsed.url,
      reason: guarded.reason || "",
      guarded: !!guarded.guarded,
    };
  }
  return {
    ok: true,
    action: "stop",
    reason: guarded.reason || validated.reason || "",
    guarded: !!guarded.guarded,
  };
}

"""
    src = src.replace("function validateDecisionObject(obj) {", guard_fn + "function validateDecisionObject(obj) {", 1)

    old_hook = """    const validated = validateDecisionObject(out || { action: "stop" });
    if (!validated.ok) {
      return { ok: false, error: validated.error || "hook_invalid" };
    }
    return Object.assign({ ok: true }, validated);"""
    new_hook = """    const validated = validateDecisionObject(out || { action: "stop" });
    if (!validated.ok) {
      return { ok: false, error: validated.error || "hook_invalid" };
    }
    const afterGuard = applyDecisionGuard(validated, ctx);
    if (!afterGuard.ok) return afterGuard;
    return afterGuard;"""
    src = src.replace(old_hook, new_hook, 1)

    old_ret = """    if (!validated.ok) return { ok: false, error: validated.error || "parse" };
    if (ctx && Array.isArray(ctx.notes) && validated.reason) {
      ctx.notes.push(
        uiLang === "en"
          ? "② Web-intel decide: " + validated.reason
          : "② 调研决策：" + validated.reason
      );
    }
    return Object.assign({ ok: true }, validated);"""
    new_ret = """    if (!validated.ok) return { ok: false, error: validated.error || "parse" };
    const afterGuard = applyDecisionGuard(validated, ctx);
    if (!afterGuard.ok) return afterGuard;
    if (ctx && Array.isArray(ctx.notes) && afterGuard.reason) {
      ctx.notes.push(
        uiLang === "en"
          ? "② Web-intel decide: " + afterGuard.reason
          : "② 调研决策：" + afterGuard.reason
      );
    }
    return afterGuard;"""
    src = src.replace(old_ret, new_ret, 1)

    # flags in user prompt
    src = src.replace(
        '(webCtx || "(empty)");',
        '(webCtx || "(empty)") +\n    "\\n\\n" +\n    (uiLang === "en" ? "Material flags: " : "材料标记：") +\n    JSON.stringify(parseWebCtxMaterialFlags(webCtx)) +\n    "\\n" +\n    (uiLang === "en" ? "Open failed count: " : "打开失败数：") +\n    String(parseOpenFailedUrls(webCtx).length);',
        1,
    )
    p.write_text(src)
    print("decide patched")


def patch_webintel_step():
    p = API / "llm-webintel-step.js"
    src = p.read_text()
    if "appendOpenFailedUrlBlock" in src:
        print("llm-webintel-step already patched")
        return

    imp = """} from "../lib/official-web-ctx.js";
import { clientCountryFromRequest } from "../lib/route-mode.js";"""
    imp2 = """} from "../lib/official-web-ctx.js";
import {
  appendOpenFailedUrlBlock,
  applyInsufficientPrefixIfNeeded,
  assembleIntelWebCtx,
  stripWebIntelInsufficientMark,
} from "../lib/intel-webctx-prefix.js";
import { enforceIntelDecisionGuard } from "../lib/web-intel-material-hints.js";
import { clientCountryFromRequest } from "../lib/route-mode.js";"""
    if imp not in src:
        raise SystemExit("import anchor missing in step")
    src = src.replace(imp, imp2, 1)

    old_decide_fail = """    if (!decided.ok) {
      return jsonResponse(
        stepPayload(loop, {
          continueLoop: false,
          lastPhase: "decide",
          decision: { action: "stop" },
          error: "decision_failed",
          notes,
        })
      );
    }"""
    new_decide_fail = """    if (!decided.ok) {
      loop.stepCount = (Number(loop.stepCount) || 0) + 1;
      const atLimit =
        loop.stepCount >= MAX_EXTRA_STEPS || isLoopExpired(loop);
      if (atLimit) {
        loop.webCtx = applyInsufficientPrefixIfNeeded(
          loop.webCtx,
          uiLang,
          loop.message,
          true
        );
        await deleteWebIntelLoop(kv, loopId);
        return jsonResponse(
          stepPayload(loop, {
            continueLoop: false,
            lastPhase: "decide",
            decision: { action: "stop", reason: "decision_failed" },
            error: "decision_failed",
            notes,
          })
        );
      }
      const fallback = enforceIntelDecisionGuard({
        decision: { action: "stop", reason: "decision_failed" },
        message: loop.message,
        webCtx: loop.webCtx,
        stepCount: loop.stepCount,
        maxSteps: MAX_EXTRA_STEPS,
      });
      if (fallback.action === "search" || fallback.action === "open") {
        loop.pendingDecision = {
          action: fallback.action,
          query: fallback.query || "",
          url: fallback.url || "",
        };
        await putWebIntelLoop(kv, loop);
        return jsonResponse(
          stepPayload(loop, {
            continueLoop: true,
            lastPhase: "decide",
            decision: {
              action: fallback.action,
              query: fallback.query || "",
              url: fallback.url || "",
              reason: fallback.reason || "",
            },
            notes,
          })
        );
      }
      await putWebIntelLoop(kv, loop);
      return jsonResponse(
        stepPayload(loop, {
          continueLoop: false,
          lastPhase: "decide",
          decision: { action: "stop" },
          error: "decision_failed",
          notes,
        })
      );
    }"""

    assert old_decide_fail in src
    src = src.replace(old_decide_fail, new_decide_fail, 1)

    src = src.replace(
        "const decided = await decideWebIntelNextStep(env, {\n      message: loop.message,\n      webCtx: loop.webCtx,\n      notes,\n      uiLang,\n      systemSettings: ss,\n      country,\n    });",
        "const decided = await decideWebIntelNextStep(env, {\n      message: loop.message,\n      webCtx: loop.webCtx,\n      notes,\n      uiLang,\n      systemSettings: ss,\n      country,\n      stepCount: Number(loop.stepCount) || 0,\n      maxSteps: MAX_EXTRA_STEPS,\n    });",
        1,
    )

    old_stop = """    if (decided.action === "stop") {
      loop.pendingDecision = null;
      await deleteWebIntelLoop(kv, loopId);
      return jsonResponse(
        stepPayload(loop, {
          continueLoop: false,
          lastPhase: "decide",
          decision: {
            action: "stop",
            reason: decided.reason || "",
          },
          notes,
        })
      );
    }"""
    new_stop = """    if (decided.action === "stop") {
      loop.pendingDecision = null;
      loop.webCtx = applyInsufficientPrefixIfNeeded(
        loop.webCtx,
        uiLang,
        loop.message,
        true
      );
      await deleteWebIntelLoop(kv, loopId);
      return jsonResponse(
        stepPayload(loop, {
          continueLoop: false,
          lastPhase: "decide",
          decision: {
            action: "stop",
            reason: decided.reason || "",
          },
          notes,
        })
      );
    }"""
    src = src.replace(old_stop, new_stop, 1)

    old_search_fmt = "const section = formatWebContext(pack, uiLang === \"en\" ? \"en\" : \"zh\");"
    new_search_fmt = "const section = formatWebContext(pack, uiLang === \"en\" ? \"en\" : \"zh\", {\n      context: \"intel_step\",\n    });"
    src = src.replace(old_search_fmt, new_search_fmt, 1)

    old_open_fail = """    if (!opened.ok || (opened.text && isJsShellText(opened.text))) {
      loop.pendingDecision = null;
      await putWebIntelLoop(kv, loop);
      notes.push(
        uiLang === "en" ? "② Step open failed" : "② 分步打开失败"
      );
      return jsonResponse(
        stepPayload(loop, {
          continueLoop: false,
          lastPhase: "open",
          error: opened.error || "open_failed",
          notes,
        })
      );
    }"""
    new_open_fail = """    if (!opened.ok || (opened.text && isJsShellText(opened.text))) {
      loop.webCtx = appendOpenFailedUrlBlock(loop.webCtx, gotU, uiLang);
      loop.webCtx = stripWebIntelInsufficientMark(loop.webCtx);
      loop.pendingDecision = null;
      loop.stepCount = (Number(loop.stepCount) || 0) + 1;
      const atLimitOpen =
        loop.stepCount >= MAX_EXTRA_STEPS || isLoopExpired(loop);
      notes.push(
        uiLang === "en" ? "② Step open failed" : "② 分步打开失败"
      );
      if (atLimitOpen) {
        loop.webCtx = applyInsufficientPrefixIfNeeded(
          loop.webCtx,
          uiLang,
          loop.message,
          true
        );
        await deleteWebIntelLoop(kv, loopId);
        return jsonResponse(
          stepPayload(loop, {
            continueLoop: false,
            lastPhase: "open",
            decision: { action: "stop", reason: "open_failed" },
            error: opened.error || "open_failed",
            notes,
          })
        );
      }
      await putWebIntelLoop(kv, loop);
      return jsonResponse(
        stepPayload(loop, {
          continueLoop: true,
          lastPhase: "open",
          error: opened.error || "open_failed",
          notes,
        })
      );
    }"""

    assert old_open_fail in src
    src = src.replace(old_open_fail, new_open_fail, 1)

    old_open_ok = """    const merged = assembleWebCtxHardCap(
      [String(loop.webCtx || ""), directSection].filter(Boolean),
      WEB_CTX_HARD_CAP
    );
    loop.webCtx = merged;"""
    new_open_ok = """    const merged = assembleIntelWebCtx(
      [directSection, stripWebIntelInsufficientMark(String(loop.webCtx || ""))].filter(
        Boolean
      ),
      WEB_CTX_HARD_CAP
    );
    loop.webCtx = merged;"""
    src = src.replace(old_open_ok, new_open_ok, 1)

    p.write_text(src)
    print("llm-webintel-step patched")


def patch_llm_chat():
    p = API / "llm-chat.js"
    src = p.read_text()
    if "webMaterialRule7d" in src:
        print("llm-chat already patched")
        return

    imp = 'import { detectTextLang, normalizeUiLang } from "../lib/tier1.js";\n'
    imp2 = """import { detectTextLang, normalizeUiLang } from "../lib/tier1.js";
import {
  isQuestionNeedsAuthoritativeAnswer,
  parseWebCtxMaterialFlags,
} from "../lib/web-intel-material-hints.js";
"""
    if imp not in src:
        raise SystemExit("tier1 import missing")
    src = src.replace(imp, imp2, 1)

    rule_fn = """

function webMaterialRule7d(replyLang, webCtx, message) {
  const flags = parseWebCtxMaterialFlags(String(webCtx || ""));
  const need = isQuestionNeedsAuthoritativeAnswer(String(message || ""));
  if (
    flags.hasInsufficientMark ||
    (need && flags.hasDisclaimer && !flags.hasOfficialDirectSection)
  ) {
    if (replyLang === "en") {
      return (
        "7d) If materials show insufficient or only [Official site search] without [Official direct read], " +
        "state you cannot confirm from official body text; do not name a definitive current/latest SKU from snippets alone. " +
        "7e) When 7d applies, rule 8 means state material limits first, not a definitive product answer. " +
        "7f) When 7d applies, you may say materials are insufficient for an authoritative answer (news/list requests excepted). "
      );
    }
    return (
      "7d）若材料含【联网材料不足】，或属权威类问句且仅有【材料说明】/【官网搜索】而无【官网直查】，" +
      "须说明未能从官网正文确认，不得将摘要中的单一称呼写成确定的当前/最新/旗舰答案；" +
      "7e）7d 场景下规则 8 指先说明材料边界，而非先给确定产品结论；" +
      "7f）7d 场景下可说现有材料不足以权威作答（用户明确要新闻/列表时除外）。"
    );
  }
  return "";
}

"""
    src = src.replace("function systemPrompt(replyLang, ocr, hasWeb, hasCatalog) {", rule_fn + "function systemPrompt(replyLang, ocr, hasWeb, hasCatalog, webRuleCtx) {", 1)

    src = src.replace(
        "禁止把摘要型号写成确定旗舰或最新官方命名；\" +",
        "禁止把摘要型号写成确定旗舰或最新官方命名；\" +\n        webMaterialRule7d(\"zh\", webRuleCtx && webRuleCtx.webCtx, webRuleCtx && webRuleCtx.message) +",
        1,
    )
    src = src.replace(
        "definitive flagship or latest official model name from snippets alone. " + '"',
        'definitive flagship or latest official model name from snippets alone. " + webMaterialRule7d("en", webRuleCtx && webRuleCtx.webCtx, webRuleCtx && webRuleCtx.message) + "',
        1,
    )

    src = src.replace(
        "systemPrompt(replyLang, ocr, hasWeb, hasCatalog),",
        "systemPrompt(replyLang, ocr, hasWeb, hasCatalog, { webCtx: effectiveWeb, message }),",
        2,
    )
    p.write_text(src)
    print("llm-chat patched")


def main():
    write_new_modules()
    patch_official_run()
    patch_tavily()
    patch_decide()
    patch_webintel_step()
    patch_llm_chat()


if __name__ == "__main__":
    main()