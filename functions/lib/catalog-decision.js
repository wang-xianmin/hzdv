/**
 * 目录检索结果 → 前端/编排动作建议（纯函数）。
 */

export const DEFAULT_DIRECT_SCORE = 0.55;

export function decideCatalogAction(opts) {
  const mode = opts && opts.mode ? String(opts.mode) : "";
  if (mode === "qa_gold") return "gold";
  const count = Math.max(0, Number((opts && opts.count) || 0) || 0);
  if (count === 0) return "empty";
  const topScore = Number((opts && opts.topScore) || 0) || 0;
  let thr = Number((opts && opts.directScore) || DEFAULT_DIRECT_SCORE);
  if (!Number.isFinite(thr)) thr = DEFAULT_DIRECT_SCORE;
  return topScore >= thr ? "direct" : "chat";
}

export function attachCatalogDecision(body, directScore) {
  if (!body || typeof body !== "object") return body;
  const items = Array.isArray(body.items) ? body.items : [];
  const topScore =
    body.mode === "qa_gold"
      ? Number(body.score) || 0
      : items.length
        ? Math.max(
            ...items.map((it) =>
              it && it.score != null ? Number(it.score) || 0 : 0
            )
          )
        : 0;
  const ds =
    directScore != null && Number.isFinite(Number(directScore))
      ? Number(directScore)
      : DEFAULT_DIRECT_SCORE;
  body.top_score = topScore;
  body.suggest_action = decideCatalogAction({
    mode: body.mode,
    topScore,
    count: items.length,
    directScore: ds,
  });
  if (body.mode === "qa_gold") body.score_kind = "gold";
  else if (body.mode === "hybrid") body.score_kind = "hybrid";
  else body.score_kind = "vector";
  return body;
}