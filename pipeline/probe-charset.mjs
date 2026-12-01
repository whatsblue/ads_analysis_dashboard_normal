// charset 字节级探针：定位 emoji 乱码层级——存储层 vs 会话层。
// 用法：pnpm --filter pipeline probe:charset   （需先 export DB_URL）
// 判定（HEX 为服务端函数，直接暴露 Doris 存储字节，不受客户端编码影响）：
//   HEX 以 3f 开头 → 存储层已存问号（上游同步进数仓时损坏），查询层无解，需数仓侧修同步字符集；
//   HEX 以 f0 开头（4 字节 UTF-8）→ 数据完好；再对比 SET NAMES 前后会话变量差异定位会话层。
// 样例取对账输出中的三个乱码名：🇸🇦/📹 开头的 campaign、📈 开头的广告。
import mysql from 'mysql2/promise';

const url = process.env.DB_URL;
if (!url) throw new Error('缺少 DB_URL 环境变量');
console.log('[charset-probe] 连接 endpoint:', url.replace(/\/\/[^@]+@/, '//***@'));

/** 非 ASCII 转 \u 转义输出：emoji 与 ? 在纯 ASCII 终端里也能读出真实字符 */
const esc = (s) => JSON.stringify(String(s ?? '')).replace(/[^\x20-\x7E]/g, (c) => {
  const cp = c.codePointAt(0);
  return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`;
});

const camSql = `SELECT dt, campaign_id, campaign_name, HEX(campaign_name) AS hx
FROM data_warehouse_prod.ads_marketing_campaign_daily
WHERE campaign_id IN ('120249747488560328', '120249774819310328') AND campaign_name IS NOT NULL
ORDER BY dt LIMIT 4`;
const adSql = `SELECT dt, ad_name, HEX(ad_name) AS hx
FROM data_warehouse_prod.ads_marketing_creative_by_ad_daily
WHERE ad_name LIKE '%20261015%PIC%' AND dt >= '2026-10-15' AND dt <= '2026-10-22'
ORDER BY dt LIMIT 1`;

const run = async (label, withSetNames) => {
  console.log(`\n===== 连接${label}（${withSetNames ? 'SET NAMES utf8mb4 已执行' : '默认会话'}）=====`);
  const conn = await mysql.createConnection(url);
  try {
    if (withSetNames) await conn.query('SET NAMES utf8mb4');
    try {
      const [vars] = await conn.query("SHOW VARIABLES LIKE 'character_set\\_%'");
      for (const v of vars) console.log(`  ${v.Variable_name} = ${v.Value}`);
    } catch (e) {
      console.log(`  SHOW VARIABLES 不可用: ${e.message.slice(0, 80)}`);
    }
    for (const [tag, sql, nameCol] of [['campaign 表', camSql, 'campaign_name'], ['creative 表', adSql, 'ad_name']]) {
      const [rows] = await conn.query(sql);
      console.log(`  [${tag}] ${rows.length} 行`);
      for (const r of rows) {
        const hx = String(r.hx ?? '').toLowerCase();
        const verdict = hx.startsWith('3f') ? '  ← 存储层已是问号'
          : hx.startsWith('f0') ? '  ← 数据完好（4 字节 UTF-8）'
          : '';
        console.log(`    dt=${r.dt} name=${esc(r[nameCol])}`);
        console.log(`      HEX[0..120]=${hx.slice(0, 120)}${hx.length > 120 ? `…(共${hx.length}字符)` : ''}${verdict}`);
      }
    }
  } finally {
    await conn.end().catch(() => {});
  }
};

await run('A', true);
await run('B', false);

console.log('\n[charset-probe] 判定分支：');
console.log('  两连接 HEX 都以 3f 开头 → 数据在数仓存储层已损坏（上游同步字符集问题），需数仓管理员处理，管线查询层无解');
console.log('  A=f0 开头 / B=3f 开头 → SET NAMES 生效且数据完好 → 管线上次跑的是旧代码，确认 git log 后重跑管线');
console.log('  两连接 HEX 都以 f0 开头 → 数据与会话均正常，乱码在管线后续环节，贴回输出继续排查');
