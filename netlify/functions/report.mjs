// 流量收集接口：节点每 5 分钟 POST 一次本桶增量。
// 协议（详见 README-DEPLOY.md）：
//   POST /report
//   Header: x-report-token: <REPORT_TOKEN>
//   Body:   { node, ts, boot, seq, buckets: [{ uuid, up, down }] }
//     node  节点标识（与 usermap 里的节点名一致）
//     ts    该 5 分钟桶的起始 unix 秒（桶长 300 秒）
//     boot  节点本次启动的唯一标识（重启后换新值，如启动时间戳+随机串）
//     seq   本 boot 内单调递增序号（从 1 开始，每 POST +1）
//     up/down 该桶内该 uuid 的增量字节数（不是累计值）
// 去重：同一 (node, boot, seq) 重复到达只记一次（seen/<node> 存最近 500 个 seq）。
// 存储：Netlify Blobs store 'fleet-stats'，键 <node>/<YYYY-MM-DD>（日期按 ts 的 UTC+8），
//       值 { "<bucketTs>": { "<uuid>": [up, down] } }，增量累加进对应桶。
import { getStore } from '@netlify/blobs';
import { UUID_USER, UUID_NODE } from './usermap.mjs';

const BUCKET_SEC = 300;
const SEEN_KEEP = 500;

// 节点侧鉴权（第二通道）：节点拿自己的共用钥匙（shared UUID）当令牌，
// 收集端据此反查节点，且要求本次所有 bucket 的 uuid 都属于同一节点。
const SHARED_NODE = {};
for (const [u, user] of Object.entries(UUID_USER)) {
  if (user === 'shared') SHARED_NODE[u] = UUID_NODE[u];
}

function dateOf(ts) {
  // UTC+8 日期
  const d = new Date((ts + 8 * 3600) * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

function bad(msg, status = 400) {
  return new Response(JSON.stringify({ ok: false, error: msg }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export default async (req) => {
  if (req.method !== 'POST') return bad('POST only', 405);
  const token = process.env.REPORT_TOKEN;
  const headerToken = req.headers.get('x-report-token');
  // 全局令牌未配置时只走 UUID 通道（节点以自身共用钥匙鉴权）
  const viaGlobal = !!token && headerToken === token;
  const viaUuid = !viaGlobal && headerToken && SHARED_NODE[headerToken];
  if (!viaGlobal && !viaUuid) return bad('bad token', 403);

  let body;
  try {
    body = await req.json();
  } catch {
    return bad('invalid json');
  }
  const { ts, boot, seq, buckets } = body || {};
  let { node } = body || {};
  if (viaUuid) {
    // 节点身份以钥匙映射为准，不信上报自带的 node 字段
    const derived = SHARED_NODE[headerToken];
    if (!Array.isArray(buckets)) return bad('bad buckets');
    for (const b of buckets) {
      if (!b || UUID_NODE[b.uuid] !== derived) return bad('bucket node mismatch', 403);
    }
    node = derived;
  }
  if (typeof node !== 'string' || !node || node.includes('/') || node.length > 80) return bad('bad node');
  if (!Number.isFinite(ts) || ts <= 0) return bad('bad ts');
  if (!Array.isArray(buckets) || buckets.length === 0 || buckets.length > 64) return bad('bad buckets');
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(ts - now) > 7 * 24 * 3600) return bad('ts out of range');
  for (const b of buckets) {
    if (!b || typeof b.uuid !== 'string' || !/^[0-9a-fA-F-]{36}$/.test(b.uuid)) return bad('bad uuid');
    if (!Number.isFinite(b.up) || !Number.isFinite(b.down) || b.up < 0 || b.down < 0) return bad('bad bytes');
  }

  const store = getStore({ name: 'fleet-stats', consistency: 'strong' });

  // ---- 去重：同一 boot 内 seq 已处理过则直接返回 ----
  const seenKey = `seen/${node}`;
  let seen = (await store.get(seenKey, { type: 'json' })) || { boot: null, seqs: [] };
  const hasSeq = typeof boot === 'string' && boot && Number.isFinite(seq);
  if (hasSeq) {
    if (seen.boot === boot && seen.seqs.includes(seq)) {
      return new Response(JSON.stringify({ ok: true, dedup: true }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (seen.boot !== boot) seen = { boot, seqs: [] };
  }

  // ---- 累加进 <node>/<date> 的桶 ----
  const dayKey = `${node}/${dateOf(ts)}`;
  const day = (await store.get(dayKey, { type: 'json' })) || {};
  const bucketKey = String(ts - (ts % BUCKET_SEC));
  const bucket = day[bucketKey] || {};
  for (const b of buckets) {
    const cur = bucket[b.uuid] || [0, 0];
    cur[0] += Math.round(b.up);
    cur[1] += Math.round(b.down);
    bucket[b.uuid] = cur;
  }
  day[bucketKey] = bucket;
  await store.setJSON(dayKey, day);

  // ---- 记录 seq（放在累加之后：先记账后登记，崩溃时宁可重复上报被去重，也不丢数；
  //      注意 Blobs 并发写同一节点仍可能竞态，节点侧串行上报即可）----
  if (hasSeq) {
    seen.seqs.push(seq);
    if (seen.seqs.length > SEEN_KEEP) seen.seqs = seen.seqs.slice(-SEEN_KEEP);
    await store.setJSON(seenKey, seen);
  }

  return new Response(JSON.stringify({ ok: true, dedup: false }), {
    headers: { 'Content-Type': 'application/json' },
  });
};

export const config = { path: '/report' };
