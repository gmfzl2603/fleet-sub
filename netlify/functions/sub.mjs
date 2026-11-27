export default async () => {
  const upstream = await fetch('https://api.github.com/repos/gmfzl2603/ws-node/contents/all-clash.yaml', {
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
  const title = '🚀 免费VPS舰队';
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
