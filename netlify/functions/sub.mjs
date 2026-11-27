export default async () => {
  const upstream = await fetch('https://raw.githubusercontent.com/gmfzl2603/ws-node/main/all-clash.yaml');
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
