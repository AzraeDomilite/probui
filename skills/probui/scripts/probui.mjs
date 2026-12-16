#!/usr/bin/env node
// Helper for the Claude Code session that serves probui requests.
//
//   node probui.mjs watch [--bridge path/to/ui-bridge.mjs]
//   node probui.mjs status <eventId> <status> [--message text] [--file path] [--commit sha]
//   node probui.mjs get <eventId>
//   node probui.mjs screenshot <eventId> [--item i] [--out file.jpg]
//   node probui.mjs stop
//
// Bridge address: UI_BRIDGE_URL, else http://127.0.0.1:${UI_BRIDGE_PORT:-8766}.
// Token: UI_BRIDGE_TOKEN, else the file named by UI_BRIDGE_TOKEN_FILE.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.UI_BRIDGE_PORT) || 8766;
const base = (process.env.UI_BRIDGE_URL || `http://127.0.0.1:${port}`).replace(/\/+$/, '');
const token =
  process.env.UI_BRIDGE_TOKEN ||
  (process.env.UI_BRIDGE_TOKEN_FILE ? fs.readFileSync(process.env.UI_BRIDGE_TOKEN_FILE, 'utf8').trim() : '');
const runFile = (ext) => path.join(os.tmpdir(), `probui-bridge-${port}.${ext}`);

function die(msg, code = 1) {
  process.stderr.write(`probui: ${msg}\n`);
  process.exit(code);
}

function parseFlags(args) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) flags[args[i].slice(2)] = args[++i] ?? '';
    else pos.push(args[i]);
  }
  return { pos, flags };
}

async function call(method, p, body) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(base + p, { method, headers, body: body && JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) die(`${method} ${p} answered ${res.status} ${text.slice(0, 200)}`);
  return text;
}

async function bridgeUp() {
  try {
    await call('GET', '/ui-prompts');
    return true;
  } catch {
    return false;
  }
}

async function watch(flags) {
  const local = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(base);
  const log = runFile('log');
  if (!(await bridgeUp())) {
    if (!local) die(`no bridge answers at ${base}; start it on its host and run Monitor there`);
    const bridge = path.resolve(flags.bridge || path.join(here, '..', '..', '..', 'ui-bridge.mjs'));
    if (!fs.existsSync(bridge)) die(`bridge not found at ${bridge}; pass --bridge`);
    // Monitor kills the watcher's whole process tree and process group on expiry, and the bridge
    // must keep its in-memory events through that. A launcher in a new session starts the bridge
    // in yet another session and exits, so the bridge ends up orphaned and out of reach.
    const launch = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '__launch', bridge, log], {
      env: process.env,
      encoding: 'utf8',
    });
    const pid = Number(launch.stdout.trim());
    if (!pid) die(`could not start the bridge: ${launch.stderr || launch.error}`);
    fs.writeFileSync(runFile('pid'), String(pid));
    for (let i = 0; i < 20 && !(await bridgeUp()); i++) await new Promise((r) => setTimeout(r, 250));
    if (!(await bridgeUp())) die(`the bridge did not start, see ${log}`);
    console.log(`[probui] bridge started on ${base} (pid ${pid}, log ${log})`);
  } else {
    console.log(`[probui] bridge already running on ${base}`);
  }

  // Requests that reached stdout while nobody was watching still need an answer.
  const { events } = JSON.parse(await call('GET', '/ui-prompts'));
  for (const e of events.filter((e) => e.status === 'dispatched' || e.status === 'running').reverse()) {
    console.log(`[ui-prompt-open] ${JSON.stringify(e)}`);
  }

  if (!local || !fs.existsSync(log)) {
    console.log(`[probui] not started by this script, so its output is not here: Monitor the bridge process itself`);
    process.exit(0);
  }
  let pos = fs.statSync(log).size;
  let partial = '';
  let misses = 0;
  setInterval(async () => {
    const size = fs.statSync(log).size;
    if (size > pos) {
      const buf = Buffer.alloc(size - pos);
      const fd = fs.openSync(log, 'r');
      fs.readSync(fd, buf, 0, buf.length, pos);
      fs.closeSync(fd);
      pos = size;
      const lines = (partial + buf.toString('utf8')).split('\n');
      partial = lines.pop();
      for (const l of lines) if (l.startsWith('[ui-prompt')) console.log(l);
    }
  }, 500);
  setInterval(async () => {
    misses = (await bridgeUp()) ? 0 : misses + 1;
    if (misses >= 2) {
      console.log(`[probui] bridge stopped answering on ${base}; run watch again to restart it`);
      process.exit(1);
    }
  }, 5000);
}

const [cmd, ...rest] = process.argv.slice(2);
const { pos, flags } = parseFlags(rest);

if (cmd === '__launch') {
  const [bridge, log] = pos;
  const out = fs.openSync(log, 'a');
  const child = spawn(process.execPath, [bridge], { detached: true, stdio: ['ignore', out, out], env: process.env });
  child.unref();
  console.log(child.pid);
  process.exit(0);
} else if (cmd === 'watch') {
  await watch(flags);
} else if (cmd === 'status') {
  const [id, status] = pos;
  if (!id || !status) die('usage: status <eventId> <status> [--message text] [--file path] [--commit sha]');
  const body = { status };
  if (flags.message) body.message = flags.message;
  if (flags.file) body.filePath = flags.file;
  if (flags.commit) body.commit = flags.commit;
  await call('POST', `/ui-prompt/${encodeURIComponent(id)}/status`, body);
  console.log(`${id} -> ${status}`);
} else if (cmd === 'get') {
  if (!pos[0]) die('usage: get <eventId>');
  console.log(JSON.stringify(JSON.parse(await call('GET', `/ui-prompt/${encodeURIComponent(pos[0])}`)), null, 2));
} else if (cmd === 'screenshot') {
  const id = pos[0];
  if (!id) die('usage: screenshot <eventId> [--item i] [--out file.jpg]');
  const q = flags.item !== undefined ? `?item=${encodeURIComponent(flags.item)}` : '';
  const dataUrl = (await call('GET', `/ui-prompt/${encodeURIComponent(id)}/screenshot${q}`)).trim();
  const m = /^data:image\/(\w+);base64,(.+)$/s.exec(dataUrl);
  if (!m) die('the bridge did not return an image data URL');
  const out = path.resolve(flags.out || path.join(os.tmpdir(), `probui-${id}${q ? `-${flags.item}` : ''}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`));
  fs.writeFileSync(out, Buffer.from(m[2], 'base64'));
  console.log(out);
} else if (cmd === 'stop') {
  const pidFile = runFile('pid');
  if (!fs.existsSync(pidFile)) die(`no bridge started by watch on port ${port}`);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  try {
    process.kill(pid);
  } catch {}
  fs.rmSync(pidFile, { force: true });
  console.log(`stopped bridge pid ${pid}`);
} else {
  die('commands: watch, status, get, screenshot, stop');
}
