/**
 * FIX16/FIX17：分阶段联网总结队列（按 routeTier + 双向回落）。
 */

export function queueTargetKey(item) {
  const m = item && item.target;
  return String((m && (m.id || m.modelId)) || "");
}

export function mergeRegistryIntoQueue(queue, candidates, maxAdd) {
  const out = Array.isArray(queue) ? queue.slice() : [];
  const seen = new Set(out.map(queueTargetKey).filter(Boolean));
  let added = 0;
  for (const item of candidates || []) {
    const k = queueTargetKey(item);
    if (k && seen.has(k)) continue;
    out.push(item);
    if (k) seen.add(k);
    added += 1;
    if (maxAdd != null && added >= maxAdd) break;
  }
  return out;
}

function normalizeRouteTier(routeTier) {
  const n = Number(routeTier);
  if (n === 2 || n === 3) return n;
  return 1;
}

/**
 * tier1#2 / tier1#3 槽位（仅 routeTier 默认梯队）。
 */
export function buildTier1WebSummarizeSlots(p) {
  const env = p && p.env;
  const models = (p && p.models) || [];
  const uiLang = (p && p.uiLang) || "zh";
  const resolveApiKey = p && p.resolveApiKey;
  const notes = [];
  const t1Sorted = (models || [])
    .filter((m) => m && m.tier === 1)
    .sort((a, b) => (a.order || 0) - (b.order || 0));
  notes.push(
    uiLang === "en"
      ? "③ Tier1 order: " +
        (t1Sorted.length
          ? t1Sorted
              .map(function (m, i) {
                return (
                  "#" +
                  (i + 1) +
                  "=" +
                  (m.label || m.modelId || "?") +
                  (m.enabled === false ? "(off)" : "")
                );
              })
              .join(", ")
          : "(empty)")
      : "③ 第一梯队顺序：" +
        (t1Sorted.length
          ? t1Sorted
              .map(function (m, i) {
                return (
                  "第" +
                  (i + 1) +
                  "位=" +
                  (m.label || m.modelId || "?") +
                  (m.enabled === false ? "（关）" : "")
                );
              })
              .join("，")
          : "（空）")
  );
  const slotDefs = [
    { n: 2, m: t1Sorted[1] },
    { n: 3, m: t1Sorted[2] },
  ];
  const queue = [];
  const slotNotes = [];
  for (const { n, m } of slotDefs) {
    const tag = "tier1#" + n;
    if (!m) {
      slotNotes.push(uiLang === "en" ? tag + " empty" : "第" + n + "位空缺");
      continue;
    }
    const name = m.label || m.modelId || "(unnamed)";
    if (m.enabled === false) {
      slotNotes.push(
        uiLang === "en"
          ? tag + " " + name + " disabled → skip"
          : "第" + n + "位 " + name + " 未启用 → 跳过"
      );
      continue;
    }
    if (!m.modelId || !m.baseUrl) {
      slotNotes.push(
        uiLang === "en"
          ? tag + " " + name + " incomplete config → skip"
          : "第" + n + "位 " + name + " 配置不全 → 跳过"
      );
      continue;
    }
    if (String(m.baseUrl).includes("{WorkspaceId}")) {
      slotNotes.push(
        uiLang === "en"
          ? tag + " " + name + " bad baseUrl → skip"
          : "第" + n + "位 " + name + " baseUrl 无效 → 跳过"
      );
      continue;
    }
    const hasKey =
      typeof resolveApiKey === "function"
        ? !!resolveApiKey(env, m.apiKeyEnv)
        : !!String((env && env[m.apiKeyEnv]) || "").trim();
    if (!hasKey) {
      const keyField = String(m.apiKeyEnv || "");
      const misUrl = /^https?:\/\//i.test(keyField) || keyField.includes("://");
      slotNotes.push(
        uiLang === "en"
          ? tag +
            " " +
            name +
            (misUrl
              ? " apiKeyEnv is a URL (should be env name like ALIYUN_MAAS_API_KEY) → skip"
              : " missing env " + (keyField || "?") + " → skip")
          : "第" +
            n +
            "位 " +
            name +
            (misUrl
              ? " 的「密钥环境变量」误填成了 URL（应填 ALIYUN_MAAS_API_KEY 这类名字）→ 跳过"
              : " 缺密钥 " + (keyField || "?") + " → 跳过")
      );
      continue;
    }
    queue.push({ target: m, via: "auto→tier1#" + n });
    slotNotes.push(
      uiLang === "en" ? tag + " " + name + " ok" : "第" + n + "位 " + name + " 可用"
    );
  }
  notes.push(
    uiLang === "en"
      ? "③ Generate → web summarize tier1#2→#3: " + slotNotes.join("; ")
      : "③ 生成 → 联网总结第一梯队第2→第3位：" + slotNotes.join("；")
  );
  return { queue, notes };
}

/** FIX17：phased 联网总结主队列（尊重 routeTier）。 */
export function buildPhasedWebSummarizePrimaryQueue(p) {
  const rt = normalizeRouteTier(p && p.routeTier);
  const env = p && p.env;
  const models = (p && p.models) || [];
  const preferVision = !!(p && p.preferVision);
  const uiLang = (p && p.uiLang) || "zh";
  const registryCandidates = p && p.registryCandidates;
  if (typeof registryCandidates !== "function") {
    return { queue: [], notes: [], routeTier: rt };
  }

  if (rt === 2) {
    const queue = registryCandidates(env, models, [2, 3, 1], preferVision);
    const names = queue
      .map(function (q) {
        const m = q && q.target;
        return (m && (m.label || m.modelId)) || "?";
      })
      .join(uiLang === "en" ? ", " : "、");
    const notes = [
      uiLang === "en"
        ? "③ Intent tier2 → web summarize uses tier2 candidates (tier2→tier3→tier1)"
        : "③ 意图第二梯队 → 联网总结用第二梯队候选（二→三→一）",
    ];
    if (names) {
      notes.push(
        uiLang === "en"
          ? "③ Web summarize queue: " + names
          : "③ 联网总结候选：" + names
      );
    }
    return { queue, notes, routeTier: rt };
  }

  if (rt === 3) {
    const queue = registryCandidates(env, models, [3, 2, 1], preferVision);
    const names = queue
      .map(function (q) {
        const m = q && q.target;
        return (m && (m.label || m.modelId)) || "?";
      })
      .join(uiLang === "en" ? ", " : "、");
    const notes = [
      uiLang === "en"
        ? "③ Intent tier3 → web summarize uses tier3 candidates (tier3→tier2→tier1)"
        : "③ 意图第三梯队 → 联网总结用第三梯队候选（三→二→一）",
    ];
    if (names) {
      notes.push(
        uiLang === "en"
          ? "③ Web summarize queue: " + names
          : "③ 联网总结候选：" + names
      );
    }
    return { queue, notes, routeTier: rt };
  }

  const slot = buildTier1WebSummarizeSlots(p);
  return { queue: slot.queue, notes: slot.notes, routeTier: 1 };
}

/**
 * FIX16 双向回落。
 * @param {number} [p.routeTier] 1=槽位策略，2/3=registry 策略
 */
export function appendPhasedWebSummarizeFallbacks(p) {
  const queueIn = (p && p.queue) || [];
  const env = p && p.env;
  const models = (p && p.models) || [];
  const preferVision = !!(p && p.preferVision);
  const uiLang = (p && p.uiLang) || "zh";
  const registryCandidates = p && p.registryCandidates;
  const rt = normalizeRouteTier(p && p.routeTier);
  if (typeof registryCandidates !== "function") {
    return { queue: queueIn, notes: [] };
  }

  const notes = [];
  let queue = queueIn;

  if (rt === 2) {
    if (!queue.length) {
      const fallback = registryCandidates(env, models, [1, 3, 2], preferVision);
      queue = mergeRegistryIntoQueue(queue, fallback, null);
      if (fallback.length) {
        const names = fallback
          .map(function (q) {
            const m = q && q.target;
            return (m && (m.label || m.modelId)) || "?";
          })
          .join(uiLang === "en" ? ", " : "、");
        notes.push(
          uiLang === "en"
            ? "③ Web summarize: tier2 candidates unavailable → fallback tier1→tier3→tier2: " +
              names
            : "③ 联网总结：第二梯队均无可用 → 回落第一/三梯队：" + names
        );
      }
      return { queue, notes };
    }
    const tier1Pad = registryCandidates(env, models, [1], preferVision);
    const before = queue.length;
    queue = mergeRegistryIntoQueue(queue, tier1Pad, 2);
    const nAdd = queue.length - before;
    if (nAdd > 0) {
      const names = queue
        .slice(before)
        .map(function (q) {
          const m = q && q.target;
          return (m && (m.label || m.modelId)) || "?";
        })
        .join(uiLang === "en" ? ", " : "、");
      notes.push(
        uiLang === "en"
          ? "③ Web summarize: tier1 safety fallback after tier2 (" + names + ")"
          : "③ 联网总结：第二梯队后追加第一梯队兜底：" + names
      );
    }
    return { queue, notes };
  }

  if (rt === 3) {
    if (!queue.length) {
      const fallback = registryCandidates(env, models, [1, 2, 3], preferVision);
      queue = mergeRegistryIntoQueue(queue, fallback, null);
      if (fallback.length) {
        const names = fallback
          .map(function (q) {
            const m = q && q.target;
            return (m && (m.label || m.modelId)) || "?";
          })
          .join(uiLang === "en" ? ", " : "、");
        notes.push(
          uiLang === "en"
            ? "③ Web summarize: tier3 candidates unavailable → fallback tier1→tier2→tier3: " +
              names
            : "③ 联网总结：第三梯队均无可用 → 回落第一/二梯队：" + names
        );
      }
      return { queue, notes };
    }
    const tier2Pad = registryCandidates(env, models, [2], preferVision);
    const before = queue.length;
    queue = mergeRegistryIntoQueue(queue, tier2Pad, 2);
    const nAdd = queue.length - before;
    if (nAdd > 0) {
      const names = queue
        .slice(before)
        .map(function (q) {
          const m = q && q.target;
          return (m && (m.label || m.modelId)) || "?";
        })
        .join(uiLang === "en" ? ", " : "、");
      notes.push(
        uiLang === "en"
          ? "③ Web summarize: tier2 safety fallback after tier3 (" + names + ")"
          : "③ 联网总结：第三梯队后追加第二梯队兜底：" + names
      );
    }
    return { queue, notes };
  }

  // routeTier 1：FIX16
  if (!queue.length) {
    const fallback = registryCandidates(env, models, [2, 3, 1], preferVision);
    queue = mergeRegistryIntoQueue(queue, fallback, null);
    if (fallback.length) {
      const names = fallback
        .map(function (q) {
          const m = q && q.target;
          return (m && (m.label || m.modelId)) || "?";
        })
        .join(uiLang === "en" ? ", " : "、");
      notes.push(
        uiLang === "en"
          ? "③ Web summarize: tier1#2/#3 unavailable → fallback tier2→tier3→tier1: " +
            names
          : "③ 联网总结：第一梯队第2/3位均不可用 → 回落第二/三/一梯队：" + names
      );
    }
    return { queue, notes };
  }

  const tier2Pad = registryCandidates(env, models, [2], preferVision);
  const before = queue.length;
  queue = mergeRegistryIntoQueue(queue, tier2Pad, 2);
  const nAdd = queue.length - before;
  if (nAdd > 0) {
    const names = queue
      .slice(before)
      .map(function (q) {
        const m = q && q.target;
        return (m && (m.label || m.modelId)) || "?";
      })
      .join(uiLang === "en" ? ", " : "、");
    notes.push(
      uiLang === "en"
        ? "③ Web summarize: tier2 safety fallback after tier1 (" + names + ")"
        : "③ 联网总结：第一梯队后追加第二梯队兜底：" + names
    );
  }
  return { queue, notes };
}

/** 主队列 + 回落（便于单测）。 */
export function assemblePhasedWebSummarizeQueue(p) {
  const primary = buildPhasedWebSummarizePrimaryQueue(p);
  const fb = appendPhasedWebSummarizeFallbacks({
    queue: primary.queue,
    routeTier: primary.routeTier,
    env: p && p.env,
    models: p && p.models,
    preferVision: p && p.preferVision,
    uiLang: p && p.uiLang,
    registryCandidates: p && p.registryCandidates,
    resolveApiKey: p && p.resolveApiKey,
  });
  return {
    queue: fb.queue,
    notes: primary.notes.concat(fb.notes || []),
    routeTier: primary.routeTier,
  };
}