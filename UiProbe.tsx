/*
 * UiProbe: React overlay. Click an element on the page, type a prompt,
 * press Cmd+Enter, and the payload is sent to `ui-bridge.mjs`, which emits
 * it on stdout for Claude Code. The popup then listens over SSE for the
 * status Claude pushes back. Mounted in dev only from main.tsx; the dynamic
 * import is stripped by `vite build` unless the `VITE_UI_PROBE=1` flag is set.
 *
 * Two modes: "code" sends each prompt at once (the original behavior); "todo"
 * collects element + note pairs in a list, sent later item by item or, as an
 * option, as one single prompt.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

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

function bridgeRoot(bridgeUrl: string): string {
  return (bridgeUrl || URL_BRIDGE_DEFAULT).replace(/\/+$/, '');
}

function bridgeFetch(
  bridgeUrl: string,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (token) headers.set('authorization', `Bearer ${token}`);
  return fetch(`${bridgeRoot(bridgeUrl)}${path}`, { ...init, headers });
}

// OAuth-backed deployment : the consumer (e.g. a Django site with session
// cookies) mounts probui with mode='oauth' and endpointBase pointing at a
// backend relay (same origin). The backend is trusted to inject `author`
// from the authenticated session before forwarding to the loopback bridge,
// so the client sends no token and no manual author.
function oauthFetch(
  endpointBase: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  // Django CSRF : the cookie is readable, the header is required for POST.
  // Harmless for frameworks that don't check it.
  try {
    const match = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
    if (match && match[1] && (init.method || 'GET').toUpperCase() !== 'GET') {
      headers.set('x-csrftoken', decodeURIComponent(match[1]));
    }
  } catch {
    /* no cookie access, continue without CSRF */
  }
  return fetch(`${endpointBase.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers,
    credentials: 'same-origin',
  });
}

export interface UiProbeProps {
  // When 'oauth', probui POSTs to a same-origin relay (endpointBase) instead
  // of the loopback bridge. The relay is responsible for injecting `author`
  // from the authenticated session and forwarding to the real bridge. In
  // this mode the ⚙ bridge button, the author input, the bridge URL and the
  // token are hidden — nothing is user-configurable.
  mode?: 'loopback' | 'oauth';
  // Override the default endpoint. In mode='oauth' this is a relative path
  // on the same origin (e.g. "/api/advent"). In mode='loopback' it's a
  // full URL to a shared bridge, used as the compile-time fallback when the
  // user hasn't set one in the popup settings.
  endpointBase?: string;
  // Replaces the user-editable author field. Mainly useful in mode='oauth'
  // to display the logged-in user's identifier in the history, even though
  // it's the backend that actually stamps the event.
  authorOverride?: string;
}
const HTML2CANVAS_CDN = 'https://esm.sh/html2canvas@1.4.1';
const MAX_RECENT_PROMPTS = 10;
const HISTORY_POLL_MS = 2000;
// ui-bridge.mjs keeps only the first 4000 characters of a prompt.
const PROMPT_LIMIT = 4000;
const TODO_EXCERPT_CHARS = 300;

type Html2Canvas = (
  el: HTMLElement,
  opts?: { backgroundColor?: string | null; scale?: number; useCORS?: boolean },
) => Promise<HTMLCanvasElement>;

interface Selection {
  element: Element;
  selector: string;
  excerpt: string;
  rect: DOMRect;
}

type State = 'idle' | 'sending' | 'sent' | 'error';
type Flow = 'code' | 'todo';
type Panel = 'history' | 'settings' | 'todo' | null;

export interface TodoItem {
  note: string;
  selector: string;
  excerpt: string;
  url: string;
}

const TODO_BLOCK_HEAD = 'To-do list (';

// One prompt for the whole list. The bridge would silently cut it at
// PROMPT_LIMIT, so a list that does not fit drops its HTML excerpts first,
// then is refused (null) rather than truncated.
export function todoBlockPrompt(items: TodoItem[], pageUrl: string): string | null {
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
  return null;
}

// The history shows a block as the first line of each note, not as its first
// 180 characters (which were only the header). null for any other prompt.
export function todoBlockNotes(prompt: string): string[] | null {
  if (!prompt.startsWith(TODO_BLOCK_HEAD)) return null;
  return prompt
    .split('\n')
    .filter((line) => /^\d+\. /.test(line))
    .map((line) => line.replace(/^\d+\. /, ''));
}

function FlowSwitch({ flow, onChange }: { flow: Flow; onChange: (flow: Flow) => void }) {
  return (
    <div role="radiogroup" aria-label="Probe mode" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
      <span style={{ fontSize: 11, color: '#92b0fa', fontFamily: '"Kode Mono", monospace', marginRight: 2 }}>
        mode
      </span>
      {(['code', 'todo'] as const).map((f) => (
        <button
          key={f}
          type="button"
          role="radio"
          aria-checked={flow === f}
          data-ui-probe
          onClick={() => onChange(f)}
          style={{
            ...navButtonStyle,
            background: flow === f ? '#6388e3' : navButtonStyle.background,
            color: flow === f ? '#030d20' : navButtonStyle.color,
          }}
        >
          {f}
        </button>
      ))}
    </div>
  );
}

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
}

const SENT_GRACE_MS = 4000;

// Pure helper for the status pill color (also used in the history panel).
// Three canonical states : waiting (cancel window), running (Claude acting),
// done/error/canceled (terminal). Any custom status Claude pushes is shown
// verbatim but keeps the 'running' palette.
function statusTone(status: string, emitted: boolean): { label: string; bg: string; fg: string } {
  if (!emitted && status === 'pending') {
    return { label: 'waiting', bg: 'rgba(146,176,250,0.12)', fg: '#92b0fa' };
  }
  if (status === 'done' || status === 'ok') {
    return { label: 'done', bg: 'rgba(120,217,120,0.15)', fg: '#78d978' };
  }
  if (status === 'error') {
    return { label: 'error', bg: 'rgba(255,78,65,0.15)', fg: '#ff4e41' };
  }
  if (status === 'canceled') {
    return { label: 'canceled', bg: 'rgba(146,176,250,0.08)', fg: '#92b0fa' };
  }
  if (status === 'dispatched') {
    return { label: 'running', bg: 'rgba(99,136,227,0.2)', fg: '#6388e3' };
  }
  return { label: status || 'running', bg: 'rgba(99,136,227,0.2)', fg: '#6388e3' };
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

let html2canvasCache: Promise<Html2Canvas> | null = null;
function loadHtml2Canvas(): Promise<Html2Canvas> {
  if (!html2canvasCache) {
    html2canvasCache = import(/* @vite-ignore */ HTML2CANVAS_CDN).then(
      (mod) => (mod.default as Html2Canvas) || (mod as unknown as Html2Canvas),
    );
  }
  return html2canvasCache;
}

async function captureElement(el: Element): Promise<string | null> {
  if (!(el instanceof HTMLElement)) return null;
  try {
    const h2c = await loadHtml2Canvas();
    const canvas = await h2c(el, { backgroundColor: null, scale: 1, useCORS: true });
    return canvas.toDataURL('image/png');
  } catch (err) {
    console.warn('[probui] capture failed', err);
    return null;
  }
}

function Outline({ rect }: { rect: DOMRect }) {
  return (
    <div
      aria-hidden
      style={{
        position: 'fixed',
        top: rect.top,
        left: rect.left,
        width: rect.width,
        height: rect.height,
        border: '2px solid #6388e3',
        borderRadius: 4,
        background: 'rgba(99,136,227,0.08)',
        pointerEvents: 'none',
        zIndex: 2147483646,
        transition: 'all 80ms linear',
      }}
    />
  );
}

const navButtonStyle = {
  padding: '4px 8px',
  borderRadius: 4,
  border: '1px solid rgba(146,176,250,0.3)',
  background: 'rgba(3,13,32,0.6)',
  color: '#92b0fa',
  cursor: 'pointer',
  fontSize: 12,
  fontFamily: '"Kode Mono", monospace',
  minWidth: 28,
} as const;

export function UiProbe({ mode = 'loopback', endpointBase, authorOverride }: UiProbeProps = {}) {
  const [active, setActive] = useState(false);
  const [hover, setHover] = useState<Element | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [prompt, setPrompt] = useState('');
  const [state, setState] = useState<State>('idle');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [capture, setCapture] = useState(() => readLocalStorage<boolean>(KEY_CAPTURE, false));
  const [recent, setRecents] = useState<string[]>(() => readLocalStorage<string[]>(KEY_PROMPTS, []));
  const [flow, setFlow] = useState<Flow>(() => readLocalStorage<Flow>(KEY_FLOW, 'code'));
  const [todos, setTodos] = useState<TodoItem[]>(() => readLocalStorage<TodoItem[]>(KEY_TODOS, []));
  const [todoBlock, setTodoBlock] = useState(() => readLocalStorage<boolean>(KEY_TODO_BLOCK, false));
  const [todoState, setTodoState] = useState<State>('idle');
  const [todoMessage, setTodoMessage] = useState('');
  const [authorLocal, setAuthorLocal] = useState(() => readLocalStorage<string>(KEY_AUTHOR, ''));
  const author = authorOverride ?? authorLocal;
  const setAuthor = setAuthorLocal;
  const [bridgeUrl, setBridgeUrl] = useState(() => readLocalStorage<string>(KEY_BRIDGE_URL, ''));
  const [token, setToken] = useState(() => readLocalStorage<string>(KEY_TOKEN, ''));
  const oauthBase = (endpointBase || '').replace(/\/+$/, '');

  const doFetch = useCallback(
    (path: string, init: RequestInit = {}) =>
      mode === 'oauth' ? oauthFetch(oauthBase, path, init) : bridgeFetch(bridgeUrl, token, path, init),
    [mode, oauthBase, bridgeUrl, token],
  );
  const [eventId, setEventId] = useState<string | null>(null);
  const [rectTick, setRectTick] = useState(0);
  // One side panel at a time: they all open at the same spot.
  const [panel, setPanel] = useState<Panel>(null);
  const [historyEvents, setHistoryEvents] = useState<HistoryEvent[]>([]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    writeLocalStorage(KEY_CAPTURE, capture);
  }, [capture]);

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

  useEffect(() => {
    writeLocalStorage(KEY_TODOS, todos);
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
    window.addEventListener('keydown', kd);
    return () => window.removeEventListener('keydown', kd);
  }, []);

  useEffect(() => {
    if (!active || selection) return;
    function onMove(e: MouseEvent) {
      const target = document.elementFromPoint(e.clientX, e.clientY);
      if (!target || target.closest('[data-ui-probe]')) return;
      setHover(target);
    }
    function onClick(e: MouseEvent) {
      if (!active || selection) return;
      const target = document.elementFromPoint(e.clientX, e.clientY);
      if (!target || target.closest('[data-ui-probe]')) return;
      e.preventDefault();
      e.stopPropagation();
      setSelection(selectionFrom(target));
      setHover(null);
    }
    window.addEventListener('mousemove', onMove);
    window.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('mousemove', onMove);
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
    (fields: { prompt: string; selector: string; url: string; excerpt: string; screenshot?: string | null }) =>
      doFetch('/ui-prompt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          author: author.trim(),
          viewport: { w: window.innerWidth, h: window.innerHeight },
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
    if (capture) {
      dataURL = await captureElement(selection.element);
    }
    try {
      const response = await postPrompt({
        prompt: prompt.trim(),
        selector: selection.selector,
        url: window.location.href,
        excerpt: selection.excerpt,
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
      if (body.eventId) setEventId(body.eventId);
      setState('sent');
    } catch (e: unknown) {
      setState('error');
      setErrorMsg(String(e));
    }
  }, [selection, prompt, capture, recent, postPrompt]);

  // Todo mode: the note joins the list and the probe stays on for the next element.
  const addTodo = useCallback(() => {
    if (!selection || !prompt.trim()) return;
    const item: TodoItem = {
      note: prompt.trim(),
      selector: selection.selector,
      excerpt: selection.excerpt,
      url: window.location.href,
    };
    setTodos((list) => [...list, item]);
    setSelection(null);
    setPrompt('');
    setTodoState('idle');
    setTodoMessage('');
  }, [selection, prompt]);

  const sendTodos = useCallback(async () => {
    if (todos.length === 0) return;
    setTodoState('sending');
    setTodoMessage('');
    let sent = 0;
    try {
      if (todoBlock) {
        const pageUrl = window.location.href;
        const text = todoBlockPrompt(todos, pageUrl);
        if (text === null) {
          throw new Error(`too long for one block (over ${PROMPT_LIMIT} characters): send item by item`);
        }
        const response = await postPrompt({
          prompt: text,
          selector: todos.length === 1 && todos[0] ? todos[0].selector : `to-do list (${todos.length} items)`,
          url: pageUrl,
          excerpt: '',
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        sent = todos.length;
      } else {
        for (const item of todos) {
          const response = await postPrompt({
            prompt: item.note,
            selector: item.selector,
            url: item.url,
            excerpt: item.excerpt,
          });
          if (!response.ok) throw new Error(`HTTP ${response.status} at item ${sent + 1}`);
          sent += 1;
        }
      }
      setTodoState('sent');
      setTodoMessage(todoBlock ? 'sent as one prompt' : `sent ${sent} prompt${sent > 1 ? 's' : ''}`);
      // Their progress is followed in the history.
      setPanel('history');
    } catch (e: unknown) {
      setTodoState('error');
      setTodoMessage(String(e));
    } finally {
      // What already went out leaves the list, so a retry never sends it twice.
      setTodos((list) => list.slice(sent));
    }
  }, [todos, todoBlock, postPrompt]);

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
        await doFetch(`/ui-prompt/${eventId}/cancel`, { method: 'POST' });
      } catch {
        /* best-effort: close anyway */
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

  // Poll the bridge when the history panel is open. 2 s cadence is enough
  // for Claude's status pushes to feel live without flooding the loopback.
  useEffect(() => {
    if (panel !== 'history') return;
    let alive = true;
    const load = async () => {
      try {
        const resp = await doFetch('/ui-prompts');
        if (!resp.ok) return;
        const body = (await resp.json()) as { events?: HistoryEvent[] };
        if (alive) setHistoryEvents(body.events ?? []);
      } catch {
        /* bridge down : keep previous snapshot */
      }
    };
    void load();
    const t = window.setInterval(load, HISTORY_POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [panel, doFetch]);

  const button = useMemo(
    () => (
      <button
        type="button"
        data-ui-probe
        onClick={() => setActive((v) => !v)}
        title="Alt+U: toggle UI probe"
        style={{
          position: 'fixed',
          bottom: 16,
          right: 16,
          zIndex: 2147483646,
          padding: '8px 14px',
          borderRadius: 999,
          border: `1px solid ${active ? '#6388e3' : 'rgba(255,255,255,0.3)'}`,
          background: active ? '#6388e3' : 'rgba(10,30,65,0.8)',
          color: active ? '#030d20' : '#edf2ff',
          fontFamily: '"Kode Mono", monospace',
          fontSize: 12,
          letterSpacing: '0.04em',
          textTransform: 'uppercase',
          cursor: 'pointer',
          backdropFilter: 'blur(8px)',
          boxShadow: '0 4px 16px rgba(0,0,0,0.3)',
        }}
      >
        {active ? '⏻ probe on' : '◉ probe UI'}
      </button>
    ),
    [active],
  );

  const historyButton = useMemo(
    () => (
      <button
        type="button"
        data-ui-probe
        onClick={() => setPanel((cur) => (cur === 'history' ? null : 'history'))}
        title="Toggle the history panel"
        style={{
          position: 'fixed',
          bottom: 16,
          right: 150,
          zIndex: 2147483646,
          padding: '8px 12px',
          borderRadius: 999,
          border: `1px solid ${panel === 'history' ? '#6388e3' : 'rgba(255,255,255,0.3)'}`,
          background: panel === 'history' ? '#6388e3' : 'rgba(10,30,65,0.8)',
          color: panel === 'history' ? '#030d20' : '#edf2ff',
          fontFamily: '"Kode Mono", monospace',
          fontSize: 12,
          letterSpacing: '0.04em',
          textTransform: 'uppercase',
          cursor: 'pointer',
          backdropFilter: 'blur(8px)',
          boxShadow: '0 4px 16px rgba(0,0,0,0.3)',
        }}
      >
        ≡ history
      </button>
    ),
    [panel],
  );

  const settingsButton = useMemo(
    () => mode === 'oauth' ? null : (
      <button
        type="button"
        data-ui-probe
        onClick={() => setPanel((cur) => (cur === 'settings' ? null : 'settings'))}
        title="Bridge URL and token"
        style={{
          position: 'fixed',
          bottom: 16,
          right: 260,
          zIndex: 2147483646,
          padding: '8px 12px',
          borderRadius: 999,
          border: `1px solid ${panel === 'settings' ? '#6388e3' : 'rgba(255,255,255,0.3)'}`,
          background: panel === 'settings' ? '#6388e3' : 'rgba(10,30,65,0.8)',
          color: panel === 'settings' ? '#030d20' : '#edf2ff',
          fontFamily: '"Kode Mono", monospace',
          fontSize: 12,
          letterSpacing: '0.04em',
          textTransform: 'uppercase',
          cursor: 'pointer',
          backdropFilter: 'blur(8px)',
          boxShadow: '0 4px 16px rgba(0,0,0,0.3)',
        }}
      >
        ⚙ bridge
      </button>
    ),
    [panel, mode],
  );

  const todoButton = useMemo(
    () => (
      <button
        type="button"
        data-ui-probe
        onClick={() => setPanel((cur) => (cur === 'todo' ? null : 'todo'))}
        title="Probe mode and to-do list"
        style={{
          position: 'fixed',
          bottom: 16,
          right: mode === 'oauth' ? 260 : 370,
          zIndex: 2147483646,
          padding: '8px 12px',
          borderRadius: 999,
          border: `1px solid ${panel === 'todo' ? '#6388e3' : 'rgba(255,255,255,0.3)'}`,
          background: panel === 'todo' ? '#6388e3' : 'rgba(10,30,65,0.8)',
          color: panel === 'todo' ? '#030d20' : '#edf2ff',
          fontFamily: '"Kode Mono", monospace',
          fontSize: 12,
          letterSpacing: '0.04em',
          textTransform: 'uppercase',
          cursor: 'pointer',
          backdropFilter: 'blur(8px)',
          boxShadow: '0 4px 16px rgba(0,0,0,0.3)',
        }}
      >
        {flow === 'todo' ? `☑ todo · ${todos.length}` : '◇ code'}
      </button>
    ),
    [panel, mode, flow, todos.length],
  );

  return (
    <div data-ui-probe>
      {button}
      {historyButton}
      {settingsButton}
      {todoButton}
      {panel === 'todo' && (
        <aside
          data-ui-probe
          role="dialog"
          aria-label="UI probe to-do list"
          style={{
            position: 'fixed',
            bottom: 72,
            right: 16,
            zIndex: 2147483646,
            width: 420,
            maxWidth: 'calc(100vw - 32px)',
            maxHeight: 'calc(100vh - 128px)',
            overflow: 'auto',
            padding: 14,
            borderRadius: 8,
            border: '1px solid #6388e3',
            background: 'rgba(3,13,32,0.95)',
            color: '#edf2ff',
            fontFamily: 'Lato, system-ui, sans-serif',
            fontSize: 13,
            backdropFilter: 'blur(12px)',
            boxShadow: '0 8px 32px rgba(0,0,0,0.5)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <FlowSwitch flow={flow} onChange={setFlow} />
            <button
              type="button"
              data-ui-probe
              onClick={() => setPanel(null)}
              style={{
                padding: '2px 8px',
                borderRadius: 4,
                border: '1px solid rgba(255,255,255,0.2)',
                background: 'transparent',
                color: '#edf2ff',
                cursor: 'pointer',
                fontSize: 11,
              }}
            >
              close
            </button>
          </header>
          <p style={{ fontSize: 12, color: '#92b0fa', margin: 0 }}>
            {flow === 'code'
              ? 'Code: each prompt goes to Claude as soon as you send it.'
              : 'Todo: click an element, write a note, add it to the list; send the list when ready.'}
          </p>
          {todos.length === 0 ? (
            <p style={{ fontSize: 12, color: '#92b0fa', margin: 0, fontStyle: 'italic' }}>The list is empty.</p>
          ) : (
            <ol style={{ margin: 0, paddingLeft: 20, display: 'flex', flexDirection: 'column', gap: 6 }}>
              {todos.map((item, i) => (
                <li key={i}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
                    <span style={{ flex: 1, whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.4 }}>
                      {item.note}
                    </span>
                    <button
                      type="button"
                      data-ui-probe
                      onClick={() => setTodos((list) => list.filter((_, j) => j !== i))}
                      disabled={todoState === 'sending'}
                      aria-label={`Remove item ${i + 1}`}
                      title="Remove"
                      style={{ ...navButtonStyle, minWidth: 0, padding: '0 6px' }}
                    >
                      ✕
                    </button>
                  </div>
                  <div
                    style={{
                      fontFamily: '"Kode Mono", monospace',
                      fontSize: 11,
                      color: '#92b0fa',
                      wordBreak: 'break-all',
                    }}
                  >
                    {item.selector}
                  </div>
                </li>
              ))}
            </ol>
          )}
          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 11,
              color: '#92b0fa',
              cursor: 'pointer',
              userSelect: 'none',
            }}
          >
            <input
              type="checkbox"
              data-ui-probe
              checked={todoBlock}
              onChange={(e) => setTodoBlock(e.target.checked)}
            />
            Send the whole list as one block (a single prompt)
          </label>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <span
              style={{
                fontSize: 11,
                flex: 1,
                wordBreak: 'break-word',
                color: todoState === 'error' ? '#ff4e41' : todoState === 'sent' ? '#78d978' : '#92b0fa',
              }}
            >
              {todoState === 'sending' ? 'sending…' : todoMessage}
            </span>
            <button
              type="button"
              data-ui-probe
              onClick={() => setTodos([])}
              disabled={todos.length === 0 || todoState === 'sending'}
              style={{
                padding: '6px 10px',
                borderRadius: 4,
                border: '1px solid rgba(255,255,255,0.2)',
                background: 'transparent',
                color: '#edf2ff',
                cursor: todos.length > 0 ? 'pointer' : 'not-allowed',
                fontSize: 12,
              }}
            >
              clear
            </button>
            <button
              type="button"
              data-ui-probe
              onClick={() => void sendTodos()}
              disabled={todos.length === 0 || todoState === 'sending'}
              style={{
                padding: '6px 12px',
                borderRadius: 4,
                border: 'none',
                background: '#6388e3',
                color: '#030d20',
                cursor: todos.length > 0 && todoState !== 'sending' ? 'pointer' : 'not-allowed',
                fontWeight: 600,
                fontSize: 12,
                opacity: todos.length === 0 || todoState === 'sending' ? 0.6 : 1,
              }}
            >
              send list
            </button>
          </div>
        </aside>
      )}
      {panel === 'settings' && (
        <aside
          data-ui-probe
          role="dialog"
          aria-label="UI probe bridge settings"
          style={{
            position: 'fixed',
            bottom: 72,
            right: 16,
            zIndex: 2147483647,
            width: 420,
            maxWidth: 'calc(100vw - 32px)',
            padding: 16,
            borderRadius: 8,
            border: '1px solid #6388e3',
            background: 'rgba(3,13,32,0.95)',
            color: '#edf2ff',
            fontFamily: 'Lato, system-ui, sans-serif',
            fontSize: 13,
            backdropFilter: 'blur(12px)',
            boxShadow: '0 8px 32px rgba(0,0,0,0.5)',
          }}
        >
          <header
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'baseline',
              marginBottom: 12,
            }}
          >
            <span
              style={{
                fontFamily: '"Kode Mono", monospace',
                fontSize: 11,
                color: '#92b0fa',
                letterSpacing: '0.08em',
                textTransform: 'uppercase',
              }}
            >
              Bridge connection
            </span>
            <button
              type="button"
              data-ui-probe
              onClick={() => setPanel(null)}
              style={{
                padding: '2px 8px',
                borderRadius: 4,
                border: '1px solid rgba(255,255,255,0.2)',
                background: 'transparent',
                color: '#edf2ff',
                cursor: 'pointer',
                fontSize: 11,
              }}
            >
              close
            </button>
          </header>
          <label
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              marginBottom: 10,
              fontSize: 11,
              color: '#92b0fa',
              fontFamily: '"Kode Mono", monospace',
            }}
          >
            <span>bridge URL (overrides VITE_UI_BRIDGE_URL)</span>
            <input
              type="text"
              data-ui-probe
              value={bridgeUrl}
              onChange={(e) => setBridgeUrl(e.target.value)}
              placeholder={URL_BRIDGE_DEFAULT}
              style={{
                padding: '5px 8px',
                borderRadius: 4,
                border: '1px solid rgba(146,176,250,0.3)',
                background: 'rgba(3,13,32,0.8)',
                color: '#edf2ff',
                fontFamily: 'inherit',
                fontSize: 12,
              }}
            />
          </label>
          <label
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              marginBottom: 10,
              fontSize: 11,
              color: '#92b0fa',
              fontFamily: '"Kode Mono", monospace',
            }}
          >
            <span>token (sent as Authorization: Bearer ...)</span>
            <input
              type="password"
              data-ui-probe
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="leave empty if the bridge has no auth"
              autoComplete="off"
              style={{
                padding: '5px 8px',
                borderRadius: 4,
                border: '1px solid rgba(146,176,250,0.3)',
                background: 'rgba(3,13,32,0.8)',
                color: '#edf2ff',
                fontFamily: 'inherit',
                fontSize: 12,
              }}
            />
          </label>
          <p style={{ fontSize: 11, color: '#92b0fa', margin: 0, fontStyle: 'italic' }}>
            Values are persisted in localStorage per browser. Leave the URL
            empty to fall back to the compile-time default.
          </p>
        </aside>
      )}
      {panel === 'history' && (
        <aside
          data-ui-probe
          role="dialog"
          aria-label="UI probe history"
          style={{
            position: 'fixed',
            bottom: 72,
            right: 16,
            zIndex: 2147483646,
            width: 420,
            maxWidth: 'calc(100vw - 32px)',
            maxHeight: 'calc(100vh - 128px)',
            overflow: 'auto',
            padding: 14,
            borderRadius: 8,
            border: '1px solid #6388e3',
            background: 'rgba(3,13,32,0.95)',
            color: '#edf2ff',
            fontFamily: 'Lato, system-ui, sans-serif',
            fontSize: 13,
            backdropFilter: 'blur(12px)',
            boxShadow: '0 8px 32px rgba(0,0,0,0.5)',
          }}
        >
          <header
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'baseline',
              marginBottom: 10,
            }}
          >
            <span
              style={{
                fontFamily: '"Kode Mono", monospace',
                fontSize: 11,
                color: '#92b0fa',
                letterSpacing: '0.08em',
                textTransform: 'uppercase',
              }}
            >
              History · {historyEvents.length}
            </span>
            <button
              type="button"
              data-ui-probe
              onClick={() => setPanel(null)}
              style={{
                padding: '2px 8px',
                borderRadius: 4,
                border: '1px solid rgba(255,255,255,0.2)',
                background: 'transparent',
                color: '#edf2ff',
                cursor: 'pointer',
                fontSize: 11,
              }}
            >
              close
            </button>
          </header>
          {historyEvents.length === 0 ? (
            <p style={{ fontSize: 12, color: '#92b0fa', margin: 0 }}>
              No events yet — send one from the UI probe.
            </p>
          ) : (
            <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {historyEvents.map((evt) => {
                const tone = statusTone(evt.status, evt.emitted);
                const blockNotes = todoBlockNotes(evt.prompt);
                return (
                  <li
                    key={evt.eventId}
                    style={{
                      padding: 10,
                      borderRadius: 4,
                      border: '1px solid rgba(146,176,250,0.2)',
                      background: 'rgba(3,13,32,0.6)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span
                        style={{
                          padding: '2px 8px',
                          borderRadius: 999,
                          background: tone.bg,
                          color: tone.fg,
                          fontFamily: '"Kode Mono", monospace',
                          fontSize: 10,
                          letterSpacing: '0.06em',
                          textTransform: 'uppercase',
                        }}
                      >
                        {tone.label}
                      </span>
                      <time
                        dateTime={evt.t}
                        style={{ fontSize: 11, color: '#92b0fa', fontFamily: '"Kode Mono", monospace' }}
                      >
                        {new Date(evt.t).toLocaleTimeString()}
                      </time>
                      <span
                        style={{
                          fontSize: 11,
                          color: evt.author ? '#edf2ff' : '#92b0fa',
                          fontFamily: '"Kode Mono", monospace',
                          fontStyle: evt.author ? 'normal' : 'italic',
                        }}
                        title={evt.author ? 'author' : 'no author set'}
                      >
                        {evt.author || 'anonymous'}
                      </span>
                      {evt.hasScreenshot && (
                        <span style={{ fontSize: 10, color: '#92b0fa' }} title="screenshot attached">
                          📷
                        </span>
                      )}
                    </div>
                    {blockNotes ? (
                      <ol style={{ margin: 0, paddingLeft: 20, fontSize: 13, lineHeight: 1.4 }}>
                        {blockNotes.map((note, i) => (
                          <li key={i} style={{ wordBreak: 'break-word' }}>
                            {note.length > 120 ? note.slice(0, 119) + '…' : note}
                          </li>
                        ))}
                      </ol>
                    ) : (
                      <div
                        style={{
                          fontSize: 13,
                          lineHeight: 1.4,
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word',
                        }}
                      >
                        {evt.prompt.length > 180 ? evt.prompt.slice(0, 179) + '…' : evt.prompt}
                      </div>
                    )}
                    {evt.selector && (
                      <div
                        style={{
                          fontFamily: '"Kode Mono", monospace',
                          fontSize: 11,
                          color: '#92b0fa',
                          wordBreak: 'break-all',
                        }}
                      >
                        {evt.selector}
                      </div>
                    )}
                    {evt.filePath && (
                      <div
                        style={{
                          fontFamily: '"Kode Mono", monospace',
                          fontSize: 11,
                          color: tone.fg,
                          wordBreak: 'break-all',
                        }}
                      >
                        {evt.filePath}
                      </div>
                    )}
                    {evt.message && (
                      <div
                        style={{ fontSize: 12, color: '#92b0fa', fontStyle: 'italic', wordBreak: 'break-word' }}
                      >
                        {evt.message}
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
          <div
            data-ui-probe
            style={{
              position: 'fixed',
              bottom: 72,
              right: 16,
              zIndex: 2147483647,
              width: 440,
              maxWidth: 'calc(100vw - 32px)',
              padding: 16,
              borderRadius: 8,
              border: '1px solid #6388e3',
              background: 'rgba(3,13,32,0.95)',
              color: '#edf2ff',
              fontFamily: 'Lato, system-ui, sans-serif',
              fontSize: 13,
              backdropFilter: 'blur(12px)',
              boxShadow: '0 8px 32px rgba(0,0,0,0.5)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                marginBottom: 8,
              }}
            >
              <button
                type="button"
                data-ui-probe
                onClick={goToParent}
                disabled={!navigableParent(selection.element)}
                title="Go to parent"
                style={navButtonStyle}
                aria-label="Parent"
              >
                ↑
              </button>
              <button
                type="button"
                data-ui-probe
                onClick={goToChild}
                disabled={!firstChildElement(selection.element)}
                title="Go to first child"
                style={navButtonStyle}
                aria-label="Child"
              >
                ↓
              </button>
              <div
                style={{
                  flex: 1,
                  fontFamily: '"Kode Mono", monospace',
                  fontSize: 11,
                  color: '#92b0fa',
                  wordBreak: 'break-all',
                }}
              >
                {selection.selector}
              </div>
            </div>

            <div style={{ marginBottom: 8 }}>
              <FlowSwitch flow={flow} onChange={setFlow} />
            </div>

            {authorOverride ? (
              <div
                style={{
                  marginBottom: 8,
                  fontSize: 11,
                  color: '#92b0fa',
                  fontFamily: '"Kode Mono", monospace',
                }}
              >
                author: <span style={{ color: '#edf2ff' }}>{authorOverride}</span>
              </div>
            ) : (
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  marginBottom: 8,
                  fontSize: 11,
                  color: '#92b0fa',
                  fontFamily: '"Kode Mono", monospace',
                }}
              >
                <span style={{ letterSpacing: '0.04em' }}>author</span>
                <input
                  type="text"
                  data-ui-probe
                  value={author}
                  onChange={(e) => setAuthor(e.target.value)}
                  placeholder="your name"
                  maxLength={80}
                  style={{
                    flex: 1,
                    padding: '3px 8px',
                    borderRadius: 4,
                    border: '1px solid rgba(146,176,250,0.3)',
                    background: 'rgba(3,13,32,0.8)',
                    color: '#edf2ff',
                    fontFamily: 'inherit',
                    fontSize: 11,
                  }}
                />
              </label>
            )}

            {recent.length > 0 && (
              <select
                data-ui-probe
                value=""
                onChange={(e) => {
                  if (e.target.value) setPrompt(e.target.value);
                }}
                style={{
                  width: '100%',
                  marginBottom: 8,
                  padding: '4px 6px',
                  borderRadius: 4,
                  border: '1px solid rgba(146,176,250,0.3)',
                  background: 'rgba(3,13,32,0.8)',
                  color: '#edf2ff',
                  fontFamily: 'inherit',
                  fontSize: 12,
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
                  if (flow === 'todo') addTodo();
                  else void send();
                }
                if (e.key === 'Escape') closePopup();
              }}
              rows={4}
              disabled={state !== 'idle' && state !== 'error'}
              style={{
                width: '100%',
                resize: 'vertical',
                padding: 8,
                borderRadius: 4,
                border: '1px solid rgba(146,176,250,0.4)',
                background: 'rgba(3,13,32,0.8)',
                color: '#edf2ff',
                fontFamily: 'inherit',
                fontSize: 13,
              }}
            />

            {/* A to-do item outlives its element, so it carries no screenshot. */}
            {flow === 'code' && (
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  marginTop: 8,
                  fontSize: 11,
                  color: '#92b0fa',
                  cursor: 'pointer',
                  userSelect: 'none',
                }}
              >
                <input
                  type="checkbox"
                  data-ui-probe
                  checked={capture}
                  onChange={(e) => setCapture(e.target.checked)}
                />
                Attach a screenshot (PNG of the element)
              </label>
            )}

            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginTop: 10,
                gap: 8,
              }}
            >
              <span
                style={{
                  fontSize: 11,
                  color:
                    state === 'error'
                      ? '#ff4e41'
                      : state === 'sent'
                        ? '#78d978'
                        : '#92b0fa',
                  flex: 1,
                  wordBreak: 'break-word',
                }}
              >
                {state === 'sending' && 'sending…'}
                {state === 'sent' && 'sent — cancel to undo'}
                {state === 'error' && (errorMsg || 'error')}
                {state === 'idle' &&
                  (flow === 'todo' ? `Cmd+Enter to add · ${todos.length} in the list` : 'Cmd+Enter to send')}
              </span>
              <div style={{ display: 'flex', gap: 6 }}>
                {state === 'sent' ? (
                  <button
                    type="button"
                    data-ui-probe
                    onClick={() => void cancelSend()}
                    style={{
                      padding: '6px 12px',
                      borderRadius: 4,
                      border: '1px solid rgba(255,78,65,0.5)',
                      background: 'rgba(255,78,65,0.15)',
                      color: '#ff4e41',
                      cursor: 'pointer',
                      fontWeight: 600,
                      fontSize: 12,
                    }}
                  >
                    cancel
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      data-ui-probe
                      onClick={closePopup}
                      style={{
                        padding: '6px 10px',
                        borderRadius: 4,
                        border: '1px solid rgba(255,255,255,0.2)',
                        background: 'transparent',
                        color: '#edf2ff',
                        cursor: 'pointer',
                        fontSize: 12,
                      }}
                    >
                      close
                    </button>
                    <button
                      type="button"
                      data-ui-probe
                      onClick={() => (flow === 'todo' ? addTodo() : void send())}
                      disabled={!prompt.trim() || state === 'sending'}
                      style={{
                        padding: '6px 12px',
                        borderRadius: 4,
                        border: 'none',
                        background: '#6388e3',
                        color: '#030d20',
                        cursor: prompt.trim() && state === 'idle' ? 'pointer' : 'not-allowed',
                        fontWeight: 600,
                        fontSize: 12,
                        opacity: state === 'sending' ? 0.6 : 1,
                      }}
                    >
                      {flow === 'todo' ? 'add to list' : 'send'}
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
