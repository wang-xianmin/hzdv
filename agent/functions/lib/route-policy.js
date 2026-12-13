/**
 * Auto 路由纯函数（P1 最小）：trivial 问候与 routeTier（tier2 floor）。
 */

const TRIVIAL_PHRASES = new Set([
  "你好",
  "您好",
  "嗨",
  "hi",
  "hello",
  "hey",
  "谢谢",
  "多谢",
  "在吗",
  "早上好",
  "晚上好",
  "再见",
  "拜拜",
  "ok",
  "好的",
  "嗯",
]);

function stripTailPunct(s) {
  return String(s || "")
    .replace(/[。！!？?…~～.，,\s]+$/u, "")
    .trim();
}

/** 首轮无 OCR 排版下限且整句在白名单内 */
export function isTrivialChat(message, opts) {
  const historyLen =
    opts && typeof opts.historyLen === "number" ? opts.historyLen : 0;
  const ocrFloor =
    opts && typeof opts.ocrFloor === "number" ? opts.ocrFloor : 0;
  if (historyLen !== 0 || ocrFloor !== 0) return false;
  let s = String(message || "").trim();
  if (s.length > 12) return false;
  s = stripTailPunct(s);
  if (!s || s.length > 12) return false;
  const lower = s.toLowerCase();
  if (TRIVIAL_PHRASES.has(s) || TRIVIAL_PHRASES.has(lower)) return true;
  return false;
}

export function decideRouteTier(opts) {
  const intentTier = opts && opts.intentTier != null ? opts.intentTier : 0;
  const webUsed = !!(opts && opts.webUsed);
  const ocrFloor = Math.max(0, Number((opts && opts.ocrFloor) || 0) || 0);
  const message = opts && opts.message != null ? opts.message : "";
  const historyLen =
    opts && typeof opts.historyLen === "number" ? opts.historyLen : 0;

  const routeBits = [];
  let routeTier = 0;
  const it = Number(intentTier) || 0;

  if (it === 3) {
    routeTier = 3;
  } else if (it === 2) {
    routeTier = 2;
  } else if (it === 1 || it === 0) {
    if (isTrivialChat(message, { historyLen, ocrFloor: 0 })) {
      routeTier = 1;
      routeBits.push("trivial");
    } else {
      routeTier = 2;
      routeBits.push("auto floor");
    }
  }

  if (webUsed && routeTier < 2) {
    routeTier = 2;
    routeBits.push("web floor");
  }
  if (ocrFloor > routeTier) {
    routeTier = ocrFloor;
    routeBits.push("ocr floor");
  }

  return { routeTier, routeBits };
}
