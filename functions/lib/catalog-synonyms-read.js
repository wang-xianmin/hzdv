/**
 * 目录同义词只读加载（公开 API 用，不跑 ensure / DDL）。
 */
import { CATALOG_KIND_KEYS } from "./catalog-query-intent.js";

const DEFAULT_ROWS = [
  {
    canonical: "product",
    aliases: ["产品", "单品", "设备", "阀门", "仪表", "模块", "配件", "货品"],
  },
  {
    canonical: "solution",
    aliases: [
      "方案",
      "系统集成",
      "成套",
      "产线",
      "装配线",
      "集成系统",
      "交钥匙",
    ],
  },
  {
    canonical: "case",
    aliases: ["案例", "例子", "实例", "应用案例", "成功案例", "项目案例", "样板"],
  },
  {
    canonical: "service",
    aliases: [
      "服务",
      "售后",
      "质保",
      "保修",
      "维修",
      "培训",
      "安装调试",
      "技术支持",
      "售后服务",
      "客户服务",
    ],
  },
];

const LABEL_ZH = {
  product: "产品",
  solution: "方案",
  case: "案例",
  service: "服务",
};

function parseAliases(raw) {
  try {
    const a = JSON.parse(String(raw || "[]"));
    if (!Array.isArray(a)) return [];
    return a
      .map((x) => String(x || "").trim())
      .filter(Boolean)
      .filter((v, i, arr) => arr.indexOf(v) === i);
  } catch (e) {
    return [];
  }
}

/** 内置同义词（表缺失或查询失败时回退） */
export function builtInCatalogSynonymMap() {
  const map = { product: [], solution: [], case: [], service: [] };
  for (const row of DEFAULT_ROWS) {
    const label = LABEL_ZH[row.canonical] || "";
    const set = new Set([label, ...(row.aliases || [])].filter(Boolean));
    map[row.canonical] = Array.from(set);
  }
  return map;
}

/** SELECT only；无 ensure */
export async function readCatalogSynonymMap(d1) {
  const rs = await d1
    .prepare(
      `SELECT canonical, aliases_json FROM catalog_synonyms
       ORDER BY CASE canonical
         WHEN 'product' THEN 1
         WHEN 'solution' THEN 2
         WHEN 'case' THEN 3
         WHEN 'service' THEN 4
         ELSE 9 END`
    )
    .all();
  const rows = ((rs && rs.results) || []).map((r) => ({
    canonical: String(r.canonical),
    aliases: parseAliases(r.aliases_json),
  }));
  const by = {};
  rows.forEach((r) => {
    by[r.canonical] = r;
  });
  const map = { product: [], solution: [], case: [], service: [] };
  for (const c of CATALOG_KIND_KEYS) {
    const r = by[c];
    const def = DEFAULT_ROWS.find((d) => d.canonical === c);
    const aliases = (r && r.aliases) || (def && def.aliases) || [];
    const label = LABEL_ZH[c] || "";
    const set = new Set([label, ...aliases].filter(Boolean));
    map[c] = Array.from(set);
  }
  return map;
}