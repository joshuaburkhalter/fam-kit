#!/usr/bin/env node
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';

const execFileAsync = promisify(execFile);

function sampleCpuTimes() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

function readNetBytes() {
  try {
    const raw = fs.readFileSync('/proc/net/dev', 'utf8');
    let rx = 0;
    let tx = 0;
    for (const line of raw.split('\n').slice(2)) {
      const parts = line.trim().split(/[:\s]+/);
      if (parts.length < 11) continue;
      const iface = parts[0];
      if (!iface || iface === 'lo') continue;
      rx += Number(parts[1]) || 0;
      tx += Number(parts[9]) || 0;
    }
    return { rx, tx };
  } catch {
    return { rx: 0, tx: 0 };
  }
}

function readAvailableMemBytes() {
  try {
    const raw = fs.readFileSync('/proc/meminfo', 'utf8');
    const match = raw.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (match) return Number(match[1]) * 1024;
  } catch {
    // Non-Linux fallback
  }
  return os.freemem();
}

function readCpuTemp() {
  try {
    const zones = fs.readdirSync('/sys/class/thermal').filter((z) => z.startsWith('thermal_zone'));
    for (const z of zones) {
      const type = fs.readFileSync(`/sys/class/thermal/${z}/type`, 'utf8').trim().toLowerCase();
      if (type.includes('pkg') || type.includes('cpu') || type.includes('k10') || type.includes('core')) {
        const milli = Number(fs.readFileSync(`/sys/class/thermal/${z}/temp`, 'utf8').trim());
        if (Number.isFinite(milli) && milli > 0) return milli / 1000;
      }
    }
  } catch {
    // Ignore on non-Linux or containers without thermal sysfs
  }
  return null;
}

async function queryMounts() {
  try {
    const { stdout } = await execFileAsync('df', ['-B1', '-P', '-T'], { timeout: 3000 });
    const mounts = [];
    for (const line of stdout.trim().split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 7) continue;
      const [device, fstype, total, used, avail, , mountpoint] = parts;
      if (['tmpfs', 'devtmpfs', 'squashfs', 'overlay'].includes(fstype)) continue;
      mounts.push({
        mountpoint,
        device,
        fstype,
        total_bytes: Number(total) || 0,
        used_bytes: Number(used) || 0,
        available_bytes: Number(avail) || 0,
      });
    }
    return mounts;
  } catch {
    return [];
  }
}

async function listServices() {
  const units = [];

  try {
    const { stdout } = await execFileAsync('pm2', ['jlist'], { timeout: 3000 });
    const list = JSON.parse(stdout);
    if (Array.isArray(list)) {
      for (const proc of list) {
        const status = proc?.pm2_env?.status ?? 'unknown';
        units.push({
          name: proc.name ?? String(proc.pm_id),
          kind: 'pm2',
          state: status === 'online' ? 'running' : status,
          description: `PID ${proc.pid ?? '-'} • Mem ${Math.round((proc.monit?.memory ?? 0) / 1048576)} MiB`,
        });
      }
    }
  } catch {
    // pm2 not installed
  }

  try {
    const { stdout } = await execFileAsync(
      'systemctl',
      ['list-units', '--type=service', '--all', '--no-pager', '--no-legend', '--plain'],
      { timeout: 4000 },
    );
    for (const line of stdout.trim().split('\n').slice(0, 60)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      units.push({
        name: parts[0],
        kind: 'systemd',
        state: parts[2],
        sub_state: parts[3],
        description: parts.slice(4).join(' ') || null,
      });
    }
  } catch {
    // systemctl unavailable
  }

  try {
    const { stdout } = await execFileAsync(
      'docker',
      ['ps', '-a', '--format', '{{.Names}}\t{{.State}}\t{{.Status}}'],
      { timeout: 4000 },
    );
    for (const line of stdout.trim().split('\n')) {
      if (!line) continue;
      const [name, state, description] = line.split('\t');
      units.push({ name, kind: 'docker', state, description: description || null });
    }
  } catch {
    // docker unavailable
  }

  return units;
}

const BLOCKED_SYSTEM_SERVICES = new Set([
  'ssh.service',
  'sshd.service',
  'systemd-networkd.service',
  'systemd-resolved.service',
  'networking.service',
  'NetworkManager.service',
]);

async function performServiceAction({ name, kind, action }) {
  if (!['start', 'stop', 'restart'].includes(action)) {
    throw new Error('Invalid service action');
  }
  if (BLOCKED_SYSTEM_SERVICES.has(name)) {
    throw new Error(`Action blocked on protected system service: ${name}`);
  }
  const allowlistRaw = process.env.SONDE_ALLOWED_SERVICES;
  if (allowlistRaw) {
    const allowed = new Set(allowlistRaw.split(',').map((s) => s.trim()).filter(Boolean));
    if (!allowed.has(name)) {
      throw new Error(`Service "${name}" is not in SONDE_ALLOWED_SERVICES`);
    }
  }
  if (kind === 'pm2') {
    await execFileAsync('pm2', [action, name], { timeout: 15000 });
  } else if (kind === 'docker') {
    await execFileAsync('docker', [action, name], { timeout: 15000 });
  } else {
    await execFileAsync('systemctl', [action, name], { timeout: 15000 });
  }
}

async function fetchServiceLogs({ name, kind, tail = 150 }) {
  const n = String(Number(tail) || 150);
  if (kind === 'pm2') {
    const { stdout, stderr } = await execFileAsync('pm2', ['logs', name, '--nostream', '--lines', n], {
      timeout: 10000,
    });
    return stdout || stderr || '';
  }
  if (kind === 'docker') {
    const { stdout, stderr } = await execFileAsync('docker', ['logs', '--tail', n, name], {
      timeout: 10000,
    });
    return stdout || stderr || '';
  }
  const { stdout } = await execFileAsync('journalctl', ['-u', name, '-n', n, '--no-pager'], {
    timeout: 10000,
  });
  return stdout;
}

/**
 * Attaches the Sonde JSON-RPC 2.0 WebSocket agent to an existing http/https Server.
 * Ideal for embedding directly into your existing Node.js apps on Render or Hetzner.
 */
export function attachSondeAgent(
  server,
  { path = '/ws', token = process.env.SONDE_TOKEN || null, intervalMs = 2000 } = {},
) {
  const wss = new WebSocketServer({ server, path });

  wss.on('connection', (ws) => {
    let authenticated = !token;
    let subscribed = false;
    let prevCpu = sampleCpuTimes();
    let prevNet = readNetBytes();
    let prevTime = Date.now();

    const safeSend = (payload) => {
      if (ws.readyState === ws.OPEN) {
        try {
          ws.send(JSON.stringify(payload));
        } catch {
          // Ignore write errors on closing sockets
        }
      }
    };

    function collectTelemetry() {
      const now = Date.now();
      const dtSec = Math.max((now - prevTime) / 1000, 0.1);

      const curCpu = sampleCpuTimes();
      const dIdle = curCpu.idle - prevCpu.idle;
      const dTotal = curCpu.total - prevCpu.total;
      const cpuPercent = dTotal > 0 ? Math.max(0, Math.min(100, (1 - dIdle / dTotal) * 100)) : 0;
      prevCpu = curCpu;

      const curNet = readNetBytes();
      const rxRate = Math.max(0, (curNet.rx - prevNet.rx) / dtSec);
      const txRate = Math.max(0, (curNet.tx - prevNet.tx) / dtSec);
      prevNet = curNet;
      prevTime = now;

      const memTotal = os.totalmem();
      const memUsed = Math.max(0, memTotal - readAvailableMemBytes());

      return {
        cpu_percent: Number(cpuPercent.toFixed(1)),
        cpu_temp_c: readCpuTemp(),
        memory_used_bytes: memUsed,
        memory_total_bytes: memTotal,
        swap_used_bytes: 0,
        swap_total_bytes: 0,
        rx_bytes_per_sec: rxRate,
        tx_bytes_per_sec: txRate,
        uptime_seconds: os.uptime(),
        load_avg_1: os.loadavg()[0] ?? 0,
        active_render_jobs: 0,
        gpus: [],
      };
    }

    const timer = setInterval(() => {
      if (subscribed && authenticated) {
        safeSend({
          jsonrpc: '2.0',
          method: 'telemetry.update',
          params: collectTelemetry(),
        });
      }
    }, intervalMs);

    ws.on('error', () => clearInterval(timer));
    ws.on('close', () => clearInterval(timer));

    ws.on('message', async (raw) => {
      let req;
      try {
        req = JSON.parse(raw.toString());
      } catch {
        return;
      }
      const { id, method, params = {} } = req;
      const reply = (result) => safeSend({ jsonrpc: '2.0', id, result });
      const fail = (code, message) => safeSend({ jsonrpc: '2.0', id, error: { code, message } });

      if (method === 'auth.token') {
        if (!token || params?.token === token) {
          authenticated = true;
          return reply(true);
        }
        return reply(false);
      }

      if (!authenticated) return fail(-32001, 'Unauthorized');

      try {
        switch (method) {
          case 'system.ping':
            return reply('pong');
          case 'system.info':
            return reply({
              hostname: os.hostname(),
              os_name: `${os.type()} ${os.release()}`,
              kernel: os.version(),
              cpu_model: os.cpus()[0]?.model ?? os.arch(),
              cores: os.cpus().length,
              uptime_seconds: os.uptime(),
              loadavg: os.loadavg(),
            });
          case 'telemetry.subscribe':
            subscribed = true;
            return reply(collectTelemetry());
          case 'telemetry.unsubscribe':
            subscribed = false;
            return reply(true);
          case 'storage.mounts':
            return reply(await queryMounts());
          case 'services.list':
            return reply(await listServices());
          case 'services.action':
            await performServiceAction(params);
            return reply(true);
          case 'services.logs':
            return reply({ logs: await fetchServiceLogs(params) });
          case 'render.jobs':
            return reply([]);
          default:
            return fail(-32601, `Unknown method: ${method}`);
        }
      } catch (err) {
        return fail(-32000, err instanceof Error ? err.message : String(err));
      }
    });
  });

  return wss;
}

// Standalone CLI mode
let isMain = false;
try {
  isMain =
    Boolean(process.argv[1]) &&
    import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
} catch {
  isMain = false;
}
if (isMain) {
  const port = Number(process.env.PORT || 8443);
  const host = process.env.HOST || '0.0.0.0';
  const certPath = process.env.SONDE_TLS_CERT;
  const keyPath = process.env.SONDE_TLS_KEY;
  const caPath = process.env.SONDE_TLS_CA;
  const token = process.env.SONDE_TOKEN || null;

  if (!token && !caPath) {
    console.error('Refusing to start standalone agent without SONDE_TOKEN or SONDE_TLS_CA.');
    process.exit(1);
  }

  const server =
    certPath && keyPath
      ? https.createServer({
          cert: fs.readFileSync(certPath),
          key: fs.readFileSync(keyPath),
          ...(caPath ? { ca: fs.readFileSync(caPath), requestCert: true, rejectUnauthorized: true } : {}),
        })
      : http.createServer((_req, res) => {
          res.writeHead(200);
          res.end('Sonde Node Agent OK');
        });

  attachSondeAgent(server, {
    path: process.env.SONDE_WS_PATH || '/ws',
    token: process.env.SONDE_TOKEN || null,
  });

  server.listen(port, host, () => {
    const scheme = certPath && keyPath ? 'wss' : 'ws';
    console.log(`Sonde Node agent listening on ${scheme}://${host}:${port}${process.env.SONDE_WS_PATH || '/ws'}`);
  });
}
