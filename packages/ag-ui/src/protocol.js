// @sola-air-ui/ag-ui — AG-UI 1.0 Protocol Constants & SSE Parser
// Zero-dependency implementation of the Agent-User Interaction (AG-UI) wire format.

export const EventType = Object.freeze({
  // Lifecycle
  RUN_STARTED: 'RUN_STARTED',
  RUN_FINISHED: 'RUN_FINISHED',
  RUN_ERROR: 'RUN_ERROR',
  STEP_STARTED: 'STEP_STARTED',
  STEP_FINISHED: 'STEP_FINISHED',

  // Text Messages
  TEXT_MESSAGE_START: 'TEXT_MESSAGE_START',
  TEXT_MESSAGE_CONTENT: 'TEXT_MESSAGE_CONTENT',
  TEXT_MESSAGE_END: 'TEXT_MESSAGE_END',
  TEXT_MESSAGE_CHUNK: 'TEXT_MESSAGE_CHUNK',

  // Tool Calls
  TOOL_CALL_START: 'TOOL_CALL_START',
  TOOL_CALL_ARGS: 'TOOL_CALL_ARGS',
  TOOL_CALL_END: 'TOOL_CALL_END',
  TOOL_CALL_RESULT: 'TOOL_CALL_RESULT',
  TOOL_CALL_CHUNK: 'TOOL_CALL_CHUNK',

  // State Management
  STATE_SNAPSHOT: 'STATE_SNAPSHOT',
  STATE_DELTA: 'STATE_DELTA',
  MESSAGES_SNAPSHOT: 'MESSAGES_SNAPSHOT',

  // Activity & Custom / HITL
  ACTIVITY_SNAPSHOT: 'ACTIVITY_SNAPSHOT',
  ACTIVITY_DELTA: 'ACTIVITY_DELTA',
  RAW: 'RAW',
  CUSTOM: 'CUSTOM',
});

export function createEvent(type, payload = {}) {
  return {
    type,
    timestamp: Date.now(),
    ...payload,
  };
}

export function formatSseEvent(event) {
  return `data: ${JSON.stringify(event)}\n\n`;
}

/**
 * Incremental Server-Sent Events (SSE) parser for AG-UI streams.
 * Handles arbitrary chunk boundaries, CRLF/LF newlines, comment lines,
 * and multi-line `data:` blocks.
 */
export function createSseParser(onEvent) {
  let buffer = '';

  function dispatchBlock(block) {
    if (!block) return;
    const dataLines = [];
    const lines = block.split(/\r?\n/);
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('data:')) {
        const val = line.slice(5);
        dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
      }
    }
    if (dataLines.length === 0) return;
    const raw = dataLines.join('\n').trim();
    if (!raw || raw === '[DONE]') return;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        onEvent(parsed);
      }
    } catch {
      // Ignore malformed JSON frames rather than tearing down the stream
    }
  }

  return {
    push(chunk) {
      buffer += chunk;
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? '';
      for (const block of parts) {
        dispatchBlock(block);
      }
    },
    flush() {
      if (buffer.trim()) {
        dispatchBlock(buffer);
      }
      buffer = '';
    },
  };
}
