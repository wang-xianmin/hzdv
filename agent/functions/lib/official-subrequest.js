export const WORKER_SUBREQUEST_LIMIT = 50;
export const WORKER_SUBREQUEST_TAVILY_RESERVE = 8;
export const MAX_OFFICIAL_SUBREQUESTS_BEFORE_TAVILY = 42;
// Per downstream entity reserve: 2 seed-validate DoH (A+AAAA) + 3 root probe
// + 2 official-site search queries (max) + 3 direct reads = 10.
export const RESERVE_PER_DOWNSTREAM_ENTITY = 10;
export const MIN_DIRECT_READ_SUBREQUESTS = 3;
export const OFFICIAL_SITE_SEARCH_QUERIES_MAX = 2;

/** Unwrap { ...ctx, runCtx } spreads back to the one shared root counter object. */
export function resolveSubrequestCtx(ctx) {
  let cur = ctx && typeof ctx === "object" ? ctx : null;
  const seen = new Set();
  while (
    cur &&
    cur.runCtx &&
    typeof cur.runCtx === "object" &&
    cur.runCtx !== cur &&
    !seen.has(cur)
  ) {
    seen.add(cur);
    cur = cur.runCtx;
  }
  return cur;
}

export function initSubrequestCounter(runCtx) {
  const root = resolveSubrequestCtx(runCtx);
  if (!root) return;
  if (root.subrequestCount == null) {
    root.subrequestCount = 0;
  }
}

export function bumpFromOpts(opts, n = 1) {
  if (!opts) return;
  const root = resolveSubrequestCtx(opts);
  if (root && typeof root.subrequestCount === "number") {
    bumpSubrequests(root, n);
    return;
  }
  if (opts.subrequestCtx) {
    const subRoot = resolveSubrequestCtx(opts.subrequestCtx);
    if (subRoot && typeof subRoot.subrequestCount === "number") {
      bumpSubrequests(subRoot, n);
    }
  }
}

export function bumpSubrequests(runCtx, n = 1) {
  const root = resolveSubrequestCtx(runCtx);
  if (!root) return;
  initSubrequestCounter(root);
  root.subrequestCount += Math.max(0, Number(n) || 0);
}

export function entityOfficialSubrequestCap(ctx) {
  const root = resolveSubrequestCtx(ctx);
  const elRaw =
    root && root.entitiesLeft != null
      ? root.entitiesLeft
      : ctx && ctx.entitiesLeft;
  const el = Number(elRaw);
  const downstream =
    Number.isFinite(el) && el > 1 ? Math.floor(el) - 1 : 0;
  return Math.max(
    0,
    MAX_OFFICIAL_SUBREQUESTS_BEFORE_TAVILY -
      downstream * RESERVE_PER_DOWNSTREAM_ENTITY
  );
}

export function entitySubrequestBudgetExhausted(ctx) {
  const root = resolveSubrequestCtx(ctx);
  if (!root) return false;
  initSubrequestCounter(root);
  return Number(root.subrequestCount) >= entityOfficialSubrequestCap(ctx);
}

export function officialSubrequestsExhausted(runCtx) {
  const root = resolveSubrequestCtx(runCtx);
  return !!(
    root &&
    typeof root.subrequestCount === "number" &&
    root.subrequestCount >= MAX_OFFICIAL_SUBREQUESTS_BEFORE_TAVILY
  );
}
