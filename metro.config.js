const { getDefaultConfig } = require('expo/metro-config');
const url = require('url');

const config = getDefaultConfig(__dirname);

config.server = config.server || {};
const prevEnhance = config.server.enhanceMiddleware;

config.server.enhanceMiddleware = (middleware, metroServer) => {
  const baseMiddleware = prevEnhance ? prevEnhance(middleware, metroServer) : middleware;

  return (req, res, next) => {
    const parsed = url.parse(req.url || '', true);
    if (parsed.pathname === '/go') {
      const cmd = typeof parsed.query.cmd === 'string' ? parsed.query.cmd : '';
      const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:8081';
      const deepLink = `exp://${host}/--/alarm?cmd=${encodeURIComponent(cmd)}`;
      const safeCmd = cmd
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Opening Simple Alarm...</title>
  <style>
    body { background:#090D16; color:#F8FAFC; font-family:-apple-system,sans-serif; display:flex; align-items:center; justify-content:center; height:100vh; margin:0; padding:24px; box-sizing:border-box; text-align:center; }
    .card { background:#111827; border:1px solid #312E81; border-radius:24px; padding:28px; max-width:360px; width:100%; }
    h2 { margin:0 0 8px; font-size:20px; }
    p { color:#94A3B8; font-size:14px; margin:0 0 22px; }
    a.btn { display:block; background:#6366F1; color:#FFF; text-decoration:none; font-weight:700; padding:14px 20px; border-radius:14px; font-size:16px; }
  </style>
</head>
<body>
  <div class="card">
    <h2>⏰ Sending to Simple Alarm</h2>
    <p>"${safeCmd || 'Open Alarm'}"</p>
    <a class="btn" href="${deepLink}">Open Simple Alarm</a>
  </div>
  <script>window.location.replace(${JSON.stringify(deepLink)});</script>
</body>
</html>`);
      return;
    }
    return baseMiddleware(req, res, next);
  };
};

module.exports = config;
