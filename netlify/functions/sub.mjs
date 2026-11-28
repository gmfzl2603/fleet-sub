export default async (req) => {
  const u = (new URL(req.url).searchParams.get('u') || '').toLowerCase();
  const file = ['x', 'y', 'z'].includes(u) ? 'all-clash-' + u + '.yaml' : 'all-clash.yaml';
  const upstream = await fetch('https://api.github.com/repos/gmfzl2603/ws-node/contents/' + file, {
    headers: {
      'Authorization': 'Bearer ' + process.env.GH_TOKEN,
      'Accept': 'application/vnd.github.raw+json',
      'User-Agent': 'fleet-sub'
    }
  });
  if (!upstream.ok) {
    return new Response('upstream error: ' + upstream.status, { status: 502 });
  }
  const body = await upstream.text();
  const title = u ? '🚀 免费VPS舰队-' + u.toUpperCase() : '🚀 免费VPS舰队';
  return new Response(body, {
    headers: {
      'Content-Type': 'text/yaml; charset=utf-8',
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(title + '.yaml'),
      'Profile-Title': 'base64:' + Buffer.from(title, 'utf8').toString('base64'),
      'Profile-Update-Interval': '24',
      'Cache-Control': 'no-store'
    }
  });
};
export const config = { path: '/sub' };
