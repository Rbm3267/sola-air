// @sola-air-ui/ag-ui — Reactive Sola AIR Client for the AG-UI Protocol
// Streams AG-UI SSE events directly into Sola signals (or built-in lightweight signals)
// with zero external runtime dependencies.

import { EventType, createSseParser } from './protocol.js';
import { applyJsonPatch } from './patch.js';

function fallbackSignal(initial) {
  let value = initial;
  const read = () => value;
  const write = (next) => {
    value = typeof next === 'function' ? next(value) : next;
  };
  return [read, write];
}

function fallbackDerived(fn) {
  return () => fn();
}

function randomId(prefix) {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

function safeJsonParse(str) {
  if (typeof str !== 'string') return str;
  try {
    return JSON.parse(str);
  } catch {
    return str;
  }
}

/**
 * Creates a reactive AG-UI client bound to Sola AIR signals (via `primitives`
 * or `@sola-air-ui/ag-ui/sola`), or lightweight standalone signals when omitted.
 *
 * @param {object} options
 * @param {string} [options.url] - AG-UI SSE endpoint URL
 * @param {string} [options.resumeUrl] - Optional endpoint for HITL approval responses
 * @param {string} [options.threadId] - Conversation/thread identifier
 * @param {object} [options.initialState] - Initial shared state object
 * @param {Record<string, string>} [options.headers] - Extra HTTP headers
 * @param {typeof fetch} [options.fetch] - Custom fetch implementation
 * @param {number} [options.maxEvents=200] - Bounded event log size (0 disables log)
 * @param {(event: object) => void} [options.onEvent] - Optional raw event hook
 * @param {{ createSignal?: Function, createDerived?: Function, onDestroy?: Function }} [options.primitives]
 */
export function createAgUiClient(options = {}) {
  const {
    url = '',
    resumeUrl = '',
    initialState = {},
    headers = {},
    fetch: fetchImpl = globalThis.fetch,
    maxEvents = 200,
    onEvent = null,
    primitives = {},
  } = options;

  const createSignal = primitives.createSignal || fallbackSignal;
  const createDerived = primitives.createDerived || fallbackDerived;
  const onDestroy = primitives.onDestroy || null;

  const [status, setStatus] = createSignal('idle');
  const [threadId, setThreadId] = createSignal(options.threadId || randomId('thread'));
  const [runId, setRunId] = createSignal(null);
  const [state, setState] = createSignal(initialState);
  const [messages, setMessages] = createSignal([]);
  const [steps, setSteps] = createSignal([]);
  const [toolCalls, setToolCalls] = createSignal([]);
  const [interrupts, setInterrupts] = createSignal([]);
  const [error, setError] = createSignal(null);
  const [events, setEvents] = createSignal([]);

  const isRunning = createDerived(() => status() === 'running');
  const pendingInterrupts = createDerived(() =>
    interrupts().filter((item) => item.status === 'pending')
  );

  // Registered frontend tools: name -> { description, parameters, requiresApproval, execute }
  const registeredTools = new Map();
  let activeController = null;

  function recordEvent(event) {
    if (maxEvents > 0) {
      setEvents((prev) => {
        const next = [...prev, event];
        return next.length > maxEvents ? next.slice(next.length - maxEvents) : next;
      });
    }
    if (onEvent) onEvent(event);
  }

  function upsertMessage(messageId, updater) {
    setMessages((prev) => {
      const idx = prev.findIndex((m) => m.id === messageId);
      if (idx === -1) {
        return [...prev, updater(null)];
      }
      const next = [...prev];
      next[idx] = updater(prev[idx]);
      return next;
    });
  }

  function upsertToolCall(toolCallId, updater) {
    setToolCalls((prev) => {
      const idx = prev.findIndex((t) => t.id === toolCallId);
      if (idx === -1) {
        return [...prev, updater(null)];
      }
      const next = [...prev];
      next[idx] = updater(prev[idx]);
      return next;
    });
  }

  function addInterrupt(interrupt) {
    const id = interrupt.id || randomId('hitl');
    const record = {
      id,
      status: 'pending',
      createdAt: Date.now(),
      ...interrupt,
    };
    setInterrupts((prev) => {
      const idx = prev.findIndex((item) => item.id === id);
      if (idx === -1) return [...prev, record];
      const next = [...prev];
      next[idx] = { ...prev[idx], ...record };
      return next;
    });
    setStatus('awaiting_approval');
    return record;
  }

  async function maybeInvokeFrontendTool(call) {
    const tool = registeredTools.get(call.name);
    if (!tool) return;

    const parsedArgs = safeJsonParse(call.argsRaw);
    if (tool.requiresApproval) {
      addInterrupt({
        id: call.id,
        kind: 'tool_approval',
        toolCallId: call.id,
        toolName: call.name,
        title: tool.title || `Approve ${call.name}`,
        description: tool.description || '',
        args: parsedArgs,
      });
      return;
    }

    if (typeof tool.execute === 'function') {
      try {
        const result = await tool.execute(parsedArgs, {
          state: state(),
          setState,
          toolCallId: call.id,
        });
        upsertToolCall(call.id, (prev) => ({
          ...prev,
          status: 'completed',
          result,
        }));
      } catch (err) {
        upsertToolCall(call.id, (prev) => ({
          ...prev,
          status: 'error',
          error: err?.message || String(err),
        }));
      }
    }
  }

  function applyEvent(event) {
    if (!event || typeof event !== 'object' || !event.type) return;
    recordEvent(event);

    switch (event.type) {
      case EventType.RUN_STARTED: {
        if (event.threadId) setThreadId(event.threadId);
        if (event.runId) setRunId(event.runId);
        setError(null);
        setStatus('running');
        break;
      }

      case EventType.RUN_FINISHED: {
        const hasPending = interrupts().some((i) => i.status === 'pending');
        setStatus(hasPending ? 'awaiting_approval' : 'finished');
        break;
      }

      case EventType.RUN_ERROR: {
        setError({
          message: event.message || 'Agent run failed',
          code: event.code || 'RUN_ERROR',
        });
        setStatus('error');
        break;
      }

      case EventType.STEP_STARTED: {
        const name = event.stepName || 'step';
        setSteps((prev) => [
          ...prev,
          {
            name,
            status: 'running',
            startedAt: event.timestamp || Date.now(),
            finishedAt: null,
          },
        ]);
        break;
      }

      case EventType.STEP_FINISHED: {
        const name = event.stepName || 'step';
        setSteps((prev) => {
          const next = [...prev];
          for (let i = next.length - 1; i >= 0; i--) {
            if (next[i].name === name && next[i].status === 'running') {
              next[i] = {
                ...next[i],
                status: 'completed',
                finishedAt: event.timestamp || Date.now(),
              };
              return next;
            }
          }
          return [
            ...next,
            {
              name,
              status: 'completed',
              startedAt: event.timestamp || Date.now(),
              finishedAt: event.timestamp || Date.now(),
            },
          ];
        });
        break;
      }

      case EventType.TEXT_MESSAGE_START: {
        const id = event.messageId || randomId('msg');
        upsertMessage(id, () => ({
          id,
          role: event.role || 'assistant',
          content: '',
          streaming: true,
        }));
        break;
      }

      case EventType.TEXT_MESSAGE_CONTENT:
      case EventType.TEXT_MESSAGE_CHUNK: {
        const id = event.messageId || randomId('msg');
        const delta = event.delta ?? '';
        upsertMessage(id, (prev) => ({
          id,
          role: prev?.role || event.role || 'assistant',
          content: (prev?.content || '') + delta,
          streaming: true,
        }));
        break;
      }

      case EventType.TEXT_MESSAGE_END: {
        const id = event.messageId;
        if (id) {
          upsertMessage(id, (prev) =>
            prev
              ? { ...prev, streaming: false }
              : { id, role: 'assistant', content: '', streaming: false }
          );
        }
        break;
      }

      case EventType.MESSAGES_SNAPSHOT: {
        if (Array.isArray(event.messages)) {
          setMessages(event.messages);
        }
        break;
      }

      case EventType.TOOL_CALL_START: {
        const id = event.toolCallId || randomId('tc');
        upsertToolCall(id, () => ({
          id,
          name: event.toolCallName || 'tool',
          parentMessageId: event.parentMessageId || null,
          argsRaw: '',
          args: null,
          status: 'streaming',
          result: null,
        }));
        break;
      }

      case EventType.TOOL_CALL_ARGS:
      case EventType.TOOL_CALL_CHUNK: {
        const id = event.toolCallId || randomId('tc');
        const delta = event.delta ?? '';
        upsertToolCall(id, (prev) => ({
          id,
          name: prev?.name || event.toolCallName || 'tool',
          parentMessageId: prev?.parentMessageId || event.parentMessageId || null,
          argsRaw: (prev?.argsRaw || '') + delta,
          args: prev?.args ?? null,
          status: 'streaming',
          result: prev?.result ?? null,
        }));
        break;
      }

      case EventType.TOOL_CALL_END: {
        const id = event.toolCallId;
        if (id) {
          let finalized = null;
          upsertToolCall(id, (prev) => {
            const raw = prev?.argsRaw || '';
            finalized = {
              ...(prev || { id, name: 'tool', argsRaw: '' }),
              args: safeJsonParse(raw),
              status: 'ready',
            };
            return finalized;
          });
          if (finalized) {
            void maybeInvokeFrontendTool(finalized);
          }
        }
        break;
      }

      case EventType.TOOL_CALL_RESULT: {
        const id = event.toolCallId;
        if (id) {
          upsertToolCall(id, (prev) => ({
            ...(prev || { id, name: 'tool', argsRaw: '' }),
            status: 'completed',
            result: safeJsonParse(event.content),
          }));
        }
        break;
      }

      case EventType.STATE_SNAPSHOT: {
        setState(event.snapshot ?? {});
        break;
      }

      case EventType.STATE_DELTA: {
        if (Array.isArray(event.delta)) {
          setState((prev) => applyJsonPatch(prev, event.delta));
        }
        break;
      }

      case EventType.CUSTOM: {
        if (event.name === 'hitl.request' && event.value) {
          addInterrupt(event.value);
        } else if (event.name === 'hitl.resolved' && event.value?.id) {
          setInterrupts((prev) =>
            prev.map((item) =>
              item.id === event.value.id
                ? {
                    ...item,
                    status: event.value.approved ? 'approved' : 'rejected',
                    decision: event.value,
                    resolvedAt: Date.now(),
                  }
                : item
            )
          );
        }
        break;
      }

      default:
        break;
    }
  }

  function registerTool(name, config) {
    registeredTools.set(name, config);
    return () => registeredTools.delete(name);
  }

  async function run(input = {}) {
    const endpoint = input.url || url;
    if (!endpoint) {
      throw new Error('createAgUiClient: `url` is required to call run()');
    }
    if (typeof fetchImpl !== 'function') {
      throw new Error('createAgUiClient: no `fetch` implementation available');
    }

    abort();
    const controller = new AbortController();
    activeController = controller;

    const currentRunId = input.runId || randomId('run');
    setRunId(currentRunId);
    setError(null);
    setStatus('running');

    if (input.resetSteps !== false) {
      setSteps([]);
    }

    const toolDefs = [...registeredTools.entries()].map(([name, cfg]) => ({
      name,
      description: cfg.description || '',
      parameters: cfg.parameters || { type: 'object', properties: {} },
    }));

    const body = {
      threadId: input.threadId || threadId(),
      runId: currentRunId,
      state: input.state ?? state(),
      messages: input.messages ?? messages(),
      tools: input.tools ?? toolDefs,
      context: input.context ?? [],
      forwardedProps: input.forwardedProps ?? {},
    };

    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...headers,
          ...(input.headers || {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`AG-UI HTTP ${response.status}: ${text || response.statusText}`);
      }

      if (!response.body) {
        throw new Error('AG-UI response has no readable body');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = createSseParser(applyEvent);

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(decoder.decode(value, { stream: true }));
      }
      parser.push(decoder.decode());
      parser.flush();

      if (status() === 'running') {
        const hasPending = interrupts().some((i) => i.status === 'pending');
        setStatus(hasPending ? 'awaiting_approval' : 'finished');
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        if (status() === 'running') setStatus('idle');
        return;
      }
      setError({ message: err?.message || String(err), code: 'NETWORK_ERROR' });
      setStatus('error');
      throw err;
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
    }
  }

  async function resolveInterrupt(interruptId, decision = { approved: true }) {
    const target = interrupts().find((item) => item.id === interruptId);
    if (!target) return null;

    const approved = Boolean(decision.approved);
    const resolved = {
      ...target,
      status: approved ? 'approved' : 'rejected',
      decision,
      resolvedAt: Date.now(),
    };

    setInterrupts((prev) =>
      prev.map((item) => (item.id === interruptId ? resolved : item))
    );

    // If this was a local frontend tool awaiting approval, execute it now
    if (approved && target.kind === 'tool_approval' && target.toolName) {
      const tool = registeredTools.get(target.toolName);
      if (tool && typeof tool.execute === 'function') {
        const result = await tool.execute(decision.args ?? target.args, {
          state: state(),
          setState,
          toolCallId: target.toolCallId,
        });
        upsertToolCall(target.toolCallId, (prev) => ({
          ...prev,
          status: 'completed',
          result,
        }));
      }
    }

    // If a server resume endpoint is configured, notify the backend
    const targetResumeUrl = decision.resumeUrl || resumeUrl;
    if (targetResumeUrl && typeof fetchImpl === 'function') {
      const res = await fetchImpl(targetResumeUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...headers,
        },
        body: JSON.stringify({
          threadId: threadId(),
          runId: runId(),
          interruptId,
          approved,
          payload: decision.payload ?? null,
        }),
      });
      if (res.ok) {
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('text/event-stream') && res.body) {
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          const parser = createSseParser(applyEvent);
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            parser.push(decoder.decode(value, { stream: true }));
          }
          parser.flush();
        } else if (contentType.includes('application/json')) {
          const data = await res.json().catch(() => null);
          if (data && Array.isArray(data.delta)) {
            setState((prev) => applyJsonPatch(prev, data.delta));
          }
          if (data && data.snapshot) {
            setState(data.snapshot);
          }
        }
      }
    }

    const stillPending = interrupts().some((item) => item.status === 'pending');
    if (!stillPending && status() === 'awaiting_approval') {
      setStatus('finished');
    }

    return resolved;
  }

  function abort() {
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  }

  function reset() {
    abort();
    setStatus('idle');
    setRunId(null);
    setState(initialState);
    setMessages([]);
    setSteps([]);
    setToolCalls([]);
    setInterrupts([]);
    setError(null);
    setEvents([]);
  }

  // Automatically clean up any in-flight SSE stream if created inside a Sola component
  if (typeof onDestroy === 'function') {
    onDestroy(abort);
  }

  return {
    // Reactive Sola signals
    status,
    isRunning,
    threadId,
    runId,
    state,
    setState,
    messages,
    steps,
    toolCalls,
    interrupts,
    pendingInterrupts,
    error,
    events,

    // Actions
    run,
    applyEvent,
    registerTool,
    resolveInterrupt,
    abort,
    reset,
  };
}
