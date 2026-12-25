import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  commandExists,
  defaultVolumeId,
  formatBytes,
  getDriveFreeBytes,
  getSystemInfo,
  isAdmin,
  listLogicalDrives,
  normalizeVolume,
  openBrowser as platformOpenBrowser,
  platformId,
  userPaths,
} from './cleaners/measure.mjs';
import { desktopLabel } from './cleaners/copy.mjs';
import {
  analyzeSelected,
  cleanSelected,
  groupsFor,
  targetIdsFor,
  targetsFor,
} from './cleaners/targets/registry.mjs';
import {
  deleteDesktopPaths,
  listLargeDesktopFiles,
} from './cleaners/targets/desktop.mjs';
import { defaultStaleRoots, deleteStale, scanStale } from './cleaners/targets/stale.mjs';
import { scanDisk } from './cleaners/xray/scan.mjs';
import { revealPath } from './cleaners/xray/reveal.mjs';
import {
  listSteamGames,
  openSteamStorage,
  openSteamUninstall,
} from './cleaners/xray/steam-games.mjs';
import { runDismCleanup, systemTips } from './cleaners/xray/tips.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 3860);

/**
 * Token gerado a cada início. Só a página servida por este servidor o recebe
 * (injetado no index.html), então um site de fora não consegue chamar a API.
 */
const API_TOKEN = crypto.randomBytes(32).toString('hex');
const TOKEN_HEADER = 'x-turbospace-token';
const TOKEN_PLACEHOLDER = '__TURBOSPACE_TOKEN__';
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);

/** @type {Awaited<ReturnType<typeof getSystemInfo>> | null} */
let cachedSystemInfo = null;
let systemInfoPromise = null;

async function loadSystemInfo() {
  if (cachedSystemInfo) return cachedSystemInfo;
  if (!systemInfoPromise) {
    systemInfoPromise = getSystemInfo()
      .then((info) => {
        cachedSystemInfo = info;
        return info;
      })
      .finally(() => {
        systemInfoPromise = null;
      });
  }
  return systemInfoPromise;
}

loadSystemInfo().catch(() => {});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** @type {Set<import('node:http').ServerResponse>} */
const sseClients = new Set();

const state = {
  status: 'idle', // idle | analyzing | cleaning | ok | error
  lastMessage: 'Aguardando',
  busy: false,
  /** Raio-X roda separado da limpeza (só leitura). */
  xrayBusy: false,
  volume: defaultVolumeId(),
  /** @deprecated use volume */
  get drive() {
    return this.volume;
  },
  set drive(v) {
    this.volume = v;
  },
};

/** @type {string[]} */
let sessionLogs = [];

function sendSse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcast(event, data) {
  for (const client of sseClients) {
    try {
      sendSse(client, event, data);
    } catch {
      sseClients.delete(client);
    }
  }
}

function setStatus(status, lastMessage) {
  state.status = status;
  state.lastMessage = lastMessage;
  broadcast('status', { ...state, drive: state.volume, volume: state.volume });
}

function logLine(line, stream = 'stdout') {
  const text = String(line);
  sessionLogs.push(text);
  if (sessionLogs.length > 2000) sessionLogs = sessionLogs.slice(-1500);
  broadcast('log', { line: text, stream, ts: Date.now() });
  console.log(text);
}

function tokenMatches(candidate) {
  if (typeof candidate !== 'string' || candidate.length !== API_TOKEN.length) return false;
  return crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(API_TOKEN));
}

/**
 * Barra pedidos que não vêm da própria interface do TurboSpace.
 * - Host diferente de 127.0.0.1/localhost na porta do app: bloqueia DNS rebinding.
 * - Origin de outro site: bloqueia CSRF vindo de páginas abertas no navegador.
 * - Rotas /api/ (menos /api/ping) exigem o token no cabeçalho
 *   (ou em ?token= só no EventSource de /api/events, que não aceita cabeçalho).
 * - POST exige Content-Type application/json, para não aceitar text/plain sem preflight.
 * @returns {{ status: number, error: string } | null}
 */
function checkRequest(req, url) {
  const host = String(req.headers.host || '').toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) return { status: 403, error: 'Host não permitido' };

  const origin = req.headers.origin;
  if (origin !== undefined && !ALLOWED_ORIGINS.has(String(origin).toLowerCase())) {
    return { status: 403, error: 'Origem não permitida' };
  }

  if (!url.pathname.startsWith('/api/')) return null;
  if (req.method === 'GET' && url.pathname === '/api/ping') return null;

  const headerToken = req.headers[TOKEN_HEADER];
  const queryToken =
    req.method === 'GET' && url.pathname === '/api/events' ? url.searchParams.get('token') : null;
  if (!tokenMatches(headerToken) && !tokenMatches(queryToken)) {
    return { status: 401, error: 'Token ausente ou inválido' };
  }

  if (req.method === 'POST') {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') {
      return { status: 415, error: 'Use Content-Type application/json' };
    }
  }
  return null;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function openBrowser(url) {
  if (process.env.LIMPEZA_NO_BROWSER === '1') return;
  platformOpenBrowser(url);
}

function probeExistingInstance(baseUrl) {
  return new Promise((resolve) => {
    const req = http.get(`${baseUrl}/api/ping`, { timeout: 2000 }, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          resolve(Boolean(json?.ok && json.app === 'turbospace' && typeof json.port === 'number'));
        } catch {
          resolve(false);
        }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

function resolveVolumeId(raw) {
  return normalizeVolume(raw || state.volume || defaultVolumeId());
}

async function analyzeTargets(targets) {
  const sizes = await analyzeSelected(targets, logLine);
  const labeled = {};
  for (const [k, raw] of Object.entries(sizes)) {
    // alvos podem devolver { bytes, diskBytes } com um tamanho extra (ex.: disco do Docker)
    const isObj = raw !== null && typeof raw === 'object';
    const v = isObj ? raw.bytes : raw;
    labeled[k] = {
      bytes: v,
      label: v == null ? 'tamanho na limpeza' : formatBytes(v),
    };
    if (isObj && raw.diskBytes) {
      labeled[k].diskBytes = raw.diskBytes;
      labeled[k].diskLabel = formatBytes(raw.diskBytes);
    }
  }
  return labeled;
}

async function runClean({ targets, desktopPaths, staleFiles, staleRepos }) {
  const selected = targets || [];
  const volume = state.volume || defaultVolumeId();
  const freeBefore = await getDriveFreeBytes(volume);
  logLine(`Espaço livre ${volume} antes: ${formatBytes(freeBefore)}`);

  const results = await cleanSelected(selected, logLine);

  if (desktopPaths?.length) {
    const desk = desktopLabel();
    logLine('—');
    logLine(`>>> Removendo arquivos grandes selecionados na ${desk}`);
    try {
      const result = await deleteDesktopPaths(desktopPaths, logLine);
      results.push(result);
      logLine(`<<< ${result.detail}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logLine(`ERRO arquivos grandes (${desk}): ${msg}`, 'stderr');
    }
  }

  if (staleFiles?.length || staleRepos?.length) {
    logLine('—');
    logLine('>>> Excluindo itens antigos selecionados');
    try {
      const result = await deleteStale({ files: staleFiles, repos: staleRepos }, logLine);
      results.push(result);
      logLine(`<<< ${result.detail}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logLine(`ERRO itens antigos: ${msg}`, 'stderr');
    }
  }

  const freeAfter = await getDriveFreeBytes(volume);
  const delta = Math.max(0, freeAfter - freeBefore);
  const sumApprox = results.reduce((a, r) => a + (r.freedBytesApprox || 0), 0);
  logLine('—');
  logLine(`Espaço livre ${volume} depois: ${formatBytes(freeAfter)}`);
  logLine(`Liberados (delta disco): ~${formatBytes(delta)}`);
  logLine(`Soma estimada pelos cleaners: ~${formatBytes(sumApprox)}`);

  return {
    results,
    freeBefore,
    freeAfter,
    freedDelta: delta,
    freedApprox: sumApprox,
    freeBeforeLabel: formatBytes(freeBefore),
    freeAfterLabel: formatBytes(freeAfter),
    freedDeltaLabel: formatBytes(delta),
    drive: volume,
    volume,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  const denied = checkRequest(req, url);
  if (denied) {
    res.writeHead(denied.status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: denied.error }));
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204).end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, app: 'turbospace', port: PORT }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/status') {
    const volume = state.volume || defaultVolumeId();
    const [admin, freeBytes, docker, npm, pip, system] = await Promise.all([
      isAdmin(),
      getDriveFreeBytes(volume),
      commandExists('docker'),
      commandExists('npm'),
      commandExists('pip'),
      loadSystemInfo(),
    ]);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        status: state.status,
        lastMessage: state.lastMessage,
        busy: state.busy,
        drive: volume,
        volume,
        platform: platformId(),
        admin,
        freeBytes,
        freeLabel: formatBytes(freeBytes),
        tools: { docker, npm, pip },
        system,
        paths: userPaths(),
        port: PORT,
      })
    );
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/targets') {
    const platform = platformId();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        platform,
        targetIds: targetIdsFor(platform),
        groups: groupsFor(platform),
        targets: targetsFor(platform).map((t) => ({
          id: t.id,
          group: t.group,
          platforms: t.platforms,
        })),
      })
    );
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/drives') {
    try {
      const drives = await listLogicalDrives();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          drives,
          drive: state.volume,
          volume: state.volume,
        })
      );
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/drive') {
    let body;
    try {
      body = await readBody(req);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'JSON inválido' }));
      return;
    }
    state.volume = resolveVolumeId(body.volume || body.drive);
    const freeBytes = await getDriveFreeBytes(state.volume);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        drive: state.volume,
        volume: state.volume,
        freeBytes,
        freeLabel: formatBytes(freeBytes),
      })
    );
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/system') {
    try {
      const system = await loadSystemInfo();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, system }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write('\n');
    sseClients.add(res);
    sendSse(res, 'status', { ...state, drive: state.volume, volume: state.volume });
    for (const line of sessionLogs.slice(-200)) {
      sendSse(res, 'log', { line, stream: 'stdout', ts: Date.now() });
    }
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/desktop/large') {
    try {
      const files = await listLargeDesktopFiles();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, files }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/stale/roots') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, roots: defaultStaleRoots() }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/stale/scan') {
    if (state.busy) {
      res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Operação em andamento' }));
      return;
    }
    let body;
    try {
      body = await readBody(req);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'JSON inválido' }));
      return;
    }
    state.busy = true;
    setStatus('analyzing', 'Buscando itens antigos...');
    logLine('—');
    logLine('Buscando arquivos e repositórios sem uso...');
    try {
      const result = await scanStale(
        {
          roots: Array.isArray(body.roots) ? body.roots : [],
          days: Number(body.days) || 180,
          minFileBytes: Number(body.minFileBytes) || 0,
        },
        logLine
      );
      setStatus('ok', 'Busca de itens antigos concluída');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logLine(`ERRO na busca de itens antigos: ${msg}`, 'stderr');
      setStatus('error', 'Falha na busca de itens antigos');
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: msg }));
    } finally {
      state.busy = false;
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/xray/scan') {
    if (state.xrayBusy) {
      res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Raio-X já em andamento' }));
      return;
    }
    let body;
    try {
      body = await readBody(req);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'JSON inválido' }));
      return;
    }
    const root =
      typeof body.path === 'string' && body.path.trim()
        ? body.path.trim()
        : process.platform === 'win32'
          ? `${normalizeVolume(state.volume)}\\`
          : userPaths().home;
    state.xrayBusy = true;
    logLine('—');
    logLine(`Raio-X: mapeando ${root}...`);
    try {
      const result = await scanDisk(root, {
        minBytes: Number(body.minBytes) || undefined,
        onProgress: (p) => broadcast('xray-progress', { root, ...p }),
        onLog: logLine,
      });
      logLine(
        `Raio-X: ${formatBytes(result.tree.s)} em ${result.tree.f} arquivos (${(result.elapsedMs / 1000).toFixed(1)} s)` +
          (result.tree.e ? `, ${result.tree.e} pasta(s) sem acesso` : '')
      );
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logLine(`ERRO no Raio-X: ${msg}`, 'stderr');
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: msg }));
    } finally {
      state.xrayBusy = false;
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/xray/steam') {
    try {
      const result = await listSteamGames();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/xray/steam/uninstall') {
    let body;
    try {
      body = await readBody(req);
    } catch {
      body = {};
    }
    // só abre o steam://uninstall: a confirmação final é do próprio Steam
    const ok = openSteamUninstall(body.appid);
    if (ok) logLine(`Raio-X: desinstalação do app ${body.appid} aberta no Steam`);
    res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/xray/steam/storage') {
    const ok = openSteamStorage();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/xray/tips') {
    try {
      const result = await systemTips();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/xray/dism') {
    if (state.busy) {
      res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Operação em andamento' }));
      return;
    }
    state.busy = true;
    setStatus('cleaning', 'Limpando componentes do Windows (DISM)...');
    logLine('—');
    try {
      const result = await runDismCleanup(logLine);
      setStatus(result.ok ? 'ok' : 'error', result.detail);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logLine(`ERRO no DISM: ${msg}`, 'stderr');
      setStatus('error', 'Falha no DISM');
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: msg }));
    } finally {
      state.busy = false;
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/xray/reveal') {
    let body;
    try {
      body = await readBody(req);
    } catch {
      body = {};
    }
    const ok = typeof body.path === 'string' && revealPath(body.path);
    res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/analyze') {
    if (state.busy) {
      res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Operação em andamento' }));
      return;
    }
    let body;
    try {
      body = await readBody(req);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'JSON inválido' }));
      return;
    }

    state.busy = true;
    setStatus('analyzing', 'Analisando...');
    sessionLogs = [];
    logLine('Iniciando análise de espaço...');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, started: true }));

    try {
      if (body.volume || body.drive) {
        state.volume = resolveVolumeId(body.volume || body.drive);
      }
      const sizes = await analyzeTargets(body.targets);
      const freeBytes = await getDriveFreeBytes(state.volume);
      logLine('Análise concluída.');
      setStatus('ok', 'Análise concluída');
      broadcast('analyze', {
        sizes,
        freeBytes,
        freeLabel: formatBytes(freeBytes),
        drive: state.volume,
        volume: state.volume,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logLine(`ERRO na análise: ${msg}`, 'stderr');
      setStatus('error', 'Falha na análise');
    } finally {
      state.busy = false;
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/clean') {
    if (state.busy) {
      res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Operação em andamento' }));
      return;
    }
    let body;
    try {
      body = await readBody(req);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'JSON inválido' }));
      return;
    }

    const targets = Array.isArray(body.targets) ? body.targets : [];
    const desktopPaths = Array.isArray(body.desktopPaths) ? body.desktopPaths : [];
    const staleFiles = Array.isArray(body.staleFiles) ? body.staleFiles : [];
    const staleRepos = Array.isArray(body.staleRepos) ? body.staleRepos : [];
    if (!targets.length && !desktopPaths.length && !staleFiles.length && !staleRepos.length) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Nenhum alvo selecionado' }));
      return;
    }

    state.busy = true;
    setStatus('cleaning', 'Limpando...');
    sessionLogs = [];
    logLine('Iniciando limpeza...');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, started: true }));

    try {
      const summary = await runClean({ targets, desktopPaths, staleFiles, staleRepos });
      logLine('Limpeza concluída!');
      setStatus('ok', `Liberados ~${summary.freedDeltaLabel}`);
      broadcast('clean', summary);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logLine(`ERRO na limpeza: ${msg}`, 'stderr');
      setStatus('error', 'Falha na limpeza');
    } finally {
      state.busy = false;
    }
    return;
  }

  let rel = url.pathname === '/' ? '/index.html' : url.pathname;
  rel = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    let data = await fsp.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    if (filePath === path.join(PUBLIC_DIR, 'index.html')) {
      data = Buffer.from(data.toString('utf8').replace(TOKEN_PLACEHOLDER, API_TOKEN), 'utf8');
    }
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  } catch {
    res.writeHead(404).end('Not found');
  }
});

const url = `http://127.0.0.1:${PORT}`;

server.on('error', async (err) => {
  if (err?.code === 'EADDRINUSE') {
    const ours = await probeExistingInstance(url);
    if (ours) {
      console.log(`[TurboSpace] Já em execução em ${url}`);
      console.log('Abrindo o navegador na instância existente...');
      openBrowser(url);
      process.exit(0);
    }
    console.error(`[TurboSpace] Porta ${PORT} ocupada por outro processo (EADDRINUSE).`);
    console.error('Feche o processo na porta ou use outra: set PORT=3861 && node index.mjs');
    process.exit(1);
  }
  console.error('[TurboSpace] Falha ao iniciar o servidor:', err);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[TurboSpace] ${url} (${platformId()})`);
  openBrowser(url);
});
