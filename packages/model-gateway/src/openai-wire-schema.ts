type Schema = Record<string, unknown>;
type Projection = { value: unknown; relaxed: boolean };
type RefImpact = 'unchanged' | 'relaxed_target' | 'cut';

function isSchemaObject(value: unknown): value is Schema {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const SCHEMA_MAPS = new Set([
  'properties',
  'patternProperties',
  'dependencies',
  'dependentSchemas',
]);
const SCHEMA_LISTS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const SCHEMA_CHILDREN = new Set([
  'additionalProperties',
  'additionalItems',
  'contains',
  'propertyNames',
  'unevaluatedProperties',
  'unevaluatedItems',
  'contentSchema',
  'not',
  'if',
  'then',
  'else',
]);

const DEFINITION_KEYS = ['$defs', 'definitions'] as const;
type DefinitionKey = (typeof DEFINITION_KEYS)[number];
const LOCAL_DEF = /^#\/(\$defs|definitions)\/((?:[^~/]|~[01])*)$/u;
// Limits are per response schema or tool parameter document, excluding its
// envelope. Do not serialize an exponentially expanded reference DAG to size it.
export const OPENAI_INLINE_SCHEMA_MAX_BYTES = 64 * 1024;
const MAX_SCHEMA_DEPTH = 128;
const MAX_EXPANDED_JSON_DEPTH = 256;
const CANNOT_INLINE = Symbol('cannot safely inline schema');
const INLINE_SIZE_LIMIT = Symbol('inlined schema exceeds byte limit');

function localReference(ref: string) {
  let pointer = ref;
  if (ref.startsWith('#') && ref.includes('%')) {
    try {
      pointer = decodeURIComponent(ref);
    } catch {
      return null;
    }
  }
  if (pointer === '#') return 'root';
  const match = LOCAL_DEF.exec(pointer);
  if (!match) return null;
  return {
    key: match[1] as DefinitionKey,
    name: match[2]!.replace(/~[01]/g, (part) => (part === '~0' ? '~' : '/')),
  };
}

/** Walk only schema slots, not instance data (e.g. const or examples). */
function mapChildSchemas(
  key: string,
  child: unknown,
  visit: (child: unknown) => unknown,
): unknown {
  if (SCHEMA_MAPS.has(key) && isSchemaObject(child)) {
    const entries = Object.entries(child);
    let changed = false;
    for (const entry of entries) {
      const schema = visit(entry[1]);
      if (schema !== entry[1]) {
        entry[1] = schema;
        changed = true;
      }
    }
    return changed ? Object.fromEntries(entries) : child;
  }
  if ((key === 'items' || SCHEMA_LISTS.has(key)) && Array.isArray(child)) {
    const list = child.map(visit);
    return list.some((item, index) => item !== child[index]) ? list : child;
  }
  return key === 'items' || SCHEMA_CHILDREN.has(key) ? visit(child) : child;
}

function definitionTable(value: unknown) {
  return isSchemaObject(value)
    ? {
        source: value,
        active: new Set<string>(),
        reachable: new Map<string, Projection>(),
      }
    : undefined;
}

/** ToolCall's required, distinct names keep its oneOf branches disjoint. */
function distinctToolNames(branches: unknown): boolean {
  if (!Array.isArray(branches)) return false;
  const names = new Set<string>();
  for (const branch of branches) {
    if (
      !isSchemaObject(branch) ||
      Object.hasOwn(branch, '$ref') ||
      branch['type'] !== 'object' ||
      !Array.isArray(branch['required']) ||
      !branch['required'].includes('name')
    )
      return false;
    const properties = branch['properties'];
    const schema = isSchemaObject(properties) ? properties['name'] : null;
    if (!isSchemaObject(schema) || Object.hasOwn(schema, '$ref')) return false;
    const name = schema['const'];
    if (typeof name !== 'string' || names.has(name)) return false;
    names.add(name);
  }
  return true;
}

/** A provider hint, never a substitute for local canonical validation.
 * Keep reachable root definitions and drop only local DFS back-edges.
 * For JsonValue this still describes all JSON: its containers can have
 * arbitrary JSON children. Keep the original for unsupported scopes or if
 * weakening a ref could instead tighten a negative or exclusive constraint. */
function projectOpenAIWireSchema(root: Schema) {
  const tables = {
    $defs: definitionTable(root['$defs']),
    definitions: definitionTable(root['definitions']),
  };
  let unsupported = false;
  let usesUnevaluated = false;
  let hasReferences = false;

  function referenceImpact(ref: string, depth: number): RefImpact {
    const pointer = localReference(ref);
    if (pointer === 'root') return 'cut'; // The document root is always active.
    const table = pointer && tables[pointer.key];
    const name = pointer?.name;
    if (!table || name === undefined || !Object.hasOwn(table.source, name)) {
      unsupported = true;
      return 'unchanged';
    }
    if (table.active.has(name)) return 'cut';
    hasReferences = true;
    let projected = table.reachable.get(name);
    if (!projected) {
      table.active.add(name);
      projected = visit(table.source[name], depth + 1);
      table.active.delete(name);
      table.reachable.set(name, projected);
    }
    return projected.relaxed ? 'relaxed_target' : 'unchanged';
  }

  function visit(value: unknown, depth: number, top = false): Projection {
    if (unsupported || !isSchemaObject(value)) return { value, relaxed: false };
    if (
      depth > MAX_SCHEMA_DEPTH ||
      Object.hasOwn(value, '$id') ||
      Object.hasOwn(value, 'id') ||
      Object.hasOwn(value, '$anchor') ||
      Object.hasOwn(value, '$dynamicAnchor') ||
      Object.hasOwn(value, '$dynamicRef') ||
      Object.hasOwn(value, '$recursiveAnchor') ||
      Object.hasOwn(value, '$recursiveRef') ||
      // OpenAPI discriminator mappings (even implicit ones) can name
      // definitions without a $ref in a JSON Schema slot.
      Object.hasOwn(value, 'discriminator') ||
      (!top &&
        (Object.hasOwn(value, '$defs') || Object.hasOwn(value, 'definitions')))
    ) {
      unsupported = true;
      return { value, relaxed: false };
    }
    usesUnevaluated ||=
      Object.hasOwn(value, 'unevaluatedProperties') ||
      Object.hasOwn(value, 'unevaluatedItems');
    let next = value;
    let relaxed = false;
    let childRelaxed = false;
    function visitChild(child: unknown): unknown {
      const result = visit(child, depth + 1);
      childRelaxed ||= result.relaxed;
      return result.value;
    }
    for (const [key, child] of Object.entries(value)) {
      if (unsupported) break;
      const ref =
        key === '$ref' && typeof child === 'string'
          ? referenceImpact(child, depth)
          : 'unchanged';
      if (ref !== 'unchanged') relaxed = true;
      // Internal ToolCall annotations are not provider-side schemas. In
      // particular x-result-schema would pull in entire tool *results*.
      if (key === 'x-result-schema' || key === 'x-roles' || ref === 'cut') {
        if (next === value) next = { ...value };
        delete next[key];
        continue;
      }
      childRelaxed = false;
      const projected = mapChildSchemas(key, child, visitChild);
      // A broader predicate under `not` or `if` can reject more values. A
      // broader oneOf branch can overlap, unless names still separate them.
      if (childRelaxed) {
        if (
          key === 'not' ||
          key === 'if' ||
          (key === 'contains' && Object.hasOwn(value, 'maxContains')) ||
          (key === 'oneOf' && !distinctToolNames(projected))
        )
          unsupported = true;
        relaxed = true;
      }
      if (projected !== child) {
        if (next === value) next = { ...value };
        next[key] = projected;
      }
    }
    return { value: next, relaxed };
  }

  // Build without mutating or serializing the caller's (possibly shared)
  // canonical schema. Unchanged subtrees need no copy or cache entry.
  const result = visit(root, 0, true);
  // Removing a ref can change which properties/items count as evaluated.
  if (unsupported || (usesUnevaluated && result.relaxed))
    return { schema: root, hasReferences: false };
  const projected = result.value as Schema;
  let next = projected;
  for (const key of DEFINITION_KEYS) {
    const table = tables[key];
    if (!table) continue;
    const names = Object.keys(table.source);
    const entries = names
      .filter((name) => table.reachable.has(name))
      .map((name) => [name, table.reachable.get(name)!.value] as const);
    if (
      entries.length !== 0 &&
      entries.length === names.length &&
      entries.every(([name, schema]) => schema === table.source[name])
    )
      continue;
    if (next === projected) next = { ...projected };
    if (entries.length) next[key] = Object.fromEntries(entries);
    else delete next[key];
  }
  return { schema: next, hasReferences };
}

/** Resolve the projected graph once per node; repeated refs share subtrees
 * here, but serialize as independent, fully expanded schemas on the wire. */
function inlineLocalReferences(root: Schema): Schema {
  const dialect = root['$schema'];
  const conjunctiveSiblings =
    dialect === undefined ||
    (typeof dialect === 'string' &&
      /^https?:\/\/json-schema\.org\/draft\/(?:2019-09|2020-12)\/schema#?$/u.test(
        dialect,
      ));
  const active = new WeakSet<Schema>();
  const cache = new WeakMap<Schema, unknown>();
  function expand(value: unknown, depth: number, top = false): unknown {
    if (!isSchemaObject(value)) return value;
    if (
      depth > MAX_SCHEMA_DEPTH ||
      active.has(value) ||
      (!top && Object.hasOwn(value, '$schema'))
    )
      throw CANNOT_INLINE;
    if (cache.has(value)) return cache.get(value);
    active.add(value);
    let next = value;
    let target: unknown;
    for (const [key, child] of Object.entries(value)) {
      if (top && (key === '$defs' || key === 'definitions')) {
        if (next === value) next = { ...value };
        delete next[key];
        continue;
      }
      if (key === '$ref') {
        const pointer = typeof child === 'string' && localReference(child);
        if (!pointer || pointer === 'root') throw CANNOT_INLINE;
        const table = root[pointer.key];
        if (!isSchemaObject(table) || !Object.hasOwn(table, pointer.name))
          throw CANNOT_INLINE;
        const schema = table[pointer.name];
        if (typeof schema !== 'boolean' && !isSchemaObject(schema))
          throw CANNOT_INLINE;
        target = expand(schema, depth + 1);
        if (next === value) next = { ...value };
        delete next[key];
        continue;
      }
      const projected = mapChildSchemas(key, child, (schema) =>
        expand(schema, depth + 1),
      );
      if (projected !== child) {
        if (next === value) next = { ...value };
        next[key] = projected;
      }
    }
    let inlined: unknown = next;
    if (target !== undefined) {
      const hasSiblings = Object.keys(next).some(
        (key) => !top || key !== '$schema',
      );
      if (!hasSiblings && !top) {
        inlined = target;
      } else if (!hasSiblings && isSchemaObject(target)) {
        inlined =
          dialect === undefined ? target : { $schema: dialect, ...target };
      } else {
        // Conjunction would activate ignored siblings in explicit legacy
        // dialects such as Draft-07. Leave those documents in prune-only form.
        if (hasSiblings && !conjunctiveSiblings) throw CANNOT_INLINE;
        // Do not spread the target's keywords over sibling constraints (or
        // the reverse). This also handles existing allOf arms.
        const allOf = next['allOf'];
        if (allOf !== undefined && !Array.isArray(allOf)) throw CANNOT_INLINE;
        inlined = { ...next, allOf: [target, ...(allOf ?? [])] };
      }
    }
    active.delete(value);
    cache.set(value, inlined);
    return inlined;
  }
  return expand(root, 0, true) as Schema;
}

/** Exact compact UTF-8 size for a JSON document, with saturating accumulation.
 * Memoizing only the subtree's cost counts it at each occurrence without
 * walking every expanded path. No over-limit JSON string is materialized. */
function assertInlineSize(root: Schema): void {
  type Size = { bytes: number; height: number };
  const sizes = new WeakMap<object, Size | null>();
  const checkBytes = (bytes: number) => {
    if (bytes > OPENAI_INLINE_SCHEMA_MAX_BYTES) throw INLINE_SIZE_LIMIT;
  };
  const quotedBytes = (text: string) => {
    checkBytes(text.length); // A lower bound before quoting a large string.
    return Buffer.byteLength(JSON.stringify(text), 'utf8');
  };
  function measure(value: unknown, depth: number): Size {
    if (depth > MAX_EXPANDED_JSON_DEPTH) throw CANNOT_INLINE;
    if (typeof value === 'string')
      return { bytes: quotedBytes(value), height: 0 };
    if (typeof value === 'number')
      return {
        bytes: Number.isFinite(value) ? String(value).length : 4,
        height: 0,
      };
    if (typeof value === 'boolean') return { bytes: value ? 4 : 5, height: 0 };
    if (value === null) return { bytes: 4, height: 0 };
    if (typeof value !== 'object') throw CANNOT_INLINE;
    const known = sizes.get(value);
    if (known === null) throw CANNOT_INLINE;
    if (known) {
      if (depth + known.height > MAX_EXPANDED_JSON_DEPTH) throw CANNOT_INLINE;
      return known;
    }
    const prototype = Object.getPrototypeOf(value);
    if (
      typeof (value as Schema)['toJSON'] === 'function' ||
      (!Array.isArray(value) &&
        prototype !== Object.prototype &&
        prototype !== null)
    )
      throw CANNOT_INLINE;
    sizes.set(value, null);
    let bytes = 2;
    let height = 0;
    let comma = 0;
    const add = (child: unknown, keyBytes = 0) => {
      const size = measure(child, depth + 1);
      bytes += comma + keyBytes + size.bytes;
      checkBytes(bytes);
      height = Math.max(height, 1 + size.height);
      comma = 1;
    };
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++)
        add(value[index] === undefined ? null : value[index]);
    } else {
      for (const [key, child] of Object.entries(value)) {
        if (child !== undefined) add(child, quotedBytes(key) + 1);
      }
    }
    const size = { bytes, height };
    sizes.set(value, size);
    return size;
  }
  measure(root, 0);
}

export function prepareOpenAIWireSchema(root: Schema): {
  schema: Schema;
  inlineSizeLimited?: true;
} {
  const { schema, hasReferences } = projectOpenAIWireSchema(root);
  if (!hasReferences) return { schema };
  try {
    const inlined = inlineLocalReferences(schema);
    assertInlineSize(inlined);
    return { schema: inlined };
  } catch (error) {
    if (error === INLINE_SIZE_LIMIT) return { schema, inlineSizeLimited: true };
    if (error === CANNOT_INLINE) return { schema };
    throw error;
  }
}
