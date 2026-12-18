// @sola-air-ui/ag-ui — Zero-Dependency RFC 6902 JSON Patch Engine
// Safely applies AG-UI STATE_DELTA patches with prototype-pollution guards.

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function decodeSegment(seg) {
  return seg.replace(/~1/g, '/').replace(/~0/g, '~');
}

function parsePointer(pointer) {
  if (pointer === '') return [];
  if (typeof pointer !== 'string' || pointer[0] !== '/') {
    throw new Error(`Invalid JSON Pointer: "${pointer}"`);
  }
  const segments = pointer.slice(1).split('/').map(decodeSegment);
  for (const seg of segments) {
    if (FORBIDDEN_KEYS.has(seg)) {
      throw new Error(`Forbidden JSON Pointer segment: "${seg}"`);
    }
  }
  return segments;
}

function deepClone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

function getAt(root, segments) {
  let curr = root;
  for (const seg of segments) {
    if (curr == null || typeof curr !== 'object') return undefined;
    curr = curr[seg];
  }
  return curr;
}

function resolveParent(root, segments) {
  let curr = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (curr == null || typeof curr !== 'object') {
      throw new Error(`Cannot traverse missing path segment "${seg}"`);
    }
    curr = curr[seg];
  }
  return { parent: curr, key: segments[segments.length - 1] };
}

function applyOne(doc, op) {
  if (!op || typeof op !== 'object') return doc;
  const segments = parsePointer(op.path);

  if (segments.length === 0) {
    if (op.op === 'add' || op.op === 'replace') return deepClone(op.value);
    if (op.op === 'remove') return undefined;
    if (op.op === 'test') {
      if (JSON.stringify(doc) !== JSON.stringify(op.value)) {
        throw new Error('JSON Patch test operation failed at root');
      }
      return doc;
    }
  }

  const { parent, key } = resolveParent(doc, segments);
  if (parent == null || typeof parent !== 'object') {
    throw new Error(`Target parent does not exist for path "${op.path}"`);
  }

  switch (op.op) {
    case 'add': {
      const val = deepClone(op.value);
      if (Array.isArray(parent)) {
        if (key === '-') {
          parent.push(val);
        } else {
          const idx = Number(key);
          if (!Number.isInteger(idx) || idx < 0 || idx > parent.length) {
            throw new Error(`Invalid array index "${key}" for add`);
          }
          parent.splice(idx, 0, val);
        }
      } else {
        parent[key] = val;
      }
      return doc;
    }
    case 'replace': {
      const val = deepClone(op.value);
      if (Array.isArray(parent)) {
        const idx = Number(key);
        if (!Number.isInteger(idx) || idx < 0 || idx >= parent.length) {
          throw new Error(`Invalid array index "${key}" for replace`);
        }
        parent[idx] = val;
      } else {
        parent[key] = val;
      }
      return doc;
    }
    case 'remove': {
      if (Array.isArray(parent)) {
        const idx = Number(key);
        if (!Number.isInteger(idx) || idx < 0 || idx >= parent.length) {
          throw new Error(`Invalid array index "${key}" for remove`);
        }
        parent.splice(idx, 1);
      } else {
        delete parent[key];
      }
      return doc;
    }
    case 'copy': {
      const fromSegs = parsePointer(op.from);
      const copied = deepClone(getAt(doc, fromSegs));
      return applyOne(doc, { op: 'add', path: op.path, value: copied });
    }
    case 'move': {
      const fromSegs = parsePointer(op.from);
      const moved = deepClone(getAt(doc, fromSegs));
      const without = applyOne(doc, { op: 'remove', path: op.from });
      return applyOne(without, { op: 'add', path: op.path, value: moved });
    }
    case 'test': {
      const actual = parent[key];
      if (JSON.stringify(actual) !== JSON.stringify(op.value)) {
        throw new Error(`JSON Patch test failed at "${op.path}"`);
      }
      return doc;
    }
    default:
      throw new Error(`Unsupported JSON Patch op: "${op.op}"`);
  }
}

/**
 * Applies an array of RFC 6902 JSON Patch operations immutably.
 */
export function applyJsonPatch(target, ops) {
  if (!Array.isArray(ops) || ops.length === 0) return target;
  let doc = deepClone(target ?? {});
  for (const op of ops) {
    doc = applyOne(doc, op);
  }
  return doc;
}
