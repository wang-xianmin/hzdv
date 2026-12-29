export const WORKER_SUBREQUEST_LIMIT = 50;
export const WORKER_SUBREQUEST_TAVILY_RESERVE = 8;
export const MAX_OFFICIAL_SUBREQUESTS_BEFORE_TAVILY = 42;

export function initSubrequestCounter(runCtx) {
  if (!runCtx || runCtx.subrequestCount == null) {
    if (runCtx) runCtx.subrequestCount = 0;
  }
}

export function bumpSubrequests(runCtx, n = 1) {
  if (!runCtx) return;
  initSubrequestCounter(runCtx);
  runCtx.subrequestCount += Math.max(0, Number(n) || 0);
}

export function officialSubrequestsExhausted(runCtx) {
  return (runCtx && runCtx.subrequestCount >= MAX_OFFICIAL_SUBREQUESTS_BEFORE_TAVILY);
}
