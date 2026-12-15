/*
 * UiProbe: React overlay. Click (or tap) an element on the page, type a prompt,
 * press Cmd+Enter, and the payload is sent to `ui-bridge.mjs`, which emits it
 * on stdout for Claude Code. The history panel then follows live the status
 * Claude pushes back, lets the author answer a question Claude asks, and
 * offers to revert a change Claude committed. The host mounts it for
 * developers only, in a root of its own.
 *
 * Two modes: "code" sends each prompt at once; "todo" collects element + note
 * pairs in a list, sent later item by item or, as an option, as one block.
 *
 * Look: every colour and font lives in the stylesheet next to this file, as
 * --probui-* tokens; this file names classes only. Host specifics (CSRF token,
 * capture library) come in as props.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import './uiProbe.css';

// Default bridge URL comes from the build (VITE_UI_BRIDGE_URL) but the user
// can override it at runtime via the popup settings — persisted per browser.
const URL_BRIDGE_DEFAULT =
  (import.meta.env && (import.meta.env.VITE_UI_BRIDGE_URL as string | undefined)) ||
  'http://127.0.0.1:8766';
const KEY_PROMPTS = 'probui.recent_prompts.v1';
const KEY_CAPTURE = 'probui.capture_enabled.v1';
const KEY_AUTHOR = 'probui.author.v1';
const KEY_BRIDGE_URL = 'probui.bridge_url.v1';
const KEY_TOKEN = 'probui.token.v1';
const KEY_FLOW = 'probui.flow.v1';
const KEY_TODOS = 'probui.todos.v1';
const KEY_TODO_BLOCK = 'probui.todo_block.v1';

function bridgeFetch(
  bridgeUrl: string,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (token) headers.set('authorization', `Bearer ${token}`);
  return fetch(`${(bridgeUrl || URL_BRIDGE_DEFAULT).replace(/\/+$/, '')}${path}`, { ...init, headers });
}

// Django's default CSRF cookie. A host with another cookie name or another
// scheme gives its own reader as the `csrfToken` prop.
function cookieCsrfToken(): string | null {
  try {
    const match = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
    return match && match[1] ? decodeURIComponent(match[1]) : null;
  } catch {
    return null; // no cookie access, continue without CSRF
  }
}

// OAuth-backed deployment : the consumer (e.g. a site with session cookies)
// mounts probui with mode='oauth' and endpointBase pointing at a backend relay
// (same origin). The backend is trusted to inject `author` from the
// authenticated session before forwarding to the loopback bridge, so the
// client sends no token and no manual author.
function oauthFetch(
  endpointBase: string,
  path: string,
  init: RequestInit,
  csrfToken: () => string | null,
): Promise<Response> {
  const headers = new Headers(init.headers);
  // The header is required for POST by backends that check CSRF, harmless
  // for the others.
  const csrf = (init.method || 'GET').toUpperCase() !== 'GET' ? csrfToken() : null;
  if (csrf) headers.set('x-csrftoken', csrf);
  return fetch(`${endpointBase}${path}`, { ...init, headers, credentials: 'same-origin' });
}

// The capture function the host injects (the README names a library of this shape).
export type CaptureFn = (
  el: HTMLElement,
  opts?: { backgroundColor?: string | null; scale?: number; useCORS?: boolean },
) => Promise<HTMLCanvasElement>;

export interface UiProbeProps {
  // When 'oauth', probui POSTs to a same-origin relay (endpointBase) instead
  // of the loopback bridge. The relay is responsible for injecting `author`
  // from the authenticated session and forwarding to the real bridge. In
  // this mode the ⚙ bridge button, the author input, the bridge URL and the
  // token are hidden — nothing is user-configurable.
  mode?: 'loopback' | 'oauth';
  // Override the default endpoint. In mode='oauth' this is a relative path
  // on the same origin (e.g. "/api/tools"). In mode='loopback' it's a
  // full URL to a shared bridge, used as the compile-time fallback when the
  // user hasn't set one in the popup settings.
  endpointBase?: string;
  // Replaces the user-editable author field. Mainly useful in mode='oauth'
  // to display the logged-in user's identifier in the history, even though
  // it's the backend that actually stamps the event.
  authorOverride?: string;
  // mode='oauth' only: returns the CSRF token sent as X-CSRFToken on POST.
  // Default: the `csrftoken` cookie.
  csrfToken?: () => string | null;
  // Screenshots exist only when the host gives this loader of its capture
  // library, called on first use (the README shows the one-line loader).
  // The kit itself holds no such library and no address of one. Without it there is
  // no screenshot option at all and nothing is captured.
  loadCapture?: () => Promise<CaptureFn>;
}

const MAX_RECENT_PROMPTS = 10;
const HISTORY_POLL_MS = 2000;
// Pace of the watch kept on this tab's own prompts while the history is closed.
const WATCH_POLL_MS = 5000;
// A prompt the bridge does not list this long after its send is no longer watched.
const WATCH_LOST_MS = 10000;
// ui-bridge.mjs keeps only the first 4000 characters of a prompt.
const PROMPT_LIMIT = 4000;
const TODO_EXCERPT_CHARS = 300;
// ui-bridge.mjs keeps at most 50 items of a block.
const MAX_BLOCK_ITEMS = 50;
// Characters of data URL one request may carry: a relay in front of the bridge
// typically refuses a body over 2.5 MB.
const CAPTURE_BUDGET = 2_000_000;
const CAPTURE_MAX_SIDE = 1600;
const COMMIT = /^[0-9a-f]{7,40}$/;

export interface Source {
  component: string;
  file: string;
  line: number | null;
}

interface Selection {
  element: Element;
  selector: string;
  excerpt: string;
  rect: DOMRect;
  source: Source | null;
}

type State = 'idle' | 'sending' | 'sent' | 'error';
type Flow = 'code' | 'todo';
type Panel = 'history' | 'settings' | 'todo' | null;

// One side panel at a time: opening one closes the others, clicking the open one closes it.
export function togglePanel(cur: Panel, next: Exclude<Panel, null>): Panel {
  return cur === next ? null : next;
}

export interface TodoItem {
  note: string;
  selector: string;
  excerpt: string;
  url: string;
  source?: Source | null;
  // In memory only, never in localStorage (see the KEY_TODOS writer).
  screenshot?: string | null;
}

const TODO_BLOCK_HEAD = 'To-do list (';

// The text form of a block. The structured `items` of the payload carry the
// full detail; this text is what the history, a log and a listener that only
// reads `prompt` see. The bridge keeps PROMPT_LIMIT characters: a list that
// does not fit drops its HTML excerpts first, then is cut with a marker.
export function todoBlockPrompt(items: TodoItem[], pageUrl: string): string {
  const render = (withHtml: boolean) =>
    [
      `${TODO_BLOCK_HEAD}${items.length} item${items.length > 1 ? 's' : ''}). Handle every item; each one names the element it applies to.`,
      ...items.map((item, i) => {
        // Continuation lines of a multi-line note stay indented under their number.
        const lines = [`${i + 1}. ${item.note.replace(/\n/g, '\n   ')}`, `   element: ${item.selector}`];
        if (item.url !== pageUrl) lines.push(`   page: ${item.url}`);
        if (withHtml) {
          const html = item.excerpt.replace(/\s+/g, ' ');
          lines.push(`   html: ${html.length > TODO_EXCERPT_CHARS ? html.slice(0, TODO_EXCERPT_CHARS) + '…' : html}`);
        }
        return lines.join('\n');
      }),
    ].join('\n\n');
  for (const withHtml of [true, false]) {
    const text = render(withHtml);
    if (text.length <= PROMPT_LIMIT) return text;
  }
  const tail = '\n\n[cut: the full list is in the items field]';
  return render(false).slice(0, PROMPT_LIMIT - tail.length) + tail;
}

// The notes of a block prompt, one per entry and without their number; null
// when the prompt is not a block. Used for events that carry no `items`.
export function todoBlockNotes(prompt: string): string[] | null {
  if (!prompt.startsWith(TODO_BLOCK_HEAD)) return null;
  return prompt
    .split('\n')
    .filter((line) => /^\d+\. /.test(line))
    .map((line) => line.replace(/^\d+\. /, ''));
}

// Which captures of a block fit in one request, in list order. `bare` holds
// the 1-based numbers of the items sent without theirs.
export function fitScreenshots(items: TodoItem[], budget = CAPTURE_BUDGET): { items: TodoItem[]; bare: number[] } {
  let left = budget;
  const bare: number[] = [];
  const fitted = items.map((item, i) => {
    if (!item.screenshot) return item;
    if (item.screenshot.length <= left) {
      left -= item.screenshot.length;
      return item;
    }
    bare.push(i + 1);
    return { ...item, screenshot: null };
  });
  return { items: fitted, bare };
}

function FlowSwitch({ flow, onChange }: { flow: Flow; onChange: (flow: Flow) => void }) {
  return (
    <div role="radiogroup" aria-label="Probe mode" className="probui-row">
      <span className="probui-mono">mode</span>
      {(['code', 'todo'] as const).map((f) => (
        <button
          key={f}
          type="button"
          role="radio"
          aria-checked={flow === f}
          data-ui-probe
          onClick={() => onChange(f)}
          className="probui-nav"
        >
          {f}
        </button>
      ))}
    </div>
  );
}

interface HistoryItem {
  note: string;
  selector: string;
  url: string;
  hasScreenshot?: boolean;
}

interface HistoryReply {
  t: string;
  question: string;
  reply: string;
}

// Fields after `emitted` are missing from the answers of an older bridge.
interface HistoryEvent {
  eventId: string;
  t: string;
  author: string;
  prompt: string;
  selector: string;
  url: string;
  status: string;
  message: string;
  filePath: string;
  hasScreenshot: boolean;
  emitted: boolean;
  commit?: string;
  source?: Source | null;
  items?: HistoryItem[] | null;
  replies?: HistoryReply[];
}

// What a list send left at the bridge: one entry per prompt, with the items it carried.
interface SentPrompt {
  eventId: string;
  items: TodoItem[];
}

// Must match the bridge's GRACE_MS.
const SENT_GRACE_MS = 4000;

type Tone = 'waiting' | 'running' | 'question' | 'done' | 'error' | 'canceled';

// Pure helper for the status pill (the stylesheet colours each tone).
// waiting (cancel window), running (Claude acting), question (Claude waits for
// the author), done/error/canceled (terminal). Any custom status Claude pushes
// is shown verbatim with the 'running' tone.
function statusTone(status: string, emitted: boolean): { label: string; tone: Tone } {
  if (!emitted && status === 'pending') return { label: 'waiting', tone: 'waiting' };
  if (status === 'done' || status === 'ok') return { label: 'done', tone: 'done' };
  if (status === 'error') return { label: 'error', tone: 'error' };
  if (status === 'canceled') return { label: 'canceled', tone: 'canceled' };
  if (status === 'question') return { label: 'question', tone: 'question' };
  if (status === 'dispatched') return { label: 'running', tone: 'running' };
  return { label: status || 'running', tone: 'running' };
}

function buildSelector(el: Element): string {
  const parts: string[] = [];
  let cur: Element | null = el;
  let guard = 0;
  while (cur && cur !== document.body && guard++ < 8) {
    const node: Element = cur;
    if (node.id) {
      parts.unshift(`#${node.id}`);
      break;
    }
    const tag = node.tagName.toLowerCase();
    const parent: Element | null = node.parentElement;
    let piece = tag;
    if (parent) {
      const siblings: Element[] = Array.from(parent.children).filter(
        (c: Element) => c.tagName === node.tagName,
      );
      if (siblings.length > 1) {
        const i = siblings.indexOf(node) + 1;
        piece += `:nth-of-type(${i})`;
      }
    }
    const semanticClass = Array.from(node.classList).find(
      (c: string) => !/^[a-z-]+-/.test(c) && c.length < 32,
    );
    if (semanticClass) piece += `.${semanticClass}`;
    parts.unshift(piece);
    cur = parent;
  }
  return parts.join(' > ') || el.tagName.toLowerCase();
}

function htmlExcerpt(el: Element): string {
  const html = el.outerHTML;
  return html.length <= 1500 ? html : html.slice(0, 1500) + '…';
}

// What React's development build records on a fiber. Not in a production build.
interface DebugFiber {
  type?: unknown;
  return?: DebugFiber | null;
  _debugOwner?: DebugFiber | null;
  _debugSource?: { fileName?: string; lineNumber?: number } | null;
}

function componentName(type: unknown): string {
  if (typeof type === 'function') {
    const fn = type as { displayName?: string; name?: string };
    return fn.displayName || fn.name || '';
  }
  if (type && typeof type === 'object') {
    // memo() and forwardRef() wrap the function.
    const wrapped = type as { displayName?: string; type?: unknown; render?: unknown };
    return wrapped.displayName || componentName(wrapped.type ?? wrapped.render);
  }
  return '';
}

// The absolute path of the project, found by comparing where the dev server
// serves this module with where the compiler says it was written. Empty when
// the two do not line up (file names then stay absolute).
let projectRootCache: string | null = null;
function projectRoot(): string {
  if (projectRootCache === null) {
    projectRootCache = '';
    try {
      const here = (<i />) as unknown as { _source?: { fileName?: string } };
      const file = here._source?.fileName ?? '';
      const served = decodeURIComponent(new URL(import.meta.url).pathname);
      if (file && file.endsWith(served)) projectRootCache = file.slice(0, file.length - served.length + 1);
    } catch {
      /* not under a dev server */
    }
  }
  return projectRootCache;
}

// Dev server only: the component that rendered the element and the file and
// line where its JSX is written, read from the fiber React attaches to the
// DOM node. The nearest fiber with a recorded source wins, so plain DOM
// injected by a component reports the JSX that holds it.
function sourceOf(el: Element): Source | null {
  if (!(import.meta.env && import.meta.env.DEV)) return null;
  try {
    let fiber: DebugFiber | null = null;
    for (let node: Element | null = el; node && !fiber; node = node.parentElement) {
      const key = Object.keys(node).find((k) => k.startsWith('__reactFiber$'));
      if (key) fiber = (node as unknown as Record<string, DebugFiber>)[key] ?? null;
    }
    while (fiber && !fiber._debugSource?.fileName) fiber = fiber.return ?? null;
    if (!fiber || !fiber._debugSource?.fileName) return null;
    let owner = fiber._debugOwner ?? null;
    while (owner && !componentName(owner.type)) owner = owner._debugOwner ?? owner.return ?? null;
    const file = fiber._debugSource.fileName;
    const root = projectRoot();
    return {
      component: owner ? componentName(owner.type) : '',
      file: root && file.startsWith(root) ? file.slice(root.length) : file,
      line: fiber._debugSource.lineNumber ?? null,
    };
  } catch {
    return null;
  }
}

function sourceLabel(source: Source): string {
  return `${source.component ? source.component + ' · ' : ''}${source.file}${source.line ? ':' + source.line : ''}`;
}

// Theme, language and size of the page as the author sees it.
function displayContext() {
  const html = document.documentElement;
  const dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  return {
    theme: html.getAttribute('data-theme') || (dark ? 'dark' : 'light'),
    lang: html.lang || '',
    viewport: { w: window.innerWidth, h: window.innerHeight },
    title: document.title,
    path: window.location.pathname + window.location.search,
  };
}

function firstChildElement(el: Element): Element | null {
  for (const child of Array.from(el.children)) {
    if (!(child instanceof Element)) continue;
    if (child.closest('[data-ui-probe]')) continue;
    return child;
  }
  return null;
}

function navigableParent(el: Element): Element | null {
  const parent = el.parentElement;
  if (!parent || parent === document.body || parent === document.documentElement) return null;
  return parent;
}

function selectionFrom(el: Element): Selection {
  return {
    element: el,
    selector: buildSelector(el),
    excerpt: htmlExcerpt(el),
    rect: el.getBoundingClientRect(),
    source: sourceOf(el),
  };
}

function readLocalStorage<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeLocalStorage<T>(key: string, value: T): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* no quota, no storage, ignore */
  }
}

// A JPEG has no transparency: the capture is painted over the first opaque
// background found behind the element.
function opaqueBackground(el: Element): string {
  for (let node: Element | null = el; node; node = node.parentElement) {
    const color = window.getComputedStyle(node).backgroundColor;
    if (color && color !== 'transparent' && !/,\s*0\)$/.test(color)) return color;
  }
  return 'white';
}

// A compressed JPEG data URL of the element, or null (capture failed, or the
// image alone is over what one request may carry).
async function captureElement(el: Element, load: () => Promise<CaptureFn>): Promise<string | null> {
  if (!(el instanceof HTMLElement)) return null;
  try {
    const shoot = await load();
    const rect = el.getBoundingClientRect();
    const scale = Math.min(1, CAPTURE_MAX_SIDE / Math.max(rect.width, rect.height, 1));
    const canvas = await shoot(el, { backgroundColor: opaqueBackground(el), scale, useCORS: true });
    const image = canvas.toDataURL('image/jpeg', 0.7);
    return image.length <= CAPTURE_BUDGET ? image : null;
  } catch (err) {
    console.warn('[probui] capture failed', err);
    return null;
  }
}

function eventIdOf(response: Response): Promise<string> {
  return response
    .json()
    .then((body: { eventId?: string }) => body.eventId ?? '')
    .catch(() => '');
}

// Reads a server-sent event stream from a fetch body (EventSource cannot send
// the Authorization header a shared bridge asks for). Resolves when it ends.
async function readEventStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (evt: HistoryEvent) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    const messages = buffer.split('\n\n');
    buffer = messages.pop() ?? '';
    for (const message of messages) {
      const data = message
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('\n');
      if (!data) continue; // a comment: connection notice or heartbeat
      try {
        const evt = JSON.parse(data) as HistoryEvent;
        if (evt && typeof evt.eventId === 'string') onEvent(evt);
      } catch {
        /* not an event summary */
      }
    }
  }
}

const TERMINAL = new Set(['done', 'ok', 'error', 'canceled']);

// Keeps a view of the bridge's events up to date: the list once, then the
// event stream; if the stream cannot be opened or breaks, the list again
// every `pollMs`. Returns the function that stops it.
function followEvents(
  doFetch: (path: string, init?: RequestInit) => Promise<Response>,
  pollMs: number,
  onList: (events: HistoryEvent[]) => void,
  onEvent: (evt: HistoryEvent) => void,
): () => void {
  let alive = true;
  let poll = 0;
  const abort = new AbortController();
  const load = async () => {
    try {
      const resp = await doFetch('/ui-prompts');
      if (!resp.ok) return;
      const body = (await resp.json()) as { events?: HistoryEvent[] };
      if (alive) onList(body.events ?? []);
    } catch {
      /* bridge down : keep previous snapshot */
    }
  };
  const follow = async () => {
    try {
      const resp = await doFetch('/ui-prompts/events', { signal: abort.signal });
      const type = resp.headers.get('content-type') ?? '';
      if (!resp.ok || !resp.body || !type.includes('text/event-stream')) throw new Error('no stream');
      // What changed between the first load and the opening of the stream.
      void load();
      await readEventStream(resp.body, (evt) => {
        if (alive) onEvent(evt);
      });
    } catch {
      /* no stream: polling below */
    }
    if (alive) poll = window.setInterval(load, pollMs);
  };
  void load();
  void follow();
  return () => {
    alive = false;
    abort.abort();
    window.clearInterval(poll);
  };
}

function Outline({ rect }: { rect: DOMRect }) {
  return (
    <div
      aria-hidden
      className="probui-outline"
      style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height }}
    />
  );
}

// Answer box under a question Claude asked about an event.
function ReplyBox({ onReply }: { onReply: (reply: string) => Promise<boolean> }) {
  const [reply, setReply] = useState('');
  const [state, setState] = useState<'idle' | 'sending' | 'error'>('idle');
  const submit = async () => {
    if (!reply.trim() || state === 'sending') return;
    setState('sending');
    setState((await onReply(reply.trim())) ? 'idle' : 'error');
  };
  return (
    <div className="probui-row">
      <textarea
        data-ui-probe
        aria-label="Answer to Claude"
        className="probui-field"
        rows={2}
        value={reply}
        onChange={(e) => setReply(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') void submit();
        }}
        placeholder={state === 'error' ? 'The answer did not go through, try again' : 'Your answer'}
      />
      <button
        type="button"
        data-ui-probe
        className="probui-btn probui-btn-primary"
        disabled={!reply.trim() || state === 'sending'}
        onClick={() => void submit()}
      >
        reply
      </button>
    </div>
  );
}

export function UiProbe({
  mode = 'loopback',
  endpointBase,
  authorOverride,
  csrfToken = cookieCsrfToken,
  loadCapture,
}: UiProbeProps = {}) {
  const [active, setActive] = useState(false);
  const [hover, setHover] = useState<Element | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [prompt, setPrompt] = useState('');
  const [state, setState] = useState<State>('idle');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [captureOn, setCaptureOn] = useState(() => readLocalStorage<boolean>(KEY_CAPTURE, false));
  const capture = !!loadCapture && captureOn;
  const [recent, setRecents] = useState<string[]>(() => readLocalStorage<string[]>(KEY_PROMPTS, []));
  const [flow, setFlow] = useState<Flow>(() => readLocalStorage<Flow>(KEY_FLOW, 'code'));
  const [todos, setTodos] = useState<TodoItem[]>(() => readLocalStorage<TodoItem[]>(KEY_TODOS, []));
  const [todoBlock, setTodoBlock] = useState(() => readLocalStorage<boolean>(KEY_TODO_BLOCK, false));
  const [todoState, setTodoState] = useState<State>('idle');
  const [todoMessage, setTodoMessage] = useState('');
  const [sentBatch, setSentBatch] = useState<SentPrompt[] | null>(null);
  const [authorLocal, setAuthorLocal] = useState(() => readLocalStorage<string>(KEY_AUTHOR, ''));
  const author = authorOverride ?? authorLocal;
  const setAuthor = setAuthorLocal;
  const [bridgeUrl, setBridgeUrl] = useState(() => readLocalStorage<string>(KEY_BRIDGE_URL, ''));
  const [token, setToken] = useState(() => readLocalStorage<string>(KEY_TOKEN, ''));
  const base = (endpointBase || '').replace(/\/+$/, '');

  const doFetch = useCallback(
    (path: string, init: RequestInit = {}) =>
      mode === 'oauth'
        ? oauthFetch(base, path, init, csrfToken)
        : bridgeFetch(bridgeUrl || base, token, path, init),
    [mode, base, bridgeUrl, token, csrfToken],
  );
  const [eventId, setEventId] = useState<string | null>(null);
  const [rectTick, setRectTick] = useState(0);
  // One side panel at a time: they all open at the same spot.
  const [panel, setPanel] = useState<Panel>(null);
  const [historyEvents, setHistoryEvents] = useState<HistoryEvent[]>([]);
  const [historyNote, setHistoryNote] = useState('');
  // The prompts this tab sent, with the time of their send: they are watched
  // until they end, history open or not, so that a question is not missed.
  const [ownSent, setOwnSent] = useState<Record<string, number>>({});
  const trackSent = useCallback((ids: string[]) => {
    const now = Date.now();
    setOwnSent((own) => ({ ...own, ...Object.fromEntries(ids.filter(Boolean).map((id) => [id, now])) }));
  }, []);
  const historyRef = useRef<HTMLElement>(null);
  const scrolledToQuestion = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // A tap selects on pointerup; the click the browser sends after it must not
  // reach the page (it would follow a link). Swallowed until this timestamp.
  const swallowClickUntil = useRef(0);

  useEffect(() => {
    writeLocalStorage(KEY_CAPTURE, captureOn);
  }, [captureOn]);

  useEffect(() => {
    writeLocalStorage(KEY_AUTHOR, author);
  }, [author]);

  useEffect(() => {
    writeLocalStorage(KEY_BRIDGE_URL, bridgeUrl);
  }, [bridgeUrl]);

  useEffect(() => {
    writeLocalStorage(KEY_TOKEN, token);
  }, [token]);

  useEffect(() => {
    writeLocalStorage(KEY_FLOW, flow);
  }, [flow]);

  // Screenshots stay in memory: a full localStorage makes every later write
  // fail silently, and the list would stop being saved.
  useEffect(() => {
    writeLocalStorage(
      KEY_TODOS,
      todos.map(({ screenshot: _dropped, ...item }) => item),
    );
  }, [todos]);

  useEffect(() => {
    writeLocalStorage(KEY_TODO_BLOCK, todoBlock);
  }, [todoBlock]);

  useEffect(() => {
    const kd = (e: KeyboardEvent) => {
      if (e.altKey && (e.key === 'U' || e.key === 'u')) {
        setActive((v) => !v);
        setSelection(null);
        setEventId(null);
        setState('idle');
      }
      if (e.key === 'Escape') {
        setActive(false);
        setSelection(null);
        setHover(null);
      }
    };
    const swallow = (e: MouseEvent) => {
      if (Date.now() >= swallowClickUntil.current) return;
      if (e.target instanceof Element && e.target.closest('[data-ui-probe]')) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('keydown', kd);
    window.addEventListener('click', swallow, true);
    return () => {
      window.removeEventListener('keydown', kd);
      window.removeEventListener('click', swallow, true);
    };
  }, []);

  useEffect(() => {
    if (!active || selection) return;
    const pageElementAt = (e: MouseEvent): Element | null => {
      const target = document.elementFromPoint(e.clientX, e.clientY);
      return !target || target.closest('[data-ui-probe]') ? null : target;
    };
    let touchStart: { x: number; y: number } | null = null;
    function onMove(e: PointerEvent) {
      // A finger does not hover: its tap selects (onUp).
      if (e.pointerType === 'touch') return;
      const target = pageElementAt(e);
      if (target) setHover(target);
    }
    function onDown(e: PointerEvent) {
      touchStart = e.pointerType === 'touch' ? { x: e.clientX, y: e.clientY } : null;
    }
    // Touch: some phone browsers send no click for an element that has no
    // handler of its own, so the tap is read from the pointer events. A
    // scroll ends in pointercancel, never here.
    function onUp(e: PointerEvent) {
      if (e.pointerType !== 'touch' || !touchStart) return;
      const moved = Math.hypot(e.clientX - touchStart.x, e.clientY - touchStart.y);
      touchStart = null;
      const target = moved > 10 ? null : pageElementAt(e);
      if (!target) return;
      swallowClickUntil.current = Date.now() + 700;
      setSelection(selectionFrom(target));
      setHover(null);
    }
    function onClick(e: MouseEvent) {
      if (Date.now() < swallowClickUntil.current) return;
      const target = pageElementAt(e);
      if (!target) return;
      e.preventDefault();
      e.stopPropagation();
      setSelection(selectionFrom(target));
      setHover(null);
    }
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('click', onClick, true);
    };
  }, [active, selection]);

  useEffect(() => {
    if (selection && textareaRef.current) textareaRef.current.focus();
  }, [selection]);

  // Keep the outline's rect in sync with scroll, resize and parent/child jumps.
  useEffect(() => {
    if (!selection) return;
    const update = () => setRectTick((n) => n + 1);
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
    };
  }, [selection]);

  const currentRect = useMemo(() => {
    if (!selection) return null;
    void rectTick;
    return selection.element.getBoundingClientRect();
  }, [selection, rectTick]);

  const goToParent = useCallback(() => {
    if (!selection) return;
    const parent = navigableParent(selection.element);
    if (parent) setSelection(selectionFrom(parent));
  }, [selection]);

  const goToChild = useCallback(() => {
    if (!selection) return;
    const child = firstChildElement(selection.element);
    if (child) setSelection(selectionFrom(child));
  }, [selection]);

  const postPrompt = useCallback(
    (fields: {
      prompt: string;
      selector: string;
      url: string;
      excerpt: string;
      screenshot?: string | null;
      source?: Source | null;
      items?: TodoItem[];
    }) =>
      doFetch('/ui-prompt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          author: author.trim(),
          viewport: { w: window.innerWidth, h: window.innerHeight },
          context: displayContext(),
          screenshot: null,
          ...fields,
        }),
      }),
    [author, doFetch],
  );

  const send = useCallback(async () => {
    if (!selection || !prompt.trim()) return;
    setState('sending');
    setErrorMsg(null);
    setEventId(null);
    let dataURL: string | null = null;
    if (capture && loadCapture) {
      dataURL = await captureElement(selection.element, loadCapture);
    }
    try {
      const response = await postPrompt({
        prompt: prompt.trim(),
        selector: selection.selector,
        url: window.location.href,
        excerpt: selection.excerpt,
        source: selection.source,
        screenshot: dataURL,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = (await response.json()) as { eventId?: string };
      const next = [prompt.trim(), ...recent.filter((p) => p !== prompt.trim())].slice(
        0,
        MAX_RECENT_PROMPTS,
      );
      setRecents(next);
      writeLocalStorage(KEY_PROMPTS, next);
      // Grace window: the card stays visible for a few seconds with a cancel
      // button, so the user can undo an unintended send. After the delay the
      // popup closes and the probe switches off on its own.
      if (body.eventId) {
        setEventId(body.eventId);
        trackSent([body.eventId]);
      }
      setState('sent');
    } catch (e: unknown) {
      setState('error');
      setErrorMsg(String(e));
    }
  }, [selection, prompt, capture, loadCapture, recent, postPrompt, trackSent]);

  // Todo mode: the note joins the list and the probe stays on for the next
  // element. The screenshot is taken now, while the element is still there.
  const addTodo = useCallback(async () => {
    if (!selection || !prompt.trim()) return;
    const item: TodoItem = {
      note: prompt.trim(),
      selector: selection.selector,
      excerpt: selection.excerpt,
      url: window.location.href,
      source: selection.source,
    };
    let missed = false;
    if (capture && loadCapture) {
      setState('sending');
      item.screenshot = await captureElement(selection.element, loadCapture);
      missed = !item.screenshot;
      setState('idle');
    }
    setTodos((list) => [...list, item]);
    setSelection(null);
    setPrompt('');
    setTodoState(missed ? 'error' : 'idle');
    setTodoMessage(missed ? 'last item added without its screenshot (capture failed or too large)' : '');
  }, [selection, prompt, capture, loadCapture]);

  const sendTodos = useCallback(async () => {
    if (todos.length === 0) return;
    setTodoState('sending');
    setTodoMessage('');
    setSentBatch(null);
    const batch: SentPrompt[] = [];
    let sent = 0;
    let remark = '';
    try {
      if (todoBlock) {
        const pageUrl = window.location.href;
        const list = todos.slice(0, MAX_BLOCK_ITEMS);
        const fitted = fitScreenshots(list);
        const response = await postPrompt({
          prompt: todoBlockPrompt(list, pageUrl),
          selector: list.length === 1 && list[0] ? list[0].selector : `to-do list (${list.length} items)`,
          url: pageUrl,
          excerpt: '',
          items: fitted.items,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        batch.push({ eventId: await eventIdOf(response), items: list });
        sent = list.length;
        if (fitted.bare.length > 0) remark += `; over the size budget, sent without screenshot: ${fitted.bare.join(', ')}`;
        if (todos.length > sent) remark += `; a block holds ${MAX_BLOCK_ITEMS} items, the rest stays in the list`;
      } else {
        for (const item of todos) {
          const response = await postPrompt({
            prompt: item.note,
            selector: item.selector,
            url: item.url,
            excerpt: item.excerpt,
            source: item.source,
            screenshot: item.screenshot ?? null,
          });
          if (!response.ok) throw new Error(`HTTP ${response.status} at item ${sent + 1}`);
          batch.push({ eventId: await eventIdOf(response), items: [item] });
          sent += 1;
        }
      }
      setTodoState('sent');
      setTodoMessage((todoBlock ? `sent ${sent} item${sent > 1 ? 's' : ''} as one prompt` : `sent ${sent} prompt${sent > 1 ? 's' : ''}`) + remark);
      // Their progress is followed in the history.
      setPanel('history');
    } catch (e: unknown) {
      setTodoState('error');
      setTodoMessage(String(e));
    } finally {
      // What already went out leaves the list, so a retry never sends it twice.
      setTodos((list) => list.slice(sent));
      if (batch.length > 0) setSentBatch(batch);
      trackSent(batch.map((sentPrompt) => sentPrompt.eventId));
    }
  }, [todos, todoBlock, postPrompt]);

  // The cancel offer of a list send lasts as long as the bridge holds the prompts back.
  useEffect(() => {
    if (!sentBatch) return;
    const t = window.setTimeout(() => setSentBatch(null), SENT_GRACE_MS);
    return () => window.clearTimeout(t);
  }, [sentBatch]);

  // Cancels every prompt of the last list send. Only the items the bridge
  // confirms it never dispatched go back to the list.
  const cancelBatch = useCallback(async () => {
    if (!sentBatch) return;
    setSentBatch(null);
    const outcomes = await Promise.all(
      sentBatch.map(async (sentPrompt) => {
        try {
          const response = await doFetch(`/ui-prompt/${sentPrompt.eventId}/cancel`, { method: 'POST' });
          const body = (await response.json()) as { inGrace?: boolean };
          return response.ok && body.inGrace === true;
        } catch {
          return false; // unreachable, or a bridge that does not say: assume dispatched
        }
      }),
    );
    const back = sentBatch.filter((_, i) => outcomes[i]).flatMap((sentPrompt) => sentPrompt.items);
    const late = outcomes.filter((inGrace) => !inGrace).length;
    setTodos((list) => [...back, ...list]);
    setTodoState(late > 0 ? 'error' : 'idle');
    setTodoMessage(
      `canceled: ${back.length} item${back.length > 1 ? 's' : ''} back in the list` +
        (late > 0 ? `; ${late} prompt${late > 1 ? 's' : ''} had already reached Claude and stay out` : ''),
    );
    setPanel('todo');
  }, [sentBatch, doFetch]);

  const resetAll = useCallback(() => {
    setSelection(null);
    setPrompt('');
    setState('idle');
    setEventId(null);
    setErrorMsg(null);
    setActive(false);
  }, []);

  const cancelSend = useCallback(async () => {
    if (eventId) {
      try {
        const response = await doFetch(`/ui-prompt/${eventId}/cancel`, { method: 'POST' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
      } catch (e: unknown) {
        // The prompt is still on its way: say so, do not close as if it were taken back.
        setState('error');
        setErrorMsg(`cancel failed (${String(e)}): the prompt is still sent`);
        return;
      }
    }
    resetAll();
  }, [eventId, resetAll, doFetch]);

  // Auto-close after the grace window if the user doesn't cancel.
  useEffect(() => {
    if (state !== 'sent') return;
    const t = window.setTimeout(resetAll, SENT_GRACE_MS);
    return () => window.clearTimeout(t);
  }, [state, resetAll]);

  const closePopup = useCallback(() => {
    setSelection(null);
    setPrompt('');
    setState('idle');
    setEventId(null);
    setErrorMsg(null);
  }, []);

  const showEvents = useCallback((events: HistoryEvent[]) => {
    setHistoryEvents(events);
    // Forget the prompts the bridge no longer knows (restart, or pushed out of its memory).
    setOwnSent((own) => {
      const kept = Object.entries(own).filter(
        ([id, sentAt]) => events.some((evt) => evt.eventId === id) || Date.now() - sentAt < WATCH_LOST_MS,
      );
      return kept.length === Object.keys(own).length ? own : Object.fromEntries(kept);
    });
  }, []);
  const mergeEvent = useCallback((evt: HistoryEvent) => {
    setHistoryEvents((list) =>
      list.some((e) => e.eventId === evt.eventId)
        ? list.map((e) => (e.eventId === evt.eventId ? evt : e))
        : [evt, ...list],
    );
  }, []);

  // While the history panel is open, follow the bridge's event stream: each
  // change Claude pushes shows at once. If the stream cannot be opened or
  // breaks, fall back to polling the list every 2 s.
  useEffect(() => {
    if (panel !== 'history') return;
    return followEvents(doFetch, HISTORY_POLL_MS, showEvents, mergeEvent);
  }, [panel, doFetch, showEvents, mergeEvent]);

  // Own prompts that have not ended yet, and those among them where Claude
  // waits for an answer.
  const ownEvents = historyEvents.filter((evt) => evt.eventId in ownSent);
  const inFlight =
    Object.keys(ownSent).length > ownEvents.length || ownEvents.some((evt) => !TERMINAL.has(evt.status));
  const questions = ownEvents.filter((evt) => evt.status === 'question').length;

  // History closed: the same follow goes on, at a slower pace when polling,
  // for as long as one of this tab's prompts is in flight.
  useEffect(() => {
    if (panel === 'history' || !inFlight) return;
    return followEvents(doFetch, WATCH_POLL_MS, showEvents, mergeEvent);
  }, [panel, inFlight, doFetch, showEvents, mergeEvent]);

  // Opening the history brings the first pending question into view.
  useEffect(() => {
    if (panel !== 'history') {
      scrolledToQuestion.current = false;
      return;
    }
    if (scrolledToQuestion.current || historyEvents.length === 0) return;
    scrolledToQuestion.current = true;
    historyRef.current?.querySelector('[data-tone="question"]')?.scrollIntoView({ block: 'nearest' });
  }, [panel, historyEvents]);

  const sendReply = useCallback(
    async (id: string, reply: string) => {
      try {
        const response = await doFetch(`/ui-prompt/${id}/reply`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ reply }),
        });
        return response.ok;
      } catch {
        return false;
      }
    },
    [doFetch],
  );

  // A revert is a new prompt: Claude undoes the commit, and its own event
  // shows in the history like any other.
  const revert = useCallback(
    async (evt: HistoryEvent) => {
      const commit = evt.commit ?? '';
      if (!COMMIT.test(commit)) return;
      if (!window.confirm(`Ask Claude to revert commit ${commit}?`)) return;
      try {
        const response = await postPrompt({
          prompt: `Revert commit ${commit} (probe event ${evt.eventId}): undo that change and nothing else.`,
          selector: evt.selector,
          url: evt.url,
          excerpt: '',
        });
        setHistoryNote(response.ok ? '' : `revert not sent: HTTP ${response.status}`);
        if (response.ok) trackSent([await eventIdOf(response)]);
      } catch (e: unknown) {
        setHistoryNote(`revert not sent: ${String(e)}`);
      }
    },
    [postPrompt, trackSent],
  );

  const batchBanner = sentBatch && (
    <div className="probui-banner probui-row probui-between" role="status">
      <span className="probui-grow">List sent. Cancel takes back what Claude has not received yet.</span>
      <button type="button" data-ui-probe className="probui-btn probui-btn-danger" onClick={() => void cancelBatch()}>
        cancel all
      </button>
    </div>
  );

  return (
    <div data-ui-probe className="probui">
      <div className="probui-dock">
        <button
          type="button"
          data-ui-probe
          className="probui-dock-btn"
          aria-pressed={active}
          onClick={() => setActive((v) => !v)}
          title="Alt+U: toggle UI probe"
        >
          {active ? '⏻ probe on' : '◉ probe UI'}
        </button>
        <button
          type="button"
          data-ui-probe
          className="probui-dock-btn"
          aria-pressed={panel === 'history'}
          onClick={() => setPanel((cur) => togglePanel(cur, 'history'))}
          title="Toggle the history panel"
          aria-label={
            questions > 0
              ? `History, ${questions} question${questions > 1 ? 's' : ''} waiting for your answer`
              : 'History'
          }
        >
          ≡ history
          {questions > 0 && (
            <span className="probui-badge" aria-hidden>
              {questions}
            </span>
          )}
        </button>
        {mode !== 'oauth' && (
          <button
            type="button"
            data-ui-probe
            className="probui-dock-btn"
            aria-pressed={panel === 'settings'}
            onClick={() => setPanel((cur) => togglePanel(cur, 'settings'))}
            title="Bridge URL and token"
          >
            ⚙ bridge
          </button>
        )}
        <button
          type="button"
          data-ui-probe
          className="probui-dock-btn"
          aria-pressed={panel === 'todo'}
          onClick={() => setPanel((cur) => togglePanel(cur, 'todo'))}
          title="Probe mode and to-do list"
        >
          {flow === 'todo' ? `☑ todo · ${todos.length}` : '◇ code'}
        </button>
      </div>
      {panel === 'todo' && (
        <aside data-ui-probe role="dialog" aria-label="UI probe to-do list" className="probui-panel">
          <header className="probui-row probui-between">
            <FlowSwitch flow={flow} onChange={setFlow} />
            <button type="button" data-ui-probe className="probui-btn probui-btn-small" onClick={() => setPanel(null)}>
              close
            </button>
          </header>
          {batchBanner}
          <p className="probui-note">
            {flow === 'code'
              ? 'Code: each prompt goes to Claude as soon as you send it.'
              : 'Todo: click an element, write a note, add it to the list; send the list when ready.'}
          </p>
          {todos.length === 0 ? (
            <p className="probui-note probui-note-soft">The list is empty.</p>
          ) : (
            <ol className="probui-list">
              {todos.map((item, i) => (
                <li key={i}>
                  <div className="probui-row">
                    <span className="probui-grow probui-text">{item.note}</span>
                    <button
                      type="button"
                      data-ui-probe
                      className="probui-nav"
                      onClick={() => setTodos((list) => list.filter((_, j) => j !== i))}
                      disabled={todoState === 'sending'}
                      aria-label={`Remove item ${i + 1}`}
                      title="Remove"
                    >
                      ✕
                    </button>
                  </div>
                  <div className="probui-mono">{item.selector}</div>
                  {item.screenshot && (
                    <img className="probui-thumb" src={item.screenshot} alt={`Screenshot of item ${i + 1}`} />
                  )}
                </li>
              ))}
            </ol>
          )}
          {loadCapture && (
            <p className="probui-note probui-note-soft">
              Screenshots are kept in memory only: after a page reload the list is still here, without them.
            </p>
          )}
          <label className="probui-check">
            <input
              type="checkbox"
              data-ui-probe
              checked={todoBlock}
              onChange={(e) => setTodoBlock(e.target.checked)}
            />
            Send the whole list as one block (a single prompt)
          </label>
          <div className="probui-row probui-between">
            <span className="probui-status probui-grow" data-state={todoState}>
              {todoState === 'sending' ? 'sending…' : todoMessage}
            </span>
            <button
              type="button"
              data-ui-probe
              className="probui-btn"
              onClick={() => setTodos([])}
              disabled={todos.length === 0 || todoState === 'sending'}
            >
              clear
            </button>
            <button
              type="button"
              data-ui-probe
              className="probui-btn probui-btn-primary"
              onClick={() => void sendTodos()}
              disabled={todos.length === 0 || todoState === 'sending'}
            >
              send list
            </button>
          </div>
        </aside>
      )}
      {panel === 'settings' && (
        <aside data-ui-probe role="dialog" aria-label="UI probe bridge settings" className="probui-panel">
          <header className="probui-row probui-between">
            <span className="probui-title">Bridge connection</span>
            <button type="button" data-ui-probe className="probui-btn probui-btn-small" onClick={() => setPanel(null)}>
              close
            </button>
          </header>
          <label className="probui-label">
            <span>bridge URL (overrides VITE_UI_BRIDGE_URL)</span>
            <input
              type="text"
              data-ui-probe
              className="probui-field"
              value={bridgeUrl}
              onChange={(e) => setBridgeUrl(e.target.value)}
              placeholder={base || URL_BRIDGE_DEFAULT}
            />
          </label>
          <label className="probui-label">
            <span>token (sent as Authorization: Bearer ...)</span>
            <input
              type="password"
              data-ui-probe
              className="probui-field"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="leave empty if the bridge has no auth"
              autoComplete="off"
            />
          </label>
          <p className="probui-note probui-note-soft">
            Values are persisted in localStorage per browser. Leave the URL
            empty to fall back to the compile-time default.
          </p>
        </aside>
      )}
      {panel === 'history' && (
        <aside ref={historyRef} data-ui-probe role="dialog" aria-label="UI probe history" className="probui-panel">
          <header className="probui-row probui-between">
            <span className="probui-title">History · {historyEvents.length}</span>
            <button type="button" data-ui-probe className="probui-btn probui-btn-small" onClick={() => setPanel(null)}>
              close
            </button>
          </header>
          {batchBanner}
          {historyNote && (
            <p className="probui-status" data-state="error">
              {historyNote}
            </p>
          )}
          {historyEvents.length === 0 ? (
            <p className="probui-note">No events yet — send one from the UI probe.</p>
          ) : (
            <ul className="probui-list probui-list-plain">
              {historyEvents.map((evt) => {
                const tone = statusTone(evt.status, evt.emitted);
                const notes = evt.items?.map((item) => item.note) ?? todoBlockNotes(evt.prompt);
                const commit = evt.commit ?? '';
                return (
                  <li key={evt.eventId} className="probui-event" data-tone={tone.tone}>
                    <div className="probui-row probui-row-wrap">
                      <span className="probui-pill">{tone.label}</span>
                      <time dateTime={evt.t} className="probui-mono">
                        {new Date(evt.t).toLocaleTimeString()}
                      </time>
                      <span
                        className={`probui-mono ${evt.author ? 'probui-ink' : 'probui-note-soft'}`}
                        title={evt.author ? 'author' : 'no author set'}
                      >
                        {evt.author || 'anonymous'}
                      </span>
                      {(evt.hasScreenshot || evt.items?.some((item) => item.hasScreenshot)) && (
                        <span className="probui-mono" title="screenshot attached">
                          📷
                        </span>
                      )}
                    </div>
                    {notes ? (
                      <ol className="probui-list">
                        {notes.map((note, i) => (
                          <li key={i} className="probui-text">
                            {note.length > 120 ? note.slice(0, 119) + '…' : note}
                          </li>
                        ))}
                      </ol>
                    ) : (
                      <div className="probui-text">
                        {evt.prompt.length > 180 ? evt.prompt.slice(0, 179) + '…' : evt.prompt}
                      </div>
                    )}
                    {evt.selector && <div className="probui-mono">{evt.selector}</div>}
                    {evt.source && <div className="probui-mono">{sourceLabel(evt.source)}</div>}
                    {evt.filePath && <div className="probui-mono probui-tone">{evt.filePath}</div>}
                    {(evt.replies ?? []).map((past, i) => (
                      <div key={i} className="probui-note">
                        <div className="probui-note-soft">Claude asked: {past.question}</div>
                        <div className="probui-ink">You answered: {past.reply}</div>
                      </div>
                    ))}
                    {evt.message && (
                      <div className={evt.status === 'question' ? 'probui-text probui-tone' : 'probui-note probui-note-soft'}>
                        {evt.message}
                      </div>
                    )}
                    {evt.status === 'question' && (
                      <ReplyBox onReply={(reply) => sendReply(evt.eventId, reply)} />
                    )}
                    {tone.tone === 'done' && COMMIT.test(commit) && (
                      <div className="probui-row">
                        <span className="probui-mono probui-grow">commit {commit.slice(0, 10)}</span>
                        <button
                          type="button"
                          data-ui-probe
                          className="probui-btn probui-btn-small"
                          onClick={() => void revert(evt)}
                          title="Send Claude a prompt asking to revert this commit"
                        >
                          revert
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </aside>
      )}
      {active && hover && !selection && <Outline rect={hover.getBoundingClientRect()} />}
      {selection && currentRect && (
        <>
          <Outline rect={currentRect} />
          <div data-ui-probe role="dialog" aria-label="UI probe prompt" className="probui-panel probui-popup">
            <div className="probui-row">
              <button
                type="button"
                data-ui-probe
                className="probui-nav"
                onClick={goToParent}
                disabled={!navigableParent(selection.element)}
                title="Go to parent"
                aria-label="Parent"
              >
                ↑
              </button>
              <button
                type="button"
                data-ui-probe
                className="probui-nav"
                onClick={goToChild}
                disabled={!firstChildElement(selection.element)}
                title="Go to first child"
                aria-label="Child"
              >
                ↓
              </button>
              <div className="probui-mono probui-grow">
                {selection.selector}
                {selection.source && <div data-probui-source>{sourceLabel(selection.source)}</div>}
              </div>
            </div>

            <FlowSwitch flow={flow} onChange={setFlow} />

            {authorOverride ? (
              <div className="probui-mono">
                author: <span className="probui-ink">{authorOverride}</span>
              </div>
            ) : (
              <label className="probui-label probui-label-inline">
                <span>author</span>
                <input
                  type="text"
                  data-ui-probe
                  className="probui-field"
                  value={author}
                  onChange={(e) => setAuthor(e.target.value)}
                  placeholder="your name"
                  maxLength={80}
                />
              </label>
            )}

            {recent.length > 0 && (
              <select
                data-ui-probe
                className="probui-field"
                aria-label="Recent prompts"
                value=""
                onChange={(e) => {
                  if (e.target.value) setPrompt(e.target.value);
                }}
              >
                <option value="">Recent prompts…</option>
                {recent.map((p, i) => (
                  <option key={i} value={p}>
                    {p.length > 60 ? p.slice(0, 59) + '…' : p}
                  </option>
                ))}
              </select>
            )}

            <textarea
              ref={textareaRef}
              className="probui-field"
              aria-label="Prompt"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={
                flow === 'todo'
                  ? 'What to change here (Cmd+Enter to add to the list)'
                  : 'What you want here (Cmd+Enter to send)'
              }
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  if (flow === 'todo') void addTodo();
                  else void send();
                }
                if (e.key === 'Escape') closePopup();
              }}
              rows={4}
              disabled={state !== 'idle' && state !== 'error'}
            />

            {loadCapture && (
              <label className="probui-check">
                <input
                  type="checkbox"
                  data-ui-probe
                  checked={captureOn}
                  onChange={(e) => setCaptureOn(e.target.checked)}
                />
                Attach a screenshot (JPEG of the element)
              </label>
            )}

            <div className="probui-row probui-between">
              <span className="probui-status probui-grow" data-state={state}>
                {state === 'sending' && (flow === 'todo' ? 'capturing…' : 'sending…')}
                {state === 'sent' && 'sent — cancel to undo'}
                {state === 'error' && (errorMsg || 'error')}
                {state === 'idle' &&
                  (flow === 'todo' ? `Cmd+Enter to add · ${todos.length} in the list` : 'Cmd+Enter to send')}
              </span>
              {state === 'sent' ? (
                <button
                  type="button"
                  data-ui-probe
                  className="probui-btn probui-btn-danger"
                  onClick={() => void cancelSend()}
                >
                  cancel
                </button>
              ) : (
                <>
                  <button type="button" data-ui-probe className="probui-btn" onClick={closePopup}>
                    close
                  </button>
                  <button
                    type="button"
                    data-ui-probe
                    className="probui-btn probui-btn-primary"
                    onClick={() => (flow === 'todo' ? void addTodo() : void send())}
                    disabled={!prompt.trim() || state === 'sending'}
                  >
                    {flow === 'todo' ? 'add to list' : 'send'}
                  </button>
                </>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
