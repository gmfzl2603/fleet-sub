export default async function handler(req, res) {
  const upstream = await fetch('https://raw.githubusercontent.com/gmfzl2603/ws-node/main/all-clash.yaml');
  const body = await upstream.text();
  const title = '🚀 免费VPS舰队';
  res.setHeader('Content-Type', 'text/yaml; charset=utf-8');
  res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(title + '.yaml'));
  res.setHeader('Profile-Title', 'base64:' + Buffer.from(title, 'utf8').toString('base64'));
  res.setHeader('Profile-Update-Interval', '24');
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).send(body);
}
