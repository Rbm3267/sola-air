import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createSignal,
  createDerived,
  createEffect,
  onDestroy,
  flushSync,
} from '../../core/src/signal.js';
import {
  EventType,
  createSseParser,
  applyJsonPatch,
  createAgUiClient,
  createAgUiStream,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const solaPrimitives = { createSignal, createDerived, onDestroy };

describe('@sola-air-ui/ag-ui — RFC 6902 JSON Patch', () => {
  it('applies add, replace, remove, move, copy, and test immutably', () => {
    const initial = { count: 1, items: ['a'], meta: { ready: false } };
    const next = applyJsonPatch(initial, [
      { op: 'test', path: '/count', value: 1 },
      { op: 'replace', path: '/count', value: 2 },
      { op: 'add', path: '/items/-', value: 'b' },
      { op: 'copy', from: '/meta/ready', path: '/wasReady' },
      { op: 'replace', path: '/meta/ready', value: true },
      { op: 'move', from: '/wasReady', path: '/meta/prevReady' },
      { op: 'remove', path: '/items/0' },
    ]);

    assert.deepEqual(initial, { count: 1, items: ['a'], meta: { ready: false } });
    assert.deepEqual(next, {
      count: 2,
      items: ['b'],
      meta: { ready: true, prevReady: false },
    });
  });

  it('blocks prototype pollution segments', () => {
    assert.throws(
      () => applyJsonPatch({}, [{ op: 'add', path: '/__proto__/polluted', value: true }]),
      /Forbidden JSON Pointer segment/
    );
    assert.throws(
      () => applyJsonPatch({}, [{ op: 'add', path: '/constructor/prototype/x', value: 1 }]),
      /Forbidden JSON Pointer segment/
    );
  });
});

describe('@sola-air-ui/ag-ui — SSE Parser', () => {
  it('handles arbitrary chunk splits, comments, and CRLF', () => {
    const received = [];
    const parser = createSseParser((ev) => received.push(ev));

    const payload =
      ': keep-alive\r\n\r\n' +
      'data: {"type":"RUN_STARTED","runId":"r1"}\r\n\r\n' +
      'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"m1","delta":"hello"}\n\n' +
      'data: [DONE]\n\n';

    // Feed 5 bytes at a time to verify boundary resilience
    for (let i = 0; i < payload.length; i += 5) {
      parser.push(payload.slice(i, i + 5));
    }
    parser.flush();

    assert.equal(received.length, 2);
    assert.equal(received[0].type, EventType.RUN_STARTED);
    assert.equal(received[1].delta, 'hello');
  });
});

describe('@sola-air-ui/ag-ui — Reactive Sola Client + Server SSE', () => {
  it('streams lifecycle, text, tool calls, and STATE_DELTA into Sola signals', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/ag-ui' && req.method === 'POST') {
        const stream = createAgUiStream(res, { threadId: 't_test', runId: 'r_test' });
        stream.startRun();
        stream.stateSnapshot({ progress: 0, directories: [] });
        stream.startStep('scan_site');
        stream.stateDelta([
          { op: 'replace', path: '/progress', value: 50 },
          { op: 'add', path: '/directories/-', value: { slug: 'product-hunt', status: 'queued' } },
        ]);
        stream.finishStep('scan_site');
        stream.startText('msg_1', 'assistant');
        stream.textDelta('msg_1', 'Scanned site. ');
        stream.textDelta('msg_1', 'Ready for dispatch.');
        stream.endText('msg_1');
        stream.requestApproval({
          id: 'hitl_ph',
          title: 'Approve Product Hunt listing',
          description: 'Verify tagline before queuing.',
          directory: 'product-hunt',
        });
        stream.finishRun({ ok: true });
        stream.close();
        return;
      }

      if (req.url === '/ag-ui/approve' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              delta: [
                {
                  op: 'replace',
                  path: '/directories/0/status',
                  value: parsed.approved ? 'approved' : 'skipped',
                },
                { op: 'replace', path: '/progress', value: 100 },
              ],
            })
          );
        });
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const client = createAgUiClient({
        url: `${baseUrl}/ag-ui`,
        resumeUrl: `${baseUrl}/ag-ui/approve`,
        primitives: solaPrimitives,
      });

      const observedProgress = [];
      const dispose = createEffect(() => {
        const p = client.state()?.progress;
        if (typeof p === 'number') observedProgress.push(p);
      });

      await client.run();
      flushSync();

      assert.equal(client.status(), 'awaiting_approval');
      assert.equal(client.threadId(), 't_test');
      assert.equal(client.runId(), 'r_test');
      assert.equal(client.messages().length, 1);
      assert.equal(client.messages()[0].content, 'Scanned site. Ready for dispatch.');
      assert.equal(client.messages()[0].streaming, false);
      assert.equal(client.steps().length, 1);
      assert.equal(client.steps()[0].status, 'completed');
      assert.equal(client.pendingInterrupts().length, 1);
      assert.equal(client.state().directories[0].status, 'queued');

      // Approve the HITL interrupt and verify STATE_DELTA patch from resumeUrl
      await client.resolveInterrupt('hitl_ph', { approved: true });
      flushSync();

      assert.equal(client.status(), 'finished');
      assert.equal(client.pendingInterrupts().length, 0);
      assert.equal(client.state().directories[0].status, 'approved');
      assert.equal(client.state().progress, 100);
      assert.ok(observedProgress.includes(100));

      dispose();
    } finally {
      server.close();
    }
  });

  it('executes registered frontend tools and supports HITL approval gating', async () => {
    const client = createAgUiClient({
      initialState: { applied: [] },
      primitives: solaPrimitives,
    });
    let executedArgs = null;

    client.registerTool('apply_copy', {
      title: 'Apply headline copy',
      requiresApproval: true,
      execute: async (args, { setState }) => {
        executedArgs = args;
        setState((prev) => ({ ...prev, applied: [...prev.applied, args.headline] }));
        return { ok: true };
      },
    });

    client.applyEvent({ type: EventType.RUN_STARTED, runId: 'r2' });
    client.applyEvent({
      type: EventType.TOOL_CALL_START,
      toolCallId: 'tc_1',
      toolCallName: 'apply_copy',
    });
    client.applyEvent({
      type: EventType.TOOL_CALL_ARGS,
      toolCallId: 'tc_1',
      delta: '{"headline":"Ship faster"}',
    });
    client.applyEvent({ type: EventType.TOOL_CALL_END, toolCallId: 'tc_1' });

    // Must not execute until user approves
    assert.equal(executedArgs, null);
    assert.equal(client.status(), 'awaiting_approval');
    assert.equal(client.pendingInterrupts().length, 1);

    await client.resolveInterrupt('tc_1', { approved: true });
    assert.deepEqual(executedArgs, { headline: 'Ship faster' });
    assert.deepEqual(client.state().applied, ['Ship faster']);
    assert.equal(client.toolCalls()[0].status, 'completed');
  });
});

describe('@sola-air-ui/ag-ui — Client Bundle Size Budget', () => {
  it('stays under 7.5 kB gzipped unminified across protocol + patch + client sources', () => {
    const srcFiles = ['../src/protocol.js', '../src/patch.js', '../src/client.js'];
    const combined = srcFiles
      .map((rel) => readFileSync(path.resolve(__dirname, rel), 'utf8'))
      .join('\n');
    const gzipBytes = gzipSync(Buffer.from(combined, 'utf8'), { level: 9 }).length;
    const gzipKb = (gzipBytes / 1024).toFixed(2);
    assert.ok(
      gzipBytes < 7680,
      `Expected @sola-air-ui/ag-ui unminified client sources to stay < 7.5 kB gzipped, got ${gzipKb} kB (${gzipBytes} bytes)`
    );
  });
});
