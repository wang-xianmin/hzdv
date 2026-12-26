/**
 * Tavily 网页搜索（Cloudflare Pages → api.tavily.com）
 *
 * 环境变量：
 *   TAVILY_API_KEY   必填才启用
 *   TAVILY_MAX_RESULTS / TAVILY_SEARCH_DEPTH  可选 env 兜底；
 *   优先使用请求里 systemSettings.tavilyMaxResults / tavilySearchDepth（系统设置）
 */

export function tavilyConfigured(env) {
  return !!String((env && env.TAVILY_API_KEY) || "").trim();
}

function clampInt(v, min, max, fallback) {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

/**
 * 粗判是否需要联网（分类器失败或未配置时的兜底；分类器也可标 web）
 */
export function heuristicNeedsWeb(message) {
  const s = String(message || "");
  if (s.length < 2) return false;
  // 明显不需要：问候
  if (/^(你好|您好|嗨|hi|hello|hey)[\s!！.。]*$/i.test(s.trim())) return false;
  // 普通翻译优先返回 false（即使含天气/价格等词，也不触发联网）
  if (/(翻译|帮我译|译成|译为|请译|translate)/i.test(s)) return false;
  // 强外部标记：出现时不按目录/售后词一律拦回，避免吞掉真正的外部问题。
  // 全函数只定义一次，目录门、价格门、裸售后门、如何用门统一复用。
  const externalStrong =
    /\bapi\b|\bsdk\b|\bmodel\b|模型|第三方|外部|官方文档|接口|文档|\bdocs?\b|pricing|quota|credits?|rate\s*limits?|\blimits?\b/i.test(
      s
    );
  // 外部实体上下文：宽泛词（区别/对比/参数/版本等）须与之共现才判联网，避免裸词误触。
  // 型号识别含字母+数字（iPhone 16 / RTX 5090 / qwen3.8-flash / gpt-4o 等）
  const externalEntity =
    /\bapi\b|\bsdk\b|第三方|外部|官方|模型|\bmodel\b|openai|qwen|deepseek|chatgpt|\bgpt\b|claude|gemini|llama|omni|iphone|\brtx\b|厂商|服务商|供应商|\b[a-z][a-z0-9]*\s*\d+(\.\d+)?([-_][a-z0-9]+)?\b/i.test(
      s
    );
  // 显式外部实体（仅厂商/模型品牌或字母+数字型号）：供概念门豁免。
  // 刻意不含裸 API/接口/文档/模型，确保「请解释一下什么是API接口」仍为 false。
  const explicitEntity =
    /openai|qwen|deepseek|chatgpt|\bgpt\b|claude|gemini|llama|omni|iphone|\brtx\b|anthropic|nvidia|samsung|\b[a-z][a-z0-9]*\s*\d+(\.\d+)?([-_][a-z0-9]+)?\b/i.test(
      s
    );
  // 显式事实词（供概念门豁免）：最新/定价/价格/版本/发布/限流/额度/配额/上下文长度/pricing/quota/credits 等
  const explicitFact =
    /最新|定价|价格|版本|发布|限流|额度|配额|上下文长度|pricing|quota|credits|多少|免费额度/i.test(
      s
    );
  // 普通概念解释优先 false：解释/什么是…（无显式外部实体/事实词时），即使含 API/参数/区别等词。
  // 有显式实体（如 OpenAI/Qwen、iPhone 16）或显式事实词时不拦，交后续分支判联网。
  if (
    /(什么是|什么叫|是什么意思|含义是什么|定义是什么)/.test(s) ||
    /(解释一下|请解释|解释|讲解一下|讲一下|介绍一下).{0,40}(区别|是什么|含义|意思|定义)/.test(
      s
    )
  ) {
    if (!explicitEntity && !explicitFact) {
      return false;
    }
  }
  // 通用如何做类（如何升级Windows版本）无强外部标记时优先 false；SDK/API 的怎么用除外
  if (
    /(如何|怎么|怎样|咋).{0,24}(升级|更新|安装|配置|使用|用)/.test(s) &&
    !externalStrong
  ) {
    return false;
  }
  // 本站目录/公司问句优先返回 false：用目录/向量，不靠外网（同义词见 catalog-query-intent）。
  // 强外部标记（如你们产品的API文档）须穿透此门，不得被目录词拦回。
  const companyRef =
    /(你们|咱们|咱家|贵司|贵公司|本公司|本站|迪微|HZDV|hzdv)/i.test(s);
  const catalogWord =
    /(产品|单品|方案|系统集成|案例|例子|设备|目录|装配|培训|课程|服务|阀门|仪表|模块|产线)/.test(
      s
    );
  const serviceWord =
    /(售后|质保|保修|维修|报修|基地|安装调试|技术支持|培训|换方案|展示区|产品展示|回到产品)/.test(
      s
    );
  if (companyRef && (catalogWord || serviceWord) && !externalStrong) {
    return false;
  }
  // 本公司价格类：复用同一 externalStrong，无强外部标记时走站内信息，不误触发 web
  if (
    companyRef &&
    /(价格|报价|多少钱)/.test(s) &&
    !externalStrong
  ) {
    return false;
  }
  // 目录问句早退须先让强外部标记穿透（你们产品有哪些API文档 等不得拦回）
  const catalogQuestion =
    /(有什么|有哪些|介绍一下|推荐|有没有).{0,12}(产品|单品|方案|系统集成|案例|例子|目录|设备|售后|保修|维修|培训|课程|产线|模块|阀门|仪表|服务)/.test(
      s
    ) ||
    /(产品|单品|方案|案例|例子|设备|产线|模块|阀门|仪表).{0,8}(有什么|有哪些|目录)/.test(
      s
    ) ||
    /(换方案|回到产品|产品展示)/.test(s);
  if (catalogQuestion && !externalStrong) {
    return false;
  }
  // 裸售后/维修/培训问句（保修多久、怎么报修等）：无强外部标记时优先 false
  if (
    /(售后|质保|保修|维修|报修|安装调试|技术支持|培训)/.test(s) &&
    !externalStrong
  ) {
    return false;
  }
  // 时效/新闻等原有信号
  if (
    /最新|今天|昨日|本周|本月|实时|新闻|股价|行情|天气|搜一下|搜索|网上|查一下|官网|发布了吗|几号比赛|谁赢了|汇率|当前|现在多少|202[4-9]年|latest|today|tonight|this week|breaking|news|stock price|weather|search the web|look up|who won|current |as of /i.test(
      s
    )
  ) {
    return true;
  }
  // 额度/配额/限流/计费/定价/订阅（强事实类，仍可无条件判联网）
  if (
    /额度|配额|免费额度|限流|限额|用量|计费|定价|价格|套餐|订阅|付费|收费|多少钱|\bpricing\b|\bprice\b|\bquota\b|\bcredits?\b|\brate\s*limits?\b|\blimits?\b|\bbilling\b|\bsubscription\b|\bcost\b/i.test(
      s
    )
  ) {
    return true;
  }
  // API/SDK/接口/文档：须与外部上下文（接口/文档/第三方/免费/支持/接入/怎么用等）共现
  const apiLike = /\bapi\b|\bsdk\b/i.test(s);
  const docLike = /接口|文档|\bdocs?\b/i.test(s);
  const apiCtx =
    /接口|文档|\bdocs?\b|第三方|外部|官方|免费|价格|定价|额度|配额|限流|pricing|quota|credits|支持|接入|怎么用|如何使用|最新|版本|模型|\bmodel\b|控制台|console|开发者|developer|有哪些|有什么|列表|清单/i.test(
      s
    );
  // 文档分支复用上下文：接口文档/API文档组合直接判，或文档与外部上下文/实体共现
  const docCombo = /接口文档|文档接口/i.test(s) || (apiLike && /文档/.test(s));
  const docCtx =
    /第三方|外部|官方|最新|版本|模型|\bmodel\b|支持|接入|怎么用|如何使用|控制台|console|开发者|developer|免费|价格|额度|配额|限流/i.test(
      s
    );
  if (
    (apiLike && apiCtx) ||
    (docLike && (docCombo || docCtx || externalEntity || /官方|控制台|console/.test(s)))
  ) {
    return true;
  }
  // 外部服务/厂商/控制台（无 API/SDK 字样时）
  if (/外部服务|第三方服务|服务商|厂商|供应商|官方文档|控制台|\bconsole\b/i.test(s)) {
    return true;
  }
  // 模型/版本/发布/升级：须与外部实体或时效事实共现，裸词不再无条件 true
  const hasModel = /模型|\bmodel\b/i.test(s);
  if (
    hasModel &&
    /版本|发布|升级|价格|上下文|参数|规格|性能|区别|对比|适合|benchmark|最新|多少|pricing|quota|限流/i.test(
      s
    )
  ) {
    return true;
  }
  if (
    /版本|\bversion\b|发布|升级|\brelease\b/i.test(s) &&
    (externalEntity || /最新|什么时候|多少钱|多少|发布了吗/.test(s))
  ) {
    return true;
  }
  // 对比/区别/选型：须与外部实体或选型语境（哪个更适合编程/better）共现
  if (
    /对比|区别|哪个好|哪个更|哪个适合|更适合|更合适|选型|vs\.?|versus|\bcompare\b|\bcomparison\b|\bdifference\b|\bwhich\b/i.test(
      s
    ) &&
    (externalEntity || /编程|开发|better|推荐/.test(s))
  ) {
    return true;
  }
  // 参数/规格/上下文长度/性能/benchmark/开源/license：须与外部实体或事实量词共现
  if (
    /参数|规格|上下文长度|性能|benchmark|基准测试|\bcontext\s*(window|length)\b|开源|open\s*source|license|许可证/i.test(
      s
    ) &&
    (externalEntity || /多少|最新|价格|上下文长度/.test(s))
  ) {
    return true;
  }
  return false;
}

/**
 * 把口语/中文问法改成更适合 Tavily 的检索式；站点类问题可带 include_domains。
 * rules：运维维护的 KV 规则（优先）；无匹配时用内置兜底。
 * @returns {{ query: string, includeDomains: string[]|null, timeRange: string|null, refined: boolean, hint: string }}
 */
export function refineWebQuery(message, rules) {
  const s = String(message || "").trim();
  if (!s) {
    return {
      query: "",
      includeDomains: null,
      timeRange: null,
      refined: false,
      hint: "",
    };
  }

  const lower = s.toLowerCase();
  const list = Array.isArray(rules) ? rules : [];
  const enabled = list
    .filter((r) => r && r.enabled !== false && Array.isArray(r.keywords) && r.query)
    .slice()
    .sort((a, b) => (a.order || 0) - (b.order || 0));

  for (const r of enabled) {
    let hit = "";
    for (const kw of r.keywords) {
      const k = String(kw || "").trim();
      if (!k) continue;
      if (lower.indexOf(k.toLowerCase()) >= 0) {
        hit = k;
        break;
      }
    }
    if (!hit) continue;
    const domains =
      Array.isArray(r.includeDomains) && r.includeDomains.length
        ? r.includeDomains
        : null;
    return {
      query: String(r.query).slice(0, 400),
      includeDomains: domains,
      timeRange: r.timeRange || null,
      refined: true,
      hint: "rule:" + (r.label || r.id || hit),
    };
  }

  // 内置兜底（KV 尚未配置或未命中时）
  // Hacker News 首页/热门（含常见拼写误差 kicker/hackernew）
  if (
    /hacker\s*news|\bhackernews\b|\bkicker\s*news\b|\bhacker\s*new\b|\bhn\b|黑客新闻|新闻黑客/i.test(
      s
    ) ||
    /news\.ycombinator\.com/i.test(s)
  ) {
    return {
      query: "Hacker News front page top stories today",
      includeDomains: ["news.ycombinator.com"],
      timeRange: "day",
      refined: true,
      hint: "builtin:HN",
    };
  }

  if (
    /the\s*economist|\beconomist\b|经济学人|economist\.com/i.test(s)
  ) {
    return {
      query: "The Economist latest articles",
      includeDomains: ["economist.com"],
      timeRange: "week",
      refined: true,
      hint: "builtin:Economist",
    };
  }

  if (
    /bloomberg(\s+business)?|bloomberg\.com|彭博(社|商业|新闻)?/i.test(s)
  ) {
    return {
      query: "Bloomberg Business latest news",
      includeDomains: ["bloomberg.com"],
      timeRange: "day",
      refined: true,
      hint: "builtin:Bloomberg",
    };
  }

  if (
    /(今天|今日|最新).*(科技|技术|IT|互联网).*(新闻|资讯|热点|头条)/i.test(s) ||
    /(科技|技术).*(新闻|资讯).*(今天|今日|最新)/i.test(s)
  ) {
    return {
      query: "top technology news today",
      includeDomains: null,
      timeRange: "day",
      refined: true,
      hint: "builtin:tech-news",
    };
  }

  return {
    query: s.slice(0, 400),
    includeDomains: null,
    timeRange: /今天|今日|最新|实时|today|latest|breaking/i.test(s)
      ? "day"
      : null,
    refined: false,
    hint: "",
  };
}

function wantsEconomistSource(refined, message) {
  const domains = (refined && refined.includeDomains) || [];
  if (domains.some((d) => /economist\.com/i.test(String(d)))) {
    return true;
  }
  const hint = String((refined && refined.hint) || "");
  if (/Economist|经济学人/i.test(hint)) return true;
  return /the\s*economist|\beconomist\b|经济学人|economist\.com/i.test(
    String(message || "")
  );
}

function decodeXmlText(raw) {
  let s = String(raw || "");
  s = s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1");
  s = s.replace(/<[^>]+>/g, " ");
  s = s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return code ? String.fromCharCode(code) : "";
    });
  return s.replace(/\s+/g, " ").trim();
}

function parseRssItems(xml, maxResults) {
  const blocks = String(xml || "").match(/<item[\s\S]*?<\/item>/gi) || [];
  const results = [];
  for (const block of blocks) {
    if (results.length >= maxResults) break;
    const title = decodeXmlText(
      (block.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || ""
    );
    let url = decodeXmlText(
      (block.match(/<link[^>]*>([\s\S]*?)<\/link>/i) || [])[1] || ""
    );
    if (!url) {
      url = decodeXmlText(
        (block.match(/<guid[^>]*>([\s\S]*?)<\/guid>/i) || [])[1] || ""
      );
    }
    const desc = decodeXmlText(
      (block.match(/<description[^>]*>([\s\S]*?)<\/description>/i) || [])[1] ||
        ""
    );
    if (!title || !url) continue;
    if (!/^https?:\/\//i.test(url)) continue;
    results.push({
      title: title.slice(0, 300),
      url: url.slice(0, 500),
      content: desc.slice(0, 500),
    });
  }
  return results;
}

function wantsBloombergSource(refined, message) {
  const domains = (refined && refined.includeDomains) || [];
  if (domains.some((d) => /bloomberg\.com/i.test(String(d)))) {
    return true;
  }
  const hint = String((refined && refined.hint) || "");
  if (/Bloomberg|彭博/i.test(hint)) return true;
  return /bloomberg(\s+business)?|bloomberg\.com|彭博(社|商业|新闻)?/i.test(
    String(message || "")
  );
}

async function fetchRssFeedList(feeds, opts) {
  const source = (opts && opts.source) || "rss";
  const label = (opts && opts.label) || "RSS";
  const maxResults = clampInt((opts && opts.maxResults) || 8, 1, 15, 8);
  const timeoutMs = clampInt(
    (opts && opts.timeoutMs) || 10000,
    3000,
    20000,
    10000
  );
  const started = Date.now();
  const ctrl =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  const errors = [];
  const list = Array.isArray(feeds) ? feeds : [];

  try {
    for (const feed of list) {
      try {
        const res = await fetch(feed, {
          signal: ctrl ? ctrl.signal : undefined,
          headers: {
            Accept: "application/rss+xml, application/xml, text/xml, */*",
            "User-Agent": "hzdv-agent/1.0 (websearch refine)",
          },
        });
        if (!res.ok) {
          errors.push(feed + " HTTP " + res.status);
          continue;
        }
        const xml = await res.text();
        const results = parseRssItems(xml, maxResults);
        if (results.length) {
          return {
            ok: true,
            query: label + " " + feed,
            results,
            latencyMs: Date.now() - started,
            source,
          };
        }
        errors.push(feed + " empty");
      } catch (eFeed) {
        errors.push(
          feed +
            " " +
            (eFeed && eFeed.name === "AbortError"
              ? "timeout"
              : String((eFeed && eFeed.message) || eFeed))
        );
      }
    }
    return {
      ok: false,
      query: label,
      results: [],
      latencyMs: Date.now() - started,
      error: errors.join("; ") || label + " empty",
      source,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const ECONOMIST_RSS = [
  "https://www.economist.com/latest/rss.xml",
  "https://www.economist.com/the-world-this-week/rss.xml",
  "https://www.economist.com/finance-and-economics/rss.xml",
];

const BLOOMBERG_RSS = [
  "https://feeds.bloomberg.com/markets/news.rss",
  "https://feeds.bloomberg.com/economics/news.rss",
  "https://feeds.bloomberg.com/technology/news.rss",
  "https://feeds.bloomberg.com/bview/news.rss",
];

/**
 * The Economist 公开 RSS（无官方开放 JSON API；比 Tavily 抓站更稳）
 */
export async function fetchEconomistLatest(opts) {
  return fetchRssFeedList(ECONOMIST_RSS, {
    source: "economist",
    label: "The Economist RSS",
    maxResults: opts && opts.maxResults,
    timeoutMs: opts && opts.timeoutMs,
  });
}

/**
 * Bloomberg 公开 RSS（Business / Markets）
 */
export async function fetchBloombergLatest(opts) {
  return fetchRssFeedList(BLOOMBERG_RSS, {
    source: "bloomberg",
    label: "Bloomberg RSS",
    maxResults: opts && opts.maxResults,
    timeoutMs: opts && opts.timeoutMs,
  });
}

function wantsHnSource(refined, message) {
  const domains = (refined && refined.includeDomains) || [];
  if (domains.some((d) => /ycombinator|news\.ycombinator/i.test(String(d)))) {
    return true;
  }
  const hint = String((refined && refined.hint) || "");
  if (/HN|Hacker News/i.test(hint)) return true;
  return /hacker\s*news|\bhackernews\b|\bkicker\s*news\b|\bhacker\s*new\b|\bhn\b|黑客新闻|news\.ycombinator\.com/i.test(
    String(message || "")
  );
}

/**
 * Hacker News 官方 Firebase API（比 Tavily 抓 HN 首页靠谱得多）
 */
export async function fetchHnTopStories(opts) {
  const maxResults = clampInt((opts && opts.maxResults) || 8, 1, 15, 8);
  const timeoutMs = clampInt((opts && opts.timeoutMs) || 10000, 3000, 20000, 10000);
  const started = Date.now();
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;

  try {
    const topRes = await fetch(
      "https://hacker-news.firebaseio.com/v0/topstories.json",
      { signal: ctrl ? ctrl.signal : undefined }
    );
    if (!topRes.ok) {
      return {
        ok: false,
        query: "HN topstories",
        results: [],
        latencyMs: Date.now() - started,
        error: "HN API HTTP " + topRes.status,
        source: "hn",
      };
    }
    const ids = await topRes.json();
    if (!Array.isArray(ids) || !ids.length) {
      return {
        ok: false,
        query: "HN topstories",
        results: [],
        latencyMs: Date.now() - started,
        error: "HN topstories empty",
        source: "hn",
      };
    }
    const slice = ids.slice(0, maxResults);
    const items = await Promise.all(
      slice.map(async (id) => {
        try {
          const r = await fetch(
            "https://hacker-news.firebaseio.com/v0/item/" + id + ".json",
            { signal: ctrl ? ctrl.signal : undefined }
          );
          if (!r.ok) return null;
          return await r.json();
        } catch (e) {
          return null;
        }
      })
    );
    const results = [];
    for (const it of items) {
      if (!it || typeof it !== "object") continue;
      if (it.dead || it.deleted) continue;
      const id = it.id;
      const title = String(it.title || "").trim();
      if (!title) continue;
      const url =
        String(it.url || "").trim() ||
        "https://news.ycombinator.com/item?id=" + id;
      const hnUrl = "https://news.ycombinator.com/item?id=" + id;
      results.push({
        title: title.slice(0, 300),
        url: url.slice(0, 500),
        content: (
          "points=" +
          (it.score != null ? it.score : "?") +
          "; by=" +
          (it.by || "?") +
          "; comments=" +
          (it.descendants != null ? it.descendants : "?") +
          "; hn=" +
          hnUrl
        ).slice(0, 500),
        score: typeof it.score === "number" ? it.score : undefined,
      });
    }
    return {
      ok: results.length > 0,
      query: "HN Firebase topstories",
      results,
      latencyMs: Date.now() - started,
      error: results.length ? undefined : "HN items empty",
      source: "hn",
    };
  } catch (e) {
    const msg =
      e && e.name === "AbortError"
        ? "HN API 超时"
        : String((e && e.message) || e);
    return {
      ok: false,
      query: "HN topstories",
      results: [],
      latencyMs: Date.now() - started,
      error: msg,
      source: "hn",
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * @returns {Promise<{
 *   ok: boolean,
 *   query: string,
 *   answer?: string,
 *   results: Array<{ title: string, url: string, content: string, score?: number }>,
 *   latencyMs: number,
 *   error?: string,
 * }>}
 */
export async function searchTavily(env, query, opts) {
  const apiKey = String((env && env.TAVILY_API_KEY) || "").trim();
  const refined =
    opts && opts.skipRefine
      ? {
          query: String(query || "").trim().slice(0, 400),
          includeDomains: (opts && opts.includeDomains) || null,
          timeRange: (opts && opts.timeRange) || null,
          refined: false,
          hint: "",
        }
      : refineWebQuery(query, (opts && opts.rules) || null);
  const q = String(
    (opts && opts.queryOverride) || refined.query || query || ""
  )
    .trim()
    .slice(0, 400);
  const includeDomains =
    (opts && opts.includeDomains) || refined.includeDomains || null;
  const timeRange = (opts && opts.timeRange) || refined.timeRange || null;

  const maxResults = clampInt(
    (opts && opts.maxResults) || env.TAVILY_MAX_RESULTS,
    1,
    10,
    5
  );

  // HN：走官方 API，避免 Tavily 摘要噪声导致模型乱编
  if (wantsHnSource(refined, query)) {
    const hn = await fetchHnTopStories({
      maxResults: Math.min(Math.max(maxResults, 8), 12),
      timeoutMs: (opts && opts.timeoutMs) || 10000,
    });
    if (hn.ok) {
      return {
        ...hn,
        refine: Object.assign({}, refined, {
          refined: true,
          hint: (refined.hint || "HN") + "+api",
        }),
      };
    }
    // HN API 失败再回落 Tavily
  }

  // 经济学人：走公开 RSS，失败再回落 Tavily
  if (wantsEconomistSource(refined, query)) {
    const eco = await fetchEconomistLatest({
      maxResults: Math.min(Math.max(maxResults, 8), 12),
      timeoutMs: (opts && opts.timeoutMs) || 10000,
    });
    if (eco.ok) {
      return {
        ...eco,
        refine: Object.assign({}, refined, {
          refined: true,
          hint: (refined.hint || "Economist") + "+rss",
        }),
      };
    }
  }

  // 彭博商业：走公开 RSS，失败再回落 Tavily
  if (wantsBloombergSource(refined, query)) {
    const bb = await fetchBloombergLatest({
      maxResults: Math.min(Math.max(maxResults, 8), 12),
      timeoutMs: (opts && opts.timeoutMs) || 10000,
    });
    if (bb.ok) {
      return {
        ...bb,
        refine: Object.assign({}, refined, {
          refined: true,
          hint: (refined.hint || "Bloomberg") + "+rss",
        }),
      };
    }
  }

  if (!apiKey) {
    return {
      ok: false,
      query: q,
      results: [],
      latencyMs: 0,
      error: "TAVILY_API_KEY 未配置",
      refine: refined,
    };
  }
  if (!q) {
    return {
      ok: false,
      query: "",
      results: [],
      latencyMs: 0,
      error: "empty query",
      refine: refined,
    };
  }

  const depthRaw = String(
    (opts && opts.searchDepth) || env.TAVILY_SEARCH_DEPTH || "basic"
  )
    .trim()
    .toLowerCase();
  const searchDepth = depthRaw === "advanced" ? "advanced" : "basic";

  const started = Date.now();
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl
    ? setTimeout(
        () => ctrl.abort(),
        clampInt((opts && opts.timeoutMs) || 8000, 3000, 20000, 8000)
      )
    : null;

  try {
    const body = {
      query: q,
      search_depth: searchDepth,
      max_results: maxResults,
      include_answer: false,
      include_raw_content: false,
      topic: "general",
    };
    if (Array.isArray(includeDomains) && includeDomains.length) {
      body.include_domains = includeDomains.slice(0, 10);
    }
    if (timeRange && /^(day|week|month|year)$/i.test(String(timeRange))) {
      body.time_range = String(timeRange).toLowerCase();
    }

    const res = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + apiKey,
      },
      body: JSON.stringify(body),
      signal: ctrl ? ctrl.signal : undefined,
    });
    const latencyMs = Date.now() - started;
    let data = null;
    const text = await res.text();
    try {
      data = text ? JSON.parse(text) : null;
    } catch (e) {
      return {
        ok: false,
        query: q,
        results: [],
        latencyMs,
        error: "Tavily 返回非 JSON",
        refine: refined,
      };
    }
    if (!res.ok) {
      const err =
        (data && (data.detail || data.error || data.message)) ||
        "HTTP " + res.status;
      return {
        ok: false,
        query: q,
        results: [],
        latencyMs,
        error: String(err),
        refine: refined,
      };
    }
    const raw = Array.isArray(data && data.results) ? data.results : [];
    const results = raw.slice(0, maxResults).map((r) => ({
      title: String((r && r.title) || "").slice(0, 200),
      url: String((r && r.url) || "").slice(0, 500),
      content: String((r && r.content) || "").slice(0, 1200),
      score: typeof (r && r.score) === "number" ? r.score : undefined,
    }));
    return {
      ok: results.length > 0,
      query: q,
      answer: data && data.answer ? String(data.answer).slice(0, 2000) : "",
      results,
      latencyMs,
      error: results.length ? undefined : "无搜索结果",
      refine: refined,
      source: "tavily",
    };
  } catch (e) {
    const msg =
      e && e.name === "AbortError"
        ? "Tavily 超时"
        : String((e && e.message) || e);
    return {
      ok: false,
      query: q,
      results: [],
      latencyMs: Date.now() - started,
      error: msg,
      refine: refined,
      source: "tavily",
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 拼进 system / user 的检索材料（控制长度） */
export function formatWebContext(pack, replyLang, opts) {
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
  }
  lines.push("Query: " + (pack.query || ""));
  pack.results.forEach((r, i) => {
    lines.push(
      "[" +
        (i + 1) +
        "] " +
        (r.title || "(untitled)") +
        "\nURL: " +
        (r.url || "") +
        "\n" +
        (r.content || "")
    );
  });
  const text = lines.join("\n\n");
  return text.length > 9000 ? text.slice(0, 9000) + "\n…" : text;
}
