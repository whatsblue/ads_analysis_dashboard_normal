/**
 * db 通道单测：DB_URL 校验（缺失/协议不支持快速失败不坠库）+ 逐主题执行与窗口渲染
 * + 连接生命周期（正常/异常均 end）+ monthly 直连行提供者（每窗独立建连）。
 * 行映射正确性由 reorc.test.ts（rowsToDataset 闭环）覆盖，此处不重复。
 */
import { describe, expect, it } from 'vitest';
import { addDays } from '@ads/shared';
import { createDbSource, DbConfigError, makeDbRowsProvider, type DbQueryable } from '../sources/db';
import type { Row } from '../sources/reorc/client';
import type { MonthWindow } from '../sources/reorc/monthly';
import { REORC_QUERIES } from '../sources/reorc/queries';
import { beijingYesterday } from '../sources/reorc';

/** fake 连接：记录执行的 SQL（按 REORC_QUERIES 顺序对应主题），可定制每主题返回行 */
function fakeConn(rowsFor?: (topicId: string) => Row[], failAt?: number) {
  const executed: string[] = [];
  let ended = 0;
  const conn: DbQueryable = {
    query: async (sql: string) => {
      executed.push(sql);
      if (failAt !== undefined && executed.length === failAt) throw new Error('query boom');
      const topic = REORC_QUERIES[executed.length - 1];
      return rowsFor?.(topic.id) ?? [];
    },
    end: async () => {
      ended++;
    },
  };
  return { conn, executed, endedCount: () => ended };
}

describe('db 通道 DB_URL 校验', () => {
  it('DB_URL 缺失 → DbConfigError 快速失败（不坠库到 reorc）', async () => {
    const saved = process.env.DB_URL;
    delete process.env.DB_URL;
    try {
      const src = createDbSource();
      await expect(src.fetch()).rejects.toBeInstanceOf(DbConfigError);
      await expect(src.fetch()).rejects.toThrow(/缺少 DB_URL/);
    } finally {
      if (saved !== undefined) process.env.DB_URL = saved;
    }
  });

  it('postgres:// 协议不支持 → DbConfigError 提示 MySQL 协议', async () => {
    const src = createDbSource({ url: 'postgres://ro:pw@host:5432/dw' });
    await expect(src.fetch()).rejects.toThrow(/协议不支持.*MySQL 协议连接串/s);
  });

  it('连接失败包装为 DbConfigError 并提示白名单/端口（真实走 defaultConnect）', async () => {
    // 端口 1 本地立即拒绝连接，不依赖网络
    const src = createDbSource({ url: 'mysql://ro:pw@127.0.0.1:1/dw' });
    await expect(src.fetch()).rejects.toThrow(/DB_URL 连接失败.*白名单/s);
  });
});

describe('db 通道单窗口 fetch', () => {
  it('逐主题执行全部 REORC_QUERIES，窗口=北京昨日往前 windowDays 天，连接正常关闭', async () => {
    const windowDays = 3;
    const end = beijingYesterday();
    const start = addDays(end, -(windowDays - 1));
    const { conn, executed, endedCount } = fakeConn();
    const connectUrls: string[] = [];
    const src = createDbSource({
      url: 'mysql://ro:pw@host:9030/dw',
      windowDays,
      connect: async (url) => {
        connectUrls.push(url);
        return conn;
      },
    });
    const ds = await src.fetch();

    expect(executed).toHaveLength(REORC_QUERIES.length);
    expect(connectUrls).toEqual(['mysql://ro:pw@host:9030/dw']);
    expect(endedCount()).toBe(1);
    // {{START}}/{{END}} 渲染：首主题 meta_channel 的 META_FILTER；gmv 的半开区间
    expect(executed[0]).toContain(`BETWEEN '${start}' AND '${end}'`);
    const gmvIdx = REORC_QUERIES.findIndex((q) => q.id === 'gmv');
    expect(executed[gmvIdx]).toContain(`platform_paid_date >= '${start}'`);
    expect(executed[gmvIdx]).toContain(`DATE_ADD('${end}', INTERVAL 1 DAY)`);
    // rows.ts 复用：空行 → 空 manifest.range 仍取自 ctx 窗口
    expect(ds.manifest.range.min).toBe(start);
    expect(ds.manifest.range.max).toBe(end);
    expect(ds.manifest.scope).toContain('Google×shopify');
  });

  it('查询中途失败：异常向上传播且连接仍被关闭', async () => {
    const { conn, endedCount } = fakeConn(undefined, 1);
    const src = createDbSource({
      url: 'mysql://ro:pw@host:9030/dw',
      connect: async () => conn,
    });
    await expect(src.fetch()).rejects.toThrow('query boom');
    expect(endedCount()).toBe(1);
  });
});

describe('makeDbRowsProvider（monthly 直连行提供者）', () => {
  it('每个自然月窗口独立建连，SQL 渲染取窗口边界', async () => {
    const winA: MonthWindow = { month: '2026-10', start: '2026-10-01', end: '2026-10-31' };
    const winB: MonthWindow = { month: '2026-11', start: '2026-11-01', end: '2026-11-29' };
    const { conn, executed, endedCount } = fakeConn();
    const connectUrls: string[] = [];
    const provider = makeDbRowsProvider({
      url: 'mysql://ro:pw@host:9030/dw',
      connect: async (url) => {
        connectUrls.push(url);
        return conn;
      },
    });

    const rowsA = await provider(winA);
    expect(Object.keys(rowsA)).toHaveLength(REORC_QUERIES.length);
    expect(executed[0]).toContain(`BETWEEN '${winA.start}' AND '${winA.end}'`);

    await provider(winB);
    expect(executed).toHaveLength(REORC_QUERIES.length * 2);
    expect(executed[REORC_QUERIES.length]).toContain(`BETWEEN '${winB.start}' AND '${winB.end}'`);
    expect(connectUrls).toHaveLength(2); // 每窗独立建连
    expect(endedCount()).toBe(2);
  });

  it('无 DB_URL 时 provider 调用即抛 DbConfigError', async () => {
    const saved = process.env.DB_URL;
    delete process.env.DB_URL;
    try {
      const provider = makeDbRowsProvider({ connect: async () => fakeConn().conn });
      await expect(provider({ month: '2026-10', start: '2026-10-01', end: '2026-10-31' })).rejects.toBeInstanceOf(
        DbConfigError,
      );
    } finally {
      if (saved !== undefined) process.env.DB_URL = saved;
    }
  });
});
