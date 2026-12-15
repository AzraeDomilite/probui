#!/usr/bin/env node
/*
 * ui-bridge: loopback HTTP bridge between the UiProbe overlay and Claude Code.
 *
 * Endpoints:
 *   POST /ui-prompt                  create an event, return 201 {eventId}
 *                                    schedules [ui-prompt] on stdout after a
 *                                    GRACE_MS delay so the client can cancel
 *   POST /ui-prompt/<id>/status      Claude pushes {status, message?, filePath?, commit?}
 *                                    status "question" + message asks the author
 *   POST /ui-prompt/<id>/reply       the author answers a question: {reply};
 *                                    emits [ui-prompt-reply] on stdout
 *   POST /ui-prompt/<id>/cancel      front cancels; if still inside the grace
 *                                    window, [ui-prompt] is never emitted and
 *                                    Claude never sees the prompt. If already
 *                                    dispatched, [ui-prompt-cancel] is emitted
 *                                    so Claude can bail out. Returns
 *                                    200 {eventId, canceled, inGrace}.
 *   GET  /ui-prompts                 list all events in memory (most recent first)
 *                                    without screenshots — used by the history
 *                                    panel of the UiProbe overlay.
 *   GET  /ui-prompts/events          SSE stream: one message per change of any
 *                                    event (same summary as in /ui-prompts)
 *   GET  /ui-prompt/<id>/events      SSE stream of status updates of one event
 *   GET  /ui-prompt/<id>             current state as JSON (simple polling)
 *   GET  /ui-prompt/<id>/screenshot  attached image as a data URL (text/plain);
 *                                    ?item=<i> for the capture of a block item
 *
 * Run: node ui-bridge.mjs
 * Env: UI_BRIDGE_PORT (8766), UI_BRIDGE_HOST (127.0.0.1), UI_BRIDGE_TOKEN,
 *      UI_BRIDGE_ORIGINS (replaces the CORS list; empty closes it),
 *      UI_BRIDGE_EXTRA_ORIGINS (appended to it).
 */

import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';

const PORT = Number(process.env.UI_BRIDGE_PORT) || 8766;
// Default binds to loopback. Any other host requires UI_BRIDGE_TOKEN.
const HOST = process.env.UI_BRIDGE_HOST || '127.0.0.1';
const TOKEN = process.env.UI_BRIDGE_TOKEN || '';
if (!['127.0.0.1', '::1', 'localhost'].includes(HOST) && !TOKEN) {
  process.stderr.write(`[ui-bridge] refusing to listen on ${HOST} without UI_BRIDGE_TOKEN\n`);
  process.exit(2);
}

const originList = (value) =>
  (value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

// Common dev-server ports: Vite (5173–5175 and preview 4173), CRA/Next (3000),
// VS Code Live Server (5500), generic container (8080); both localhost and
// 127.0.0.1 variants.
const DEFAULT_ORIGINS = [5173, 5174, 5175, 4173, 3000, 5500, 8080].flatMap((port) => [
  `http://localhost:${port}`,
  `http://127.0.0.1:${port}`,
]);
// UI_BRIDGE_ORIGINS, when set, replaces the default list: an empty value closes
// CORS (only a same-host relay, which sends no Origin, can then talk to the
// bridge). UI_BRIDGE_EXTRA_ORIGINS is appended in every case.
const ALLOWED_ORIGINS = new Set([
  ...(process.env.UI_BRIDGE_ORIGINS === undefined
    ? DEFAULT_ORIGINS
    : originList(process.env.UI_BRIDGE_ORIGINS)),
  ...originList(process.env.UI_BRIDGE_EXTRA_ORIGINS),
]);

// Volatile store; FIFO-trimmed to MAX_EVENTS. A restart wipes everything.
const EVENTS = new Map();
const MAX_EVENTS = 100;
const BODY_LIMIT = 4 * 1024 * 1024;
// Total for one event: its own screenshot and those of its items.
const SCREENSHOT_LIMIT = 3 * 1024 * 1024;
const MAX_ITEMS = 50;
const MAX_REPLIES = 20;
const COMMIT = /^[0-9a-f]{7,40}$/;
// Must match the popup's grace window (UiProbe.tsx SENT_GRACE_MS). Claude
// Code does not see the prompt until this delay has elapsed, so a cancel
// clicked within the window stops the dispatch entirely.
const GRACE_MS = 4000;
const HEARTBEAT_MS = 15000;

// Subscribers of GET /ui-prompts/events.
const STREAMS = new Set();

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const size = (value) =>
  Number.isInteger(value) && value >= 0 && value <= 100000 ? value : null;

function cleanViewport(value) {
  if (!value || typeof value !== 'object') return null;
  const w = size(value.w);
  const h = size(value.h);
  return w === null || h === null ? null : { w, h };
}

function cleanContext(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    theme: text(value.theme, 32),
    lang: text(value.lang, 32),
    viewport: cleanViewport(value.viewport),
    title: text(value.title, 200),
    path: text(value.path, 500),
  };
}

function cleanSource(value) {
  if (!value || typeof value !== 'object') return null;
  const source = {
    component: text(value.component, 100),
    file: text(value.file, 300),
    line: size(value.line),
  };
  return source.component || source.file ? source : null;
}

// `budget.left` is what remains of SCREENSHOT_LIMIT for this event: a capture
// that does not fit is dropped, the item stays.
function cleanScreenshot(value, budget) {
  if (typeof value !== 'string' || !value.startsWith('data:image/')) return null;
  if (value.length > budget.left) return null;
  budget.left -= value.length;
  return value;
}

function cleanItems(value, budget) {
  if (!Array.isArray(value)) return null;
  const items = value
    .slice(0, MAX_ITEMS)
    .filter((item) => item && typeof item === 'object' && typeof item.note === 'string' && item.note)
    .map((item) => ({
      note: text(item.note, 4000),
      selector: text(item.selector, 500),
      url: text(item.url, 500),
      excerpt: text(item.excerpt, 2000),
      source: cleanSource(item.source),
      screenshot: cleanScreenshot(item.screenshot, budget),
    }));
  return items.length > 0 ? items : null;
}

// What the history shows of an event: no excerpt, no image.
function summary(evt) {
  return {
    eventId: evt.eventId,
    t: evt.t,
    author: evt.author || '',
    prompt: evt.prompt,
    selector: evt.selector,
    url: evt.url,
    status: evt.status,
    message: evt.message,
    filePath: evt.filePath,
    commit: evt.commit,
    hasScreenshot: !!evt.screenshot,
    emitted: !!evt.emitted,
    context: evt.context,
    source: evt.source,
    items: evt.items
      ? evt.items.map((item) => ({
          note: item.note,
          selector: item.selector,
          url: item.url,
          source: item.source,
          hasScreenshot: !!item.screenshot,
        }))
      : null,
    replies: evt.replies,
  };
}

function sseWrite(res, data) {
  try {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  } catch {
    // socket closed on the client; cleaned up in req.on('close')
  }
}

// Every change of an event goes to its own subscribers (short form, as before)
// and to the global stream (full summary).
function publish(evt) {
  const state = {
    status: evt.status,
    message: evt.message,
    filePath: evt.filePath,
    commit: evt.commit,
    replies: evt.replies,
  };
  for (const res of evt.subscribers) sseWrite(res, state);
  const line = summary(evt);
  for (const res of STREAMS) sseWrite(res, line);
}

function emitNew(evt) {
  // The screenshot never goes to stdout (would flood the Claude chat). We expose
  // a bool instead, and Claude can fetch the image via GET /ui-prompt/<id>/screenshot.
  evt.emitted = true;
  // Flip the stored status from 'pending' to 'dispatched' so the history panel
  // can tell apart "waiting on the grace window" from "handed off to Claude".
  // Claude's own POST /status pushes (in_progress / editing / done / error)
  // override this value.
  if (evt.status === 'pending') evt.status = 'dispatched';
  const line = {
    eventId: evt.eventId,
    t: evt.t,
    author: evt.author,
    prompt: evt.prompt,
    selector: evt.selector,
    url: evt.url,
    excerpt: evt.excerpt,
    viewport: evt.viewport,
    hasScreenshot: !!evt.screenshot,
  };
  if (evt.context) line.context = evt.context;
  if (evt.source) line.source = evt.source;
  if (evt.items) {
    line.items = evt.items.map(({ screenshot, ...item }) => ({ ...item, hasScreenshot: !!screenshot }));
  }
  process.stdout.write(`[ui-prompt] ${JSON.stringify(line)}\n`);
  publish(evt);
}

function corsHeaders(origin) {
  if (!origin || !ALLOWED_ORIGINS.has(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Headers': 'content-type, authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Max-Age': '600',
  };
}

function checkToken(req, res, origin) {
  if (!TOKEN) return true; // auth off in loopback dev mode
  const match = /^Bearer\s+(.+)$/.exec(req.headers['authorization'] || '');
  const given = Buffer.from(match ? match[1] : '');
  const expected = Buffer.from(TOKEN);
  if (!match || given.length !== expected.length || !timingSafeEqual(given, expected)) {
    res.writeHead(401, { 'content-type': 'application/json', ...corsHeaders(origin) });
    res.end(JSON.stringify({ error: 'unauthorized' }));
    return false;
  }
  return true;
}

function readBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        req.destroy();
        reject(new Error('body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function respondJSON(res, code, data, origin) {
  res.writeHead(code, { 'content-type': 'application/json', ...corsHeaders(origin) });
  res.end(JSON.stringify(data));
}

// Parsed JSON object of the request, or null once an error answer was sent.
async function readJSON(req, res, origin, limit) {
  let body;
  try {
    body = await readBody(req, limit);
  } catch {
    respondJSON(res, 413, { error: 'body too large' }, origin);
    return null;
  }
  try {
    const data = JSON.parse(body);
    if (data && typeof data === 'object') return data;
    respondJSON(res, 400, { error: 'invalid JSON', detail: 'not an object' }, origin);
  } catch (err) {
    respondJSON(res, 400, { error: 'invalid JSON', detail: String(err) }, origin);
  }
  return null;
}

async function handleCreate(req, res, origin) {
  const data = await readJSON(req, res, origin);
  if (!data) return;
  const budget = { left: SCREENSHOT_LIMIT };
  const evt = {
    eventId: randomUUID(),
    t: new Date().toISOString(),
    author: text(data.author, 80),
    prompt: text(data.prompt, 4000),
    selector: text(data.selector, 500),
    url: text(data.url, 500),
    excerpt: text(data.excerpt, 2000),
    viewport: data.viewport && typeof data.viewport === 'object' ? data.viewport : null,
    screenshot: cleanScreenshot(data.screenshot, budget),
    context: cleanContext(data.context),
    source: cleanSource(data.source),
    items: cleanItems(data.items, budget),
    status: 'pending',
    message: '',
    filePath: '',
    commit: '',
    replies: [],
    createdAt: Date.now(),
    subscribers: [],
    emitted: false,
    dispatchTimer: null,
  };
  if (!evt.prompt) {
    return respondJSON(res, 400, { error: 'empty prompt' }, origin);
  }
  while (EVENTS.size >= MAX_EVENTS) {
    const oldestKey = EVENTS.keys().next().value;
    const ev = EVENTS.get(oldestKey);
    if (ev.dispatchTimer) clearTimeout(ev.dispatchTimer);
    for (const subscriber of ev.subscribers) {
      try {
        subscriber.end();
      } catch {
        /* ignore */
      }
    }
    EVENTS.delete(oldestKey);
  }
  EVENTS.set(evt.eventId, evt);
  // Delay the stdout emission so a cancel clicked within the grace window
  // prevents Claude Code from ever seeing the prompt.
  evt.dispatchTimer = setTimeout(() => {
    evt.dispatchTimer = null;
    if (evt.status === 'canceled') return;
    emitNew(evt);
  }, GRACE_MS);
  publish(evt);
  return respondJSON(res, 201, { eventId: evt.eventId }, origin);
}

async function handleStatus(evt, req, res, origin) {
  const data = await readJSON(req, res, origin, 64 * 1024);
  if (!data) return;
  if (typeof data.status === 'string') evt.status = data.status.slice(0, 32);
  if (typeof data.message === 'string') evt.message = data.message.slice(0, 1000);
  if (typeof data.filePath === 'string') evt.filePath = data.filePath.slice(0, 500);
  // The overlay offers to revert this commit: anything that is not a plain
  // hexadecimal hash is dropped.
  if (typeof data.commit === 'string' && COMMIT.test(data.commit)) evt.commit = data.commit;
  publish(evt);
  res.writeHead(204, corsHeaders(origin));
  res.end();
}

async function handleReply(evt, req, res, origin) {
  const data = await readJSON(req, res, origin, 64 * 1024);
  if (!data) return;
  const reply = text(data.reply, 4000).trim();
  if (!reply) return respondJSON(res, 400, { error: 'empty reply' }, origin);
  if (evt.status !== 'question') {
    return respondJSON(res, 409, { error: 'no question pending' }, origin);
  }
  const t = new Date().toISOString();
  evt.replies = [...evt.replies, { t, question: evt.message, reply }].slice(-MAX_REPLIES);
  evt.status = 'running';
  evt.message = '';
  process.stdout.write(
    `[ui-prompt-reply] ${JSON.stringify({ eventId: evt.eventId, t, author: evt.author, reply })}\n`,
  );
  publish(evt);
  return respondJSON(res, 200, { eventId: evt.eventId, replies: evt.replies.length }, origin);
}

function openSSE(req, res, origin, onClose) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    ...corsHeaders(origin),
  });
  req.on('close', onClose);
}

function handleSSE(evt, req, res, origin) {
  openSSE(req, res, origin, () => {
    evt.subscribers = evt.subscribers.filter((s) => s !== res);
  });
  sseWrite(res, {
    status: evt.status,
    message: evt.message,
    filePath: evt.filePath,
    commit: evt.commit,
    replies: evt.replies,
  });
  evt.subscribers.push(res);
}

function handleStream(req, res, origin) {
  openSSE(req, res, origin, () => STREAMS.delete(res));
  // A first comment so that the client (and any relay) sees the stream open.
  res.write(': connected\n\n');
  STREAMS.add(res);
}

function handleGetScreenshot(evt, item, res, origin) {
  const image = item === null ? evt.screenshot : evt.items?.[Number(item)]?.screenshot;
  if (!image) {
    return respondJSON(res, 404, { error: 'no screenshot for this event' }, origin);
  }
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', ...corsHeaders(origin) });
  res.end(image);
}

function handleList(res, origin) {
  // Most recent first ; screenshots are omitted (bulky). Only expose a bool
  // so the UI can show an icon when an image is available.
  const events = [...EVENTS.values()].sort((a, b) => b.createdAt - a.createdAt).map(summary);
  return respondJSON(res, 200, { events }, origin);
}

function handleCancel(evt, res, origin) {
  // Cancel during the grace window : clear the timer, mark the event as
  // canceled, and emit nothing on stdout (Claude never saw the prompt).
  // Cancel after dispatch : the event is already in Claude's hands, emit
  // [ui-prompt-cancel] so Claude can bail if it hasn't acted yet.
  if (evt.dispatchTimer) {
    clearTimeout(evt.dispatchTimer);
    evt.dispatchTimer = null;
  }
  evt.status = 'canceled';
  evt.message = 'canceled by user';
  publish(evt);
  if (evt.emitted) {
    process.stdout.write(
      `[ui-prompt-cancel] ${JSON.stringify({ eventId: evt.eventId, t: new Date().toISOString() })}\n`,
    );
  }
  // inGrace: Claude never saw the prompt, the sender may take it back.
  return respondJSON(res, 200, { eventId: evt.eventId, canceled: true, inGrace: !evt.emitted }, origin);
}

const regexEvent = /^\/ui-prompt\/([0-9a-f-]{32,36})(?:\/(status|reply|cancel|events|screenshot))?$/;

const server = http.createServer((req, res) => {
  const origin = req.headers.origin;
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(origin));
    res.end();
    return;
  }
  if (!checkToken(req, res, origin)) return;
  const { pathname, searchParams } = new URL(req.url || '/', 'http://bridge');
  if (req.method === 'POST' && pathname === '/ui-prompt') {
    void handleCreate(req, res, origin);
    return;
  }
  if (req.method === 'GET' && pathname === '/ui-prompts') {
    return handleList(res, origin);
  }
  if (req.method === 'GET' && pathname === '/ui-prompts/events') {
    return handleStream(req, res, origin);
  }
  const match = pathname.match(regexEvent);
  if (match) {
    const evt = EVENTS.get(match[1]);
    if (!evt) return respondJSON(res, 404, { error: 'unknown event' }, origin);
    const route = `${req.method} ${match[2] || ''}`;
    if (route === 'POST status') return void handleStatus(evt, req, res, origin);
    if (route === 'POST reply') return void handleReply(evt, req, res, origin);
    if (route === 'POST cancel') return handleCancel(evt, res, origin);
    if (route === 'GET events') return handleSSE(evt, req, res, origin);
    if (route === 'GET screenshot') {
      return handleGetScreenshot(evt, searchParams.get('item'), res, origin);
    }
    if (route === 'GET ') return respondJSON(res, 200, summary(evt), origin);
  }
  res.writeHead(404, corsHeaders(origin));
  res.end();
});

// Keeps idle streams open through proxies that close silent connections.
setInterval(() => {
  for (const res of STREAMS) {
    try {
      res.write(': ping\n\n');
    } catch {
      /* closed; removed on 'close' */
    }
  }
}, HEARTBEAT_MS).unref();

server.listen(PORT, HOST, () => {
  const auth = TOKEN ? 'token required' : 'no auth (loopback)';
  process.stderr.write(`[ui-bridge] listening on ${HOST}:${PORT} (${auth})\n`);
});
