'use strict';

// Vercel Node.js server entrypoint.
// Vercel detects this server.listen() call and routes every request to it.
// All /health and /api/* routes therefore share one module instance.

const { server } = require('./server/server.js');

const PORT = Number(process.env.PORT || 7777);
const HOST = process.env.HOST || '0.0.0.0';

server.listen(PORT, HOST, () => {
  console.log(`Codename Online Battle server listening on http://${HOST}:${PORT}`);
  console.log('No VPS needed. Deploy this folder to a free Node web service.');
});
