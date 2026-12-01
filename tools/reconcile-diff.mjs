// 数据对账：对比两份 frontend/public/data 产物（线上 main 基线 vs 服务器直连产物）。
// 用法：node tools/reconcile-diff.mjs <baselineDir> <candDir>
// 判定：仅基线存在（产物丢失）与未豁免 JSON 差异 → exit 1（FAIL）；
//       仅候选存在（新窗口分片如 months/2026-12.json）与 manifest 时点字段（genAt/range）属预期差异，单列不计 FAIL。
// 基线目录提取：git archive origin/main frontend/public/data | tar -x -C <baselineDir>
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const [baseDir, candDir] = process.argv.slice(2);
if (!baseDir || !candDir) {
  console.error('用法：node tools/reconcile-diff.mjs <baselineDir> <candDir>');
  process.exit(2);
}

const listJson = (dir) => {
  const out = [];
  for (const p of readdirSync(dir, { recursive: true })) {
    const full = join(dir, p);
    if (statSync(full).isFile() && String(p).endsWith('.json')) out.push(String(p).replaceAll('\\', '/'));
  }
  return out.sort();
};

const baseFiles = new Set(listJson(baseDir));
const candFiles = new Set(listJson(candDir));
const common = [...baseFiles].filter((f) => candFiles.has(f));
const baseOnly = [...baseFiles].filter((f) => !candFiles.has(f));
const candOnly = [...candFiles].filter((f) => !baseFiles.has(f));

const SAMPLE_LIMIT = 20;
const valBrief = (v) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s === undefined ? 'undefined' : s.length > 120 ? `${s.slice(0, 117)}...` : s;
};

// 深比较，返回差异点计数；样例推入 samples（最多 SAMPLE_LIMIT 条）
function deepDiff(a, b, path, samples) {
  if (a === b) return 0;
  // 数值容差：两边浮点累加路径/序列化差异（如 81373.46999999999 vs 81373.47）视为一致；
  // 真实数据漂移（如订单数差 3、金额差 375）仍会被检出
  if (typeof a === 'number' && typeof b === 'number' &&
      Math.abs(a - b) <= 1e-6 + 1e-9 * Math.max(Math.abs(a), Math.abs(b))) return 0;
  if (Array.isArray(a) && Array.isArray(b)) {
    // 集合语义数组（SQL 无 ORDER BY，输出序不稳定，顺序无业务含义）：排序后逐位比较。
    // adList=[广告名,类型,编号] 按名查询；combos=[type,brand] 枚举对。其余数组（如 cell 七元组）顺序敏感，逐位比较。
    if (path === 'dims-ads.json.adList' || path === 'dims.json.combos') {
      const sa = a.map((x) => JSON.stringify(x)).sort();
      const sb = b.map((x) => JSON.stringify(x)).sort();
      let n = Math.abs(sa.length - sb.length);
      if (sa.length !== sb.length && samples.length < SAMPLE_LIMIT)
        samples.push(`${path}: 集合长度 ${a.length} → ${b.length}`);
      const len = Math.min(sa.length, sb.length);
      for (let i = 0; i < len; i++) n += deepDiff(sa[i], sb[i], `${path}[${i}]`, samples);
      return n;
    }
    let n = Math.abs(a.length - b.length);
    if (a.length !== b.length && samples.length < SAMPLE_LIMIT)
      samples.push(`${path}: 数组长度 ${a.length} → ${b.length}`);
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) n += deepDiff(a[i], b[i], `${path}[${i}]`, samples);
    return n;
  }
  const aObj = !!a && typeof a === 'object';
  const bObj = !!b && typeof b === 'object';
  if (aObj && bObj) {
    let n = 0;
    const ak = new Set(Object.keys(a));
    const bk = new Set(Object.keys(b));
    const onlyA = [...ak].filter((k) => !bk.has(k));
    const onlyB = [...bk].filter((k) => !ak.has(k));
    if (onlyA.length && samples.length < SAMPLE_LIMIT)
      samples.push(`${path}: 仅基线 keys=${onlyA.length} 样例 ${valBrief(onlyA[0])}`);
    if (onlyB.length && samples.length < SAMPLE_LIMIT)
      samples.push(`${path}: 仅候选 keys=${onlyB.length} 样例 ${valBrief(onlyB[0])}`);
    n += onlyA.length + onlyB.length;
    for (const k of ak) if (bk.has(k)) n += deepDiff(a[k], b[k], `${path}.${k}`, samples);
    return n;
  }
  if (samples.length < SAMPLE_LIMIT) samples.push(`${path}: ${valBrief(a)} → ${valBrief(b)}`);
  return 1;
}

// manifest 豁免：genAt（生成时间）/range（跑数时点窗口）为时点差异；months 数组差异单列提示
function diffManifest(a, b) {
  let n = 0;
  const samples = [];
  for (const k of ['v', 'scope']) n += deepDiff(a[k], b[k], `manifest.${k}`, samples);
  for (const s of samples) console.log(`    ${s}`);
  const aM = new Set(a.months);
  const bM = new Set(b.months);
  const added = [...bM].filter((m) => !aM.has(m));
  const removed = [...aM].filter((m) => !bM.has(m));
  if (added.length) console.log(`    [manifest] 新增月份分片: ${added.join(', ')}（预期：新窗口）`);
  if (removed.length) {
    console.log(`    [manifest] 丢失月份分片: ${removed.join(', ')}`);
    n += removed.length;
  }
  return n;
}

let exit = 0;
console.log(`对账：baseline=${baseDir}  candidate=${candDir}`);
console.log(`文件集：共同 ${common.length} / 仅基线 ${baseOnly.length} / 仅候选 ${candOnly.length}`);

if (baseOnly.length) {
  exit = 1;
  console.log(`\n[FAIL] 仅基线存在（产物丢失）: ${baseOnly.join(', ')}`);
}
if (candOnly.length) console.log(`\n[预期] 仅候选存在（新窗口分片）: ${candOnly.join(', ')}`);

let identical = 0;
let diffFiles = 0;
for (const f of common) {
  const ab = readFileSync(join(baseDir, f));
  const cb = readFileSync(join(candDir, f));
  if (ab.equals(cb)) {
    identical++;
    continue;
  }
  const samples = [];
  let n;
  if (f === 'manifest.json') {
    console.log(`\n[manifest] ${f}（时点字段已豁免，核对 months/v/scope）:`);
    n = diffManifest(JSON.parse(ab), JSON.parse(cb));
  } else {
    n = deepDiff(JSON.parse(ab), JSON.parse(cb), f, samples);
    console.log(`\n[DIFF] ${f}: 差异点 ${n} 个`);
    for (const s of samples.slice(0, SAMPLE_LIMIT)) console.log(`    ${s}`);
    if (n > SAMPLE_LIMIT) console.log('    …（超出样例上限，仅展示前 20 条）');
  }
  if (n === 0) {
    console.log('    → JSON 语义一致（字节差异仅为时点/格式）');
    identical++;
    continue;
  }
  diffFiles++;
  exit = 1;
}

console.log(`\n汇总：逐位/语义一致 ${identical} / 差异 ${diffFiles} / 仅基线 ${baseOnly.length} / 仅候选 ${candOnly.length}`);
console.log(exit === 0 ? '对账 PASS：直连产物与线上 main 语义一致（时点字段除外）' : '对账 FAIL：存在未解释差异，逐项定性后再合 main');
process.exit(exit);
