# `@sola-air-ui/ag-ui`

Zero-dependency **AG-UI 1.0** protocol client and SSE server emitter for **Sola AIR**.

Streams agent lifecycle steps, text tokens, tool calls, RFC 6902 `STATE_DELTA` JSON Patches, frontend tools, and Human-in-the-Loop (HITL) approval cards directly into Sola reactive signals.

## Client Usage (inside `.sola` or JS)

```js
import { createAgUiClient } from '@sola-air-ui/ag-ui/client';

const agent = createAgUiClient({
  url: '/api/ag-ui',
  resumeUrl: '/api/ag-ui/approve',
  initialState: { progress: 0, items: [] },
});

// Register a frontend tool with HITL approval
agent.registerTool('apply_fix', {
  title: 'Apply automated fix',
  requiresApproval: true,
  execute: async (args) => ({ applied: true, ...args }),
});

await agent.run({ forwardedProps: { targetUrl: 'https://example.com' } });
```

## Server Usage (Node / Vercel / Hono / Express)

```js
import { createAgUiStream } from '@sola-air-ui/ag-ui/server';

export default async function handler(req, res) {
  const stream = createAgUiStream(res);
  stream.startRun();
  stream.stateSnapshot({ progress: 0, items: [] });
  stream.startStep('scan');
  stream.stateDelta([{ op: 'replace', path: '/progress', value: 50 }]);
  stream.finishStep('scan');
  stream.requestApproval({
    id: 'hitl_1',
    title: 'Approve directory submission',
    description: 'Confirm listing copy before submitting.',
  });
  stream.finishRun();
  stream.close();
}
```
