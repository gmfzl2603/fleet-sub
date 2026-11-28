// 面板数据接口：GET /stats-data?k=<STATS_KEY>
// 返回每用户（x/y/z/shared，另有 unknown 兜底）的今日总量、最近一个 5 分钟桶
// 的字节数与速率换算、近 30 天每日总量，以及每节点今日量。时间口径 UTC+8。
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
  const nodes = {};

  await Promise.all(
    [...nodeSet].map(async (node) => {
      nodes[node] = { todayUp: 0, todayDown: 0 };
      for (const date of dates) {
        const day = await store.get(`${node}/${date}`, { type: 'json' });
        if (!day) continue;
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
            if (date === today) {
              nodes[node].todayUp += up;
              nodes[node].todayDown += down;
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
    })
  );

  for (const g of GROUPS) {
    const t = dailyByGroupDate[g][today];
    users[g].todayUp = t ? t.up : 0;
    users[g].todayDown = t ? t.down : 0;
    users[g].daily = users[g].daily.map((d) => ({ date: d.date, up: d.up, down: d.down, total: d.up + d.down }));
  }
  if (users.unknown.todayUp + users.unknown.todayDown === 0 && !users.unknown.lastBucket) {
    delete users.unknown;
  }

  const nodeList = Object.entries(nodes)
    .map(([node, v]) => ({ node, up: v.todayUp, down: v.todayDown, total: v.todayUp + v.todayDown }))
    .sort((a, b) => b.total - a.total);

  return new Response(
    JSON.stringify({
      ok: true,
      generatedAt: nowTs,
      timezone: 'UTC+8',
      today,
      users,
      nodes: nodeList,
    }),
    { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
  );
};

export const config = { path: '/stats-data' };
