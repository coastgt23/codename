'use strict';

// Vercel Serverless Function entrypoint.
// vercel.json rewrites /, /health and /api/<route> to this file with ?route=<route>.
// The wrapper restores the path that server/server.js expects.

const { handler } = require('../server/server.js');

function restoreRoute(req) {
  const parsed = new URL(req.url || '/', 'http://localhost');
  let route = parsed.searchParams.get('route');

  if (route == null) {
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length === 0) route = 'health';
    else if (parts[0] === 'health') route = 'health';
    else if (parts[0] === 'api' && parts[1] !== 'index') route = parts.slice(1).join('/');
  }

  if (route == null) return;

  // An empty route (for example "/api") is treated as the service index.
  route = route.replace(/^\/+/, '');
  if (route === '') route = 'health';

  const params = new URLSearchParams(parsed.searchParams);
  params.delete('route');
  const query = params.toString();
  const path = route === 'health' ? '/health' : '/api/' + route;
  req.url = path + (query ? '?' + query : '');
}

module.exports = function vercelHandler(req, res) {
  try {
    restoreRoute(req);
  } catch (_) {
    // Let the main handler answer with its normal 404.
  }
  return handler(req, res);
};
