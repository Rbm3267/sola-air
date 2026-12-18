// @sola-air-ui/ag-ui/sola — Sola AIR-bound AG-UI Client
// Pre-wires @sola-air-ui/core reactive signals and component lifecycle cleanup.

import { createSignal, createDerived, onDestroy } from '@sola-air-ui/core';
import { createAgUiClient } from './client.js';

export function createSolaAgUiClient(options = {}) {
  return createAgUiClient({
    ...options,
    primitives: {
      createSignal,
      createDerived,
      onDestroy,
      ...(options.primitives || {}),
    },
  });
}

export { EventType } from './protocol.js';
