import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const version = createRequire(import.meta.url)('../package.json').version;
import { snapshot } from './status.js';
import { createJobCollector, jobDataDir, jobPage } from './jobs.js';
import { loadGithubConfig, createGithubMonitor } from './github.js';
import { buildTrendsReport } from './trends.js';

const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/format.js': ['format.js', 'text/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/github.js': ['github.js', 'text/javascript; charset=utf-8'],
  '/jobs.js': ['jobs.js', 'text/javascript; charset=utf-8'],
  '/trends.js': ['trends.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8']
};
export function cachedSnapshot(getSnapshot = snapshot) {
  let cached;
  let inFlight;
  async function getStatus() {
    if (cached && Date.now() - cached.at < 2000) return cached.value;
    if (!inFlight) inFlight = Promise.resolve().then(getSnapshot).then(value => {
      cached = { at: Date.now(), value };
      return value;
    }).finally(() => { inFlight = undefined; });
    return inFlight;
  }
  return getStatus;
}
export function createServer(getSnapshot = snapshot, jobs = null, github = null) {
  const getStatus = cachedSnapshot(getSnapshot);
  return http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET' }).end(); return; }
    const route = req.url?.split('?')[0];
    try {
      if (route === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ version, commit: process.env.DASHBOARD_COMMIT || null }));
      } else if (route === '/api/status') {
        const value = await getStatus();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
      } else if (route === '/api/jobs' && jobs) {
        const query = new URL(req.url, 'http://127.0.0.1').searchParams;
        let page;
        try {
          page = jobPage({
            limit: Number(query.get('limit') ?? 100), offset: Number(query.get('offset') ?? 0),
            q: query.get('q') ?? '', state: query.get('state') ?? 'all'
          });
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Invalid job page or filter' }));
          return;
        }
        const value = jobs.history(page);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
      } else if (route === '/api/trends' && jobs) {
        const query = new URL(req.url, 'http://127.0.0.1').searchParams;
        let report;
        try {
          report = buildTrendsReport({
            jobs,
            github,
            query: { window: query.get('window') ?? '7d', runner: query.get('runner') ?? '' }
          });
        } catch (error) {
          if (error instanceof RangeError) {
            res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Invalid trends filter' }));
            return;
          }
          throw error;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(report));
      } else if (github && route === '/api/github/jobs') {
        const query = new URL(req.url, 'http://127.0.0.1').searchParams;
        if (query.get('refresh') === '1') {
          if (req.headers['sec-fetch-site'] === 'cross-site') { res.writeHead(403).end(); return; }
          await github.refresh?.();
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(github.report()));
      } else if (Object.hasOwn(assets, route)) {
        const [filename, type] = assets[route];
        const content = await readFile(new URL('../public/' + filename, import.meta.url));
        res.writeHead(200, { 'Content-Type': type }).end(content);
      } else { res.writeHead(404).end('Not found'); }
    } catch {
      res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Local status unavailable. Try again.' }));
    }
  });
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.DASHBOARD_PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('DASHBOARD_PORT must be a valid TCP port.');
    process.exit(1);
  }
  const getStatus = cachedSnapshot();
  const jobs = createJobCollector({ getSnapshot: getStatus, onError: message => console.warn(message) });
  let config, initialStatus;
  try { config = await loadGithubConfig(); }
  catch { initialStatus = 'configuration-error'; console.warn('Optional GitHub monitoring configuration invalid; local monitoring remains available.'); }
  const github = createGithubMonitor({ config, cacheDir: jobDataDir(), initialStatus });
  const server = createServer(getStatus, jobs, github);
  server.on('close', () => { void Promise.all([jobs.stop(), github.stop()]); });
  server.on('error', error => { console.error('Dashboard could not start:', error.message); process.exitCode = 1; });
  server.listen(port, '127.0.0.1', () => {
    jobs.start();
    github.start();
    console.log('Runner Dashboard: http://127.0.0.1:' + port);
  });
}
