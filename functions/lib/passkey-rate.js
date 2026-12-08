/**
 * Passkey 基础限速（粗粒度，best-effort）。
 *
 * A+B 设计：
 * - A（内存计数为主）：每个 isolate 内存计数；正常流量 **0 次 KV 读写**。
 * - B（越限 block-marker）：越限时把「本窗口已封」写进 KV（pkrlb: 前缀），
 *   让别的 isolate 也能看到封锁状态；每窗口每 isolate 至多 1 次 get、至多 1 次 put。
 *
 * 语义变化：计数由「KV 共享计数」变为「每 isolate 计数」；
 *   跨 isolate 的封禁通过 block-marker 传播（marker 存在 ⇒ 本窗口封）。
 * KV 未配置 / 读失败 ⇒ fail-open 放行（与旧实现一致）。
 *
 * mode:
 *   "memory" —— 纯内存计数，完全不碰 KV（只允许用于无安全价值的轮询端点）。
 *     注意：memory 模式**不依赖 KV**，所以在本地/无 KV 环境（wrangler dev）同样会限速；
 *     旧实现那条「无 KV 全放行」只对 kv 模式保留。
 *     本地开发若看到 90/min 之类的「伪封」，属预期行为，不是新 bug。
 *   "kv"（默认）—— 内存计数 + 越限 block-marker；无 KV 或读失败 ⇒ fail-open 放行。
 */

import { pickKvBinding } from "./kv-binding.js";

/** 内存计数表容量上限（超出按插入序淘汰最旧项） */
const MEM_MAX_ENTRIES = 3000;
/** 内存表清扫间隔（清过期窗口 + 执行容量淘汰） */
const MEM_SWEEP_INTERVAL_MS = 30000;
/** 封锁标记前缀 */
const BLOCK_PREFIX = "pkrlb:";
/** 封锁标记最短 TTL（秒） */
const BLOCK_MIN_TTL_SEC = 60;

/** bucket|windowIdx -> { count, winEnd, blockedUntil, probed } */
const counters = new Map();
let lastSweepAt = 0;

/** 清掉过期窗口（按时间节流，最多每 30s 一次） */
function sweep(now) {
  if (now - lastSweepAt < MEM_SWEEP_INTERVAL_MS) return;
  lastSweepAt = now;
  for (const [k, v] of counters) {
    if (v.winEnd <= now) counters.delete(k);
  }
}

/** 容量硬上限：每次插入后立即淘汰最旧项（Map 保持插入序 = 时间序） */
function evictIfNeeded() {
  while (counters.size > MEM_MAX_ENTRIES) {
    const it = counters.keys().next();
    if (it.done) break;
    counters.delete(it.value);
  }
}

function blockTtlSec(now, winEnd) {
  const remain = Math.max(0, Math.ceil((winEnd - now) / 1000));
  return Math.max(BLOCK_MIN_TTL_SEC, remain + 5);
}

export async function rateLimit(env, bucket, opts) {
  const { limit = 15, windowMs = 60000, mode = "kv" } = opts || {};
  const now = Date.now();
  const winIdx = Math.floor(now / windowMs);
  const winEnd = (winIdx + 1) * windowMs;
  const memKey = bucket + "|" + winIdx;

  sweep(now);
  let rec = counters.get(memKey);
  if (!rec) {
    rec = { count: 0, winEnd, blockedUntil: 0, probed: false };
    counters.set(memKey, rec);
    evictIfNeeded();
  }
  if (rec.blockedUntil > now) return false;

  // 纯内存模式：只给无安全价值的轮询端点用（不取 KV 句柄 ⇒ 本地无 KV 也照样限速）
  if (mode === "memory") {
    if (rec.count >= limit) {
      rec.blockedUntil = winEnd;
      return false;
    }
    rec.count += 1;
    return true;
  }

  const kv = pickKvBinding(env);
  if (!kv) return true;

  if (rec.count >= limit) {
    const blockKey = BLOCK_PREFIX + bucket + ":" + winIdx;
    if (!rec.probed) {
      rec.probed = true;
      let marker = null;
      try {
        marker = await kv.get(blockKey);
      } catch {
        return true; // 读失败 fail-open（与旧实现一致）
      }
      if (marker) {
        rec.blockedUntil = winEnd;
        return false;
      }
      try {
        await kv.put(blockKey, "1", { expirationTtl: blockTtlSec(now, winEnd) });
      } catch {
        /* best effort：写失败也本地封 */
      }
    }
    rec.blockedUntil = winEnd;
    return false;
  }

  rec.count += 1;
  return true;
}

export function clientBucketId(request) {
  return (
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For") ||
    request.headers.get("x-real-ip") ||
    "unknown"
  );
}
