// 面板数据接口：GET /stats-data?k=<STATS_KEY>
// 返回每用户（x/y/z/shared，另有 unknown 兜底）的今日总量、最近一个 5 分钟桶
// 的字节数与速率换算、近 30 天每日总量，以及每节点今日量。时间口径 UTC+8。
// 图表扩展（只增不改）：每用户另带今日分时数组 todayHours / todayHoursUp /
// todayHoursDown（长度 24，UTC+8 小时）与今日 5 分钟桶序列 todayBuckets。
// 逐日下钻（只增不改）：每用户另带 hoursByDay——{ 'YYYY-MM-DD': { total, up,
// down } }，近 30 天内逐日 24 小时数组，只含当日有非零数据的日期；日期与小时
// 均按桶 ts 换算 UTC+8，不只信 day key 的日期字符串。
// 目的地统计（协议 v2，只增不改）：每用户另带 domainsToday——今日跨节点合并的
// [{ host, up, down, conns }]（按 down 降序，最多 50 条）与 domainsByDay——
// { 'YYYY-MM-DD': [{ host, up, down, conns }] }（近 30 天、只含有数据的日期、
// 每日最多 30 条）。数据源是收集端落库的 <node>/<日期>/flows 键；归属日期按
// 桶 ts 换算 UTC+8，与 hoursByDay 同口径。粒度只到域名/IP，看不到完整网址。
// 顶层另带 topDomains——今日全舰队（不分用户）热门站点榜：
// [{ host, up, down, conns, users }]（按 down 降序，最多 20 条；users 为
// x/y/z/shared 中有该域名流量的用户组个数）。
import { getStore } from '@netlify/blobs';
import { userOf } from './usermap.mjs';

const BUCKET_SEC = 300;
const DAYS = 30;
const GROUPS = ['x', 'y', 'z', 'shared', 'unknown'];

function dateOf(ts) {
  const d = new Date((ts + 8 * 3600) * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

async function listAllKeys(store) {
  const keys = [];
  let cursor;
  do {
    const res = await store.list({ cursor });
    for (const b of res.blobs) keys.push(b.key);
    cursor = res.cursor;
  } while (cursor);
  return keys;
}

export default async (req) => {
  const key = new URL(req.url).searchParams.get('k') || '';
  const want = process.env.STATS_KEY;
  if (!want) {
    return new Response(JSON.stringify({ ok: false, error: 'server STATS_KEY not set' }), { status: 500 });
  }
  if (key !== want) {
    return new Response(JSON.stringify({ ok: false, error: 'forbidden' }), { status: 403 });
  }

  const store = getStore({ name: 'fleet-stats', consistency: 'strong' });
  const nowTs = Math.floor(Date.now() / 1000);
  const dates = [];
  for (let i = 0; i < DAYS; i++) dates.push(dateOf(nowTs - i * 24 * 3600));
  const dateSet = new Set(dates);
  const today = dates[0];

  // 找出近 30 天内出现过的节点
  const allKeys = await listAllKeys(store);
  const nodeSet = new Set();
  for (const k of allKeys) {
    const slash = k.lastIndexOf('/');
    if (slash < 0) continue;
    const node = k.slice(0, slash);
    const date = k.slice(slash + 1);
    if (!node.startsWith('seen') && dateSet.has(date)) nodeSet.add(node);
  }

  const users = {};
  for (const g of GROUPS) {
    users[g] = {
      todayUp: 0,
      todayDown: 0,
      lastBucket: null, // { ts, up, down, rateBps }
      daily: dates.map((d) => ({ date: d, up: 0, down: 0 })),
    };
  }
  const dailyByGroupDate = {};
  for (const g of GROUPS) {
    dailyByGroupDate[g] = {};
    for (const d of dates) dailyByGroupDate[g][d] = users[g].daily.find((x) => x.date === d);
  }
  // 今日分时（UTC+8 小时）与今日 5 分钟桶序列的累加器，按用户分组、跨节点合并
  const hourAcc = {};
  const bucketAcc = {};
  // 逐日逐时累加器：group -> Map<'YYYY-MM-DD', { up: [24], down: [24] }>
  const hoursAcc = {};
  // 目的地累加器：group -> Map(host -> [up, down, conns])（今日）
  //               group -> Map<'YYYY-MM-DD', Map(host -> [up, down, conns])>（逐日）
  const domTodayAcc = {};
  const domDayAcc = {};
  for (const g of GROUPS) {
    hourAcc[g] = { up: new Array(24).fill(0), down: new Array(24).fill(0) };
    bucketAcc[g] = new Map(); // ts -> { ts, up, down }
    hoursAcc[g] = new Map();
    domTodayAcc[g] = new Map();
    domDayAcc[g] = new Map();
  }
  const nodes = {};

  await Promise.all(
    [...nodeSet].map(async (node) => {
      nodes[node] = { todayUp: 0, todayDown: 0 };
      for (const date of dates) {
        const day = await store.get(`${node}/${date}`, { type: 'json' });
        if (day) {
        for (const [bucketTs, perUuid] of Object.entries(day)) {
          const tsNum = Number(bucketTs);
          for (const [uuid, pair] of Object.entries(perUuid)) {
            const up = pair[0] || 0;
            const down = pair[1] || 0;
            const g = userOf(uuid);
            const cell = dailyByGroupDate[g] && dailyByGroupDate[g][date];
            if (cell) {
              cell.up += up;
              cell.down += down;
            }
            // 逐日逐时归属：日期与小时都按桶 ts 换算 UTC+8（与 todayHours 同口径），
            // 不只信 day key 的日期串；超出近 30 天范围的桶不收
            const tsDate = dateOf(tsNum);
            if (dateSet.has(tsDate)) {
              const hr = Math.floor(((tsNum + 8 * 3600) % 86400) / 3600);
              let dayAcc = hoursAcc[g].get(tsDate);
              if (!dayAcc) {
                dayAcc = { up: new Array(24).fill(0), down: new Array(24).fill(0) };
                hoursAcc[g].set(tsDate, dayAcc);
              }
              dayAcc.up[hr] += up;
              dayAcc.down[hr] += down;
            }
            if (date === today) {
              nodes[node].todayUp += up;
              nodes[node].todayDown += down;
              // 小时归属按桶 ts 本身换算 UTC+8，不用 day key 的日期字符串推算，
              // 避免 UTC 日界与 UTC+8 日界不一致时错位
              const hour = Math.floor(((tsNum + 8 * 3600) % 86400) / 3600);
              hourAcc[g].up[hour] += up;
              hourAcc[g].down[hour] += down;
              let bk = bucketAcc[g].get(tsNum);
              if (!bk) {
                bk = { ts: tsNum, up: 0, down: 0 };
                bucketAcc[g].set(tsNum, bk);
              }
              bk.up += up;
              bk.down += down;
              const lb = users[g].lastBucket;
              if (!lb || tsNum > lb.ts) {
                users[g].lastBucket = { ts: tsNum, up, down, rateBps: (up + down) / BUCKET_SEC };
              } else if (tsNum === lb.ts) {
                lb.up += up;
                lb.down += down;
                lb.rateBps = (lb.up + lb.down) / BUCKET_SEC;
              }
            }
          }
        }
        }
        // 目的地明细（v2）：<node>/<date>/flows，结构
        // { bucketTs: { uuid: { host: [up, down, conns] } } }。
        // 归属日期按桶 ts 换算 UTC+8（与 hoursByDay 同口径）。
        const fday = await store.get(`${node}/${date}/flows`, { type: 'json' });
        if (fday) {
          for (const [bucketTs, perUuid] of Object.entries(fday)) {
            const tsDate = dateOf(Number(bucketTs));
            if (!dateSet.has(tsDate)) continue;
            for (const [uuid, perHost] of Object.entries(perUuid)) {
              const g = userOf(uuid);
              let dayMap = domDayAcc[g].get(tsDate);
              if (!dayMap) {
                dayMap = new Map();
                domDayAcc[g].set(tsDate, dayMap);
              }
              const todayMap = tsDate === today ? domTodayAcc[g] : null;
              for (const [host, v] of Object.entries(perHost)) {
                const fu = v[0] || 0;
                const fd = v[1] || 0;
                const fc = v[2] || 0;
                const cur = dayMap.get(host) || [0, 0, 0];
                cur[0] += fu;
                cur[1] += fd;
                cur[2] += fc;
                dayMap.set(host, cur);
                if (todayMap) {
                  const tc = todayMap.get(host) || [0, 0, 0];
                  tc[0] += fu;
                  tc[1] += fd;
                  tc[2] += fc;
                  todayMap.set(host, tc);
                }
              }
            }
          }
        }
      }
    })
  );

  for (const g of GROUPS) {
    const t = dailyByGroupDate[g][today];
    users[g].todayUp = t ? t.up : 0;
    users[g].todayDown = t ? t.down : 0;
    users[g].daily = users[g].daily.map((d) => ({ date: d.date, up: d.up, down: d.down, total: d.up + d.down }));
    users[g].todayHoursUp = hourAcc[g].up;
    users[g].todayHoursDown = hourAcc[g].down;
    users[g].todayHours = hourAcc[g].up.map((v, i) => v + hourAcc[g].down[i]);
    users[g].todayBuckets = [...bucketAcc[g].values()].sort((a, b) => a.ts - b.ts);
    // 逐日逐时：只输出当日有非零数据的日期，省体积
    const hbd = {};
    for (const [d, acc] of hoursAcc[g]) {
      const total = acc.up.map((v, i) => v + acc.down[i]);
      if (total.some((v) => v > 0)) hbd[d] = { total, up: acc.up, down: acc.down };
    }
    users[g].hoursByDay = hbd;
    // 目的地：按 down 降序（并列看 up），今日最多 50 条、逐日最多 30 条
    const shapeDomains = (map, limit) =>
      [...map.entries()]
        .map(([host, v]) => ({ host, up: v[0], down: v[1], conns: v[2] }))
        .sort((a, b) => b.down - a.down || b.up - a.up)
        .slice(0, limit);
    users[g].domainsToday = shapeDomains(domTodayAcc[g], 50);
    const dbd = {};
    for (const [d, m] of domDayAcc[g]) {
      const list = shapeDomains(m, 30);
      if (list.length) dbd[d] = list;
    }
    users[g].domainsByDay = dbd;
  }
  if (users.unknown.todayUp + users.unknown.todayDown === 0 && !users.unknown.lastBucket) {
    delete users.unknown;
  }

  const nodeList = Object.entries(nodes)
    .map(([node, v]) => ({ node, up: v.todayUp, down: v.todayDown, total: v.todayUp + v.todayDown }))
    .sort((a, b) => b.total - a.total);

  // 全舰队热门站点榜（今日，不分用户合并）：字节跨所有用户组合并，
  // users 只数 x/y/z/shared 四组里有该域名流量的组数。
  const fleetDom = new Map(); // host -> { up, down, conns, groups: Set }
  for (const g of GROUPS) {
    for (const [host, v] of domTodayAcc[g]) {
      let e = fleetDom.get(host);
      if (!e) {
        e = { up: 0, down: 0, conns: 0, groups: new Set() };
        fleetDom.set(host, e);
      }
      e.up += v[0];
      e.down += v[1];
      e.conns += v[2];
      if (g !== 'unknown' && v[0] + v[1] > 0) e.groups.add(g);
    }
  }
  const topDomains = [...fleetDom.entries()]
    .map(([host, e]) => ({ host, up: e.up, down: e.down, conns: e.conns, users: e.groups.size }))
    .sort((a, b) => b.down - a.down || b.up - a.up)
    .slice(0, 20);

  return new Response(
    JSON.stringify({
      ok: true,
      generatedAt: nowTs,
      timezone: 'UTC+8',
      today,
      users,
      nodes: nodeList,
      topDomains,
    }),
    { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
  );
};

export const config = { path: '/stats-data' };
