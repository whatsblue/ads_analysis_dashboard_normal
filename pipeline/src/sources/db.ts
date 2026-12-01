/**
 * db 通道：数仓直连适配器——ReOrc 平台接口不可用/受限时的直连通道（feat/direct-db）。
 *
 * 与 reorc 通道的关系：口径 SQL 与 queries.ts 模板同源（逐主题原样执行），行映射层
 * rows.ts 完全复用；仅传输层不同（MySQL 协议直查 vs 平台 sql-query API）。
 * 平台接口的三重限制（单页 5000 行钳制/禁末尾 ORDER BY/offset 翻页丢行）在直连下
 * 天然消失——单条 SQL 一次取全，无需 queryWindow 二分。
 *
 * 环境变量：
 *   DB_URL          数仓只读连接串（mysql://ro_user:***@host:9030/dw?sslMode=REQUIRED；
 *                   SelectDB/Doris 的 MySQL 协议查询端口通常为 9030）
 *   DB_WINDOW_DAYS  滚动重算窗口天数（默认 10，end=北京昨日；与 reorc 通道一致）
 *
 * 不坠库原则：DB_URL 缺失/协议不支持/连接失败均快速抛 DbConfigError，
 * 绝不静默回退 reorc 通道——--source=db 即明确要求直连。
 */
import { addDays } from '@ads/shared';
import mysql from 'mysql2/promise';
import { REORC_SCOPE, beijingYesterday } from './reorc';
import type { Row } from './reorc/client';
import type { MonthWindow } from './reorc/monthly';
import { REORC_QUERIES } from './reorc/queries';
import { rowsToDataset, type RowsByTopic } from './reorc/rows';
import type { RawDataset, Source } from './types';

export const DB_WINDOW_DAYS_DEFAULT = 10;

export class DbConfigError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'DbConfigError';
  }
}

/** 最小查询接口：mysql2 Connection 的结构子集（单测注入 fake，不必启动真实连接） */
export interface DbQueryable {
  query(sql: string): Promise<Row[]>;
  end(): Promise<void>;
}

export interface DbSourceOptions {
  /** 覆盖 DB_URL 环境变量（测试/多目标场景） */
  url?: string;
  windowDays?: number;
  /** 连接工厂（默认 mysql2；测试注入 fake） */
  connect?: (url: string) => Promise<DbQueryable>;
  log?: (msg: string) => void;
}

const defaultConnect = async (url: string): Promise<DbQueryable> => {
  let conn: mysql.Connection;
  try {
    // dateStrings: DATE/DATETIME 返回原始字符串（如 '2026-11-15'），不转 JS Date——
    // 默认 Date 对象会按连接时区化（UTC+8 机器上 '2026-11-15' → '2026-11-14T16:00:00Z'），
    // 且 rows.ts dateStr 只认 YYYY-MM-DD 前缀；同时与平台 sql-query API 返回格式一致（对账逐位一致的前提）。
    // emoji 乱码根因（probe:charset 字节级实证 2026-12-01）：Doris 列元数据声明 utf8mb3，但广告/系列名
    // 实际存储 4 字节 UTF-8（emoji，HEX=f09f87b8…存储完好）——mysql2 按「列声明 charset」选行解码器
    //（iconv utf8mb3，3 字节版），4 字节序列解码失败被替换成 U+FFFD（对账输出中的 ????）。
    // 会话层/握手层修复均无效（SET NAMES 与 charset 宣告实测三轮不改变列解码器选择），
    // typeCast 对字符串列显式传 'utf8' 走 Node 原生 utf8Slice（完整 4 字节）；NULL 由 mysql2 内建返回 null，
    // 日期/数字列走 next() 保留 dateStrings 与默认数值转换。
    conn = await mysql.createConnection({
      uri: url,
      dateStrings: true,
      typeCast: (field, next) =>
        ['VAR_STRING', 'VARCHAR', 'STRING', 'CHAR', 'TEXT'].includes(field.type)
          ? field.string('utf8')
          : next(),
      // 握手/会话层同步宣告 utf8mb4（防御性：与列解码器选择无关，保持三处字符集一致）
      charset: 'UTF8MB4_GENERAL_CI',
    });
    await conn.query('SET NAMES utf8mb4');
  } catch (err) {
    throw new DbConfigError(
      `DB_URL 连接失败：${err instanceof Error ? err.message : String(err)}。` +
        '请检查查询地址/端口（SelectDB MySQL 协议通常 9030）、出口 IP 白名单与只读账号。',
    );
  }
  return {
    query: async (sql: string) => {
      const [rows] = await conn.query(sql);
      return rows as Row[];
    },
    end: async () => {
      await conn.end();
    },
  };
};

/** DB_URL 解析与校验（缺失/协议不支持均快速失败，提示可行动的修复路径） */
function resolveUrl(override?: string): string {
  const url = override ?? process.env.DB_URL;
  if (!url) {
    throw new DbConfigError(
      '缺少 DB_URL。db 通道需要数仓只读连接串（mysql://）；' +
        '若使用 ReOrc 平台通道请改用 --source=reorc（REORC_TOKEN）。',
    );
  }
  if (!url.startsWith('mysql')) {
    const kind = url.startsWith('postgres') ? 'postgres' : '未知协议';
    throw new DbConfigError(
      `DB_URL 协议不支持（${kind}）。数仓为 SelectDB/Doris，请使用 MySQL 协议连接串 mysql://...。`,
    );
  }
  return url;
}

/** 逐主题执行 REORC_QUERIES（口径 SQL 原样，{{START}}/{{END}} 已在 topic.sql() 内渲染） */
async function runQueries(
  conn: DbQueryable,
  start: string,
  end: string,
  log: (msg: string) => void,
): Promise<RowsByTopic> {
  const rows: RowsByTopic = {};
  for (const topic of REORC_QUERIES) {
    const sql = topic.sql({ start, end });
    const result = await conn.query(sql);
    rows[topic.id] = result;
    log(`主题 ${topic.id}：${result.length} 行`);
  }
  return rows;
}

async function withConnection<T>(
  connect: (url: string) => Promise<DbQueryable>,
  url: string,
  fn: (conn: DbQueryable) => Promise<T>,
): Promise<T> {
  const conn = await connect(url);
  try {
    return await fn(conn);
  } finally {
    // 连接善后不掩盖业务异常（end 失败仅吞掉，不影响主流程错误传播）
    await conn.end().catch(() => {});
  }
}

/** 单窗口拉取（--source=db）：滚动重算窗口 = 北京昨日往前 windowDays 天 */
export function createDbSource(opts: DbSourceOptions = {}): Source {
  const log = opts.log ?? ((msg: string) => console.log(`[pipeline][db] ${msg}`));
  const connect = opts.connect ?? defaultConnect;
  return {
    kind: 'db',
    async fetch(): Promise<RawDataset> {
      const url = resolveUrl(opts.url);
      const windowDays = opts.windowDays ?? (Number(process.env.DB_WINDOW_DAYS) || DB_WINDOW_DAYS_DEFAULT);
      const end = beijingYesterday();
      const start = addDays(end, -(windowDays - 1));
      log(`滚动窗口：${start} ~ ${end}（${windowDays} 天）`);
      const rows = await withConnection(connect, url, (conn) => runQueries(conn, start, end, log));
      return rowsToDataset(rows, {
        genAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
        start,
        end,
        scope: REORC_SCOPE,
      });
    },
  };
}

/**
 * monthly 模式直连行提供者：对每个自然月窗口独立建连，执行全部主题 SQL。
 *
 * 形态与 openapi 的 makeMonthlyRowsProvider 对齐（fetchMonthly 的 rowsByTopic 形态）；
 * 每月独立建连：单月连接意外断开不污染后续月份，月度分片数（近窗 2 月）下开销可忽略。
 */
export function makeDbRowsProvider(
  opts: DbSourceOptions = {},
): (win: MonthWindow) => Promise<RowsByTopic> {
  const log = opts.log ?? ((msg: string) => console.log(`[pipeline][db] ${msg}`));
  const connect = opts.connect ?? defaultConnect;
  return async (win: MonthWindow) => {
    const url = resolveUrl(opts.url);
    return withConnection(connect, url, (conn) => runQueries(conn, win.start, win.end, log));
  };
}
