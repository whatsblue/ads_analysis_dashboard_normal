// 直连探针（诊断工具）：SELECT 1 → 表可见性 → 核心表昨日行数。
// 用法：pnpm --filter pipeline probe:db   （需先 export DB_URL）
// 密码安全：DB_URL 只来自环境变量/环境文件，任何日志输出都会脱敏。
import mysql from 'mysql2/promise';

const url = process.env.DB_URL;
if (!url) throw new Error('缺少 DB_URL 环境变量');
console.log('[probe] 连接 endpoint:', url.replace(/\/\/[^@]+@/, '//***@'));

// 北京昨日（T-1），不依赖本机时区
const beijingToday = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
const yesterday = new Date(Date.parse(`${beijingToday}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

const conn = await mysql.createConnection(url);
console.log('[probe] 连接成功');

const [ok] = await conn.query('SELECT 1 AS ok');
console.log('[probe] SELECT 1:', JSON.stringify(ok));

const [tables] = await conn.query(`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = 'data_warehouse_prod'`);
console.log('[probe] data_warehouse_prod 表总数:', tables[0].n);

// 取数核心表逐张可见性 + 昨日数据量。ads_* 用 dt 分区列等值过滤；
// ods_eccang_order 无 dt 列（platform_paid_date 为 datetime），按 gmv 主题 SQL 口径用半开区间。
const coreTables = [
  { t: 'ads_marketing_channel_daily' },
  { t: 'ads_marketing_campaign_daily' },
  { t: 'ads_marketing_country_daily' },
  { t: 'ads_marketing_age_daily' },
  { t: 'ads_marketing_spu_daily' },
  { t: 'ads_marketing_creative_by_ad_daily' },
  { t: 'ads_google_deep_dive_daily' },
  { t: 'ods_eccang_order', where: `platform_paid_date >= '${yesterday}' AND platform_paid_date < DATE_ADD('${yesterday}', INTERVAL 1 DAY)` },
  { t: 'ods_edm_ads_shopify_marketing_attribution_daily' },
];
let missing = 0;
for (const { t, where } of coreTables) {
  try {
    const [r] = await conn.query(`SELECT COUNT(*) AS n FROM data_warehouse_prod.${t} WHERE ${where ?? `dt = '${yesterday}'`}`);
    console.log(`[probe] ${t} ${yesterday} 行数: ${r[0].n}`);
  } catch (e) {
    missing++;
    console.log(`[probe] ${t} 不可见: ${e.message.slice(0, 120)}`);
  }
}
// belle_oversea 维表（无 dt 列，COUNT 总量）
try {
  const [r] = await conn.query('SELECT COUNT(*) AS n FROM belle_oversea.dim_facebook_ad_info_mapping_current');
  console.log(`[probe] belle_oversea.dim_facebook_ad_info_mapping_current 总行数: ${r[0].n}`);
} catch (e) {
  missing++;
  console.log(`[probe] belle_oversea.dim_facebook_ad_info_mapping_current 不可见: ${e.message.slice(0, 120)}`);
}

await conn.end();
console.log(missing === 0 ? '[probe] 全部通过' : `[probe] ${missing} 张表不可见（检查账号授权/表名）`);
