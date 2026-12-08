/**
 * Content-addressed bundle-level LTO & optimization presets for @turboschema/codegen.
 *
 * Assigns every acyclic IR subgraph a deterministic structural hash so identical
 * sub-validators (UUID, Email, enums, shared nested objects, arrays, unions) across
 * schemas and across files compile to a single shared virtual module
 * (`virtual:turboschema/sub-<hash>.js`) that Vite, Rollup, esbuild, and Bun include once.
 */

import type { CompiledIR, DiscriminatorTableIR, IRNode, NodeId } from "@turboschema/ir";

export type OptimizePreset = "balanced" | "size" | "speed";
export type InlineLevel = "none" | "leaf" | "all";

export interface CodegenOptimizeOptions {
  /**
   * Optimization preset (default: "balanced"):
   * - "balanced": inline cheap leaf checks, outline cold paths & share sub-validators via LTO
   * - "size":     aggressive outlining & cross-schema sharing for smallest bundle size
   * - "speed":    inline everything per schema for maximum hot-loop throughput
   */
  readonly optimize?: OptimizePreset;
  /** Override cross-schema content-addressed LTO sub-validator deduplication. */
  readonly lto?: boolean;
  /** Override leaf/field inlining aggressiveness ("none" | "leaf" | "all"). */
  readonly inline?: InlineLevel;
}

export interface ResolvedCodegenOptimize {
  readonly optimize: OptimizePreset;
  readonly lto: boolean;
  readonly inline: InlineLevel;
  readonly useWrapFactory: boolean;
}

export interface SharedVirtualModule {
  readonly id: string;
  readonly code: string;
}

export function resolveCodegenOptimize(
  opts?: CodegenOptimizeOptions,
): ResolvedCodegenOptimize {
  const optimize: OptimizePreset = opts?.optimize ?? "balanced";
  const inline: InlineLevel =
    opts?.inline ?? (optimize === "size" ? "none" : optimize === "speed" ? "all" : "leaf");
  const lto: boolean = opts?.lto ?? optimize !== "speed";
  const useWrapFactory = optimize !== "speed";
  return { optimize, lto, inline, useWrapFactory };
}

/** Pure, platform-neutral 128-bit double FNV-1a hash (16 hex chars, zero node: imports). */
function hash128Hex(input: string): string {
  const MASK = 0xffffffffffffffffn;
  const PRIME = 0x100000001b3n;
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x84222325cbf29ce4n;
  for (let i = 0; i < input.length; i++) {
    const c = BigInt(input.charCodeAt(i));
    h1 = ((h1 ^ c) * PRIME) & MASK;
    h2 = ((h2 ^ (c + BigInt(i & 255) + 1n)) * PRIME) & MASK;
  }
  return (
    h1.toString(16).padStart(16, "0").slice(0, 8) +
    h2.toString(16).padStart(16, "0").slice(0, 8)
  );
}

function collectDiscriminatorIds(table: DiscriminatorTableIR, out: NodeId[]): void {
  for (const c of table.cases) {
    out.push(c.target);
  }
}

function canonicalizeDiscriminator(
  table: DiscriminatorTableIR,
  hashOf: (id: NodeId) => string,
): unknown {
  return {
    key: table.key,
    cases: table.cases.map((c) => ({ value: c.value, target: hashOf(c.target) })),
  };
}

export function collectChildIds(node: IRNode): NodeId[] {
  switch (node.kind) {
    case "optional":
    case "nullable":
    case "nonoptional":
    case "default":
    case "prefault":
    case "catch":
    case "readonly":
    case "exclude":
      return [node.inner];
    case "array":
      return [node.element];
    case "set":
      return [node.value];
    case "map":
    case "record":
      return [node.key, node.value];
    case "tuple":
      return node.rest !== null ? [...node.items, node.rest] : [...node.items];
    case "union": {
      const out = [...node.options];
      if (node.discriminator) collectDiscriminatorIds(node.discriminator, out);
      return out;
    }
    case "intersection":
      return [node.left, node.right];
    case "pipe":
      return [node.in, node.out];
    case "object": {
      const out = node.properties.map((p) => p.schema);
      if (node.mode.kind === "catchall") out.push(node.mode.schema);
      return out;
    }
    default:
      return [];
  }
}

function bigIntReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? `__bi:${value.toString()}` : value;
}

function canonicalizeNode(node: IRNode, hashOf: (id: NodeId) => string): string {
  switch (node.kind) {
    case "optional":
    case "nullable":
    case "nonoptional":
    case "default":
    case "prefault":
    case "catch":
    case "readonly":
    case "exclude":
      return JSON.stringify({ ...node, inner: hashOf(node.inner) }, bigIntReplacer);
    case "array":
      return JSON.stringify({ ...node, element: hashOf(node.element) }, bigIntReplacer);
    case "set":
      return JSON.stringify({ ...node, value: hashOf(node.value) }, bigIntReplacer);
    case "map":
    case "record":
      return JSON.stringify(
        { ...node, key: hashOf(node.key), value: hashOf(node.value) },
        bigIntReplacer,
      );
    case "tuple":
      return JSON.stringify(
        {
          ...node,
          items: node.items.map(hashOf),
          rest: node.rest !== null ? hashOf(node.rest) : null,
        },
        bigIntReplacer,
      );
    case "union":
      return JSON.stringify(
        {
          ...node,
          options: node.options.map(hashOf),
          discriminator: node.discriminator
            ? canonicalizeDiscriminator(node.discriminator, hashOf)
            : null,
        },
        bigIntReplacer,
      );
    case "intersection":
      return JSON.stringify(
        { ...node, left: hashOf(node.left), right: hashOf(node.right) },
        bigIntReplacer,
      );
    case "pipe":
      return JSON.stringify(
        { ...node, in: hashOf(node.in), out: hashOf(node.out) },
        bigIntReplacer,
      );
    case "object":
      return JSON.stringify(
        {
          ...node,
          properties: node.properties.map((p) => ({ key: p.key, schema: hashOf(p.schema) })),
          mode:
            node.mode.kind === "catchall"
              ? { ...node.mode, schema: hashOf(node.mode.schema) }
              : node.mode,
        },
        bigIntReplacer,
      );
    default:
      return JSON.stringify(node, bigIntReplacer);
  }
}

function isStringFormatOrHeavy(node: Extract<IRNode, { kind: "string" }>): boolean {
  if (node.coerce || node.checks.length >= 2) return true;
  for (const c of node.checks) {
    if (
      c.kind === "regex" ||
      c.kind === "url" ||
      c.kind === "jwt" ||
      c.kind === "ipv6" ||
      c.kind === "cidrv6" ||
      c.kind === "base64" ||
      c.kind === "base64url" ||
      c.kind === "credit_card" ||
      c.kind === "iban" ||
      c.kind === "typia_date_time" ||
      c.kind === "typia_time" ||
      c.kind === "typia_regex" ||
      c.kind === "overwrite"
    ) {
      return true;
    }
  }
  return false;
}

function isLtoWorthyNode(ir: CompiledIR, id: NodeId, inline: InlineLevel): boolean {
  const node = ir.nodes[id];
  if (!node) return false;
  switch (node.kind) {
    case "any":
    case "unknown":
    case "never":
    case "null":
    case "undefined":
    case "void":
    case "nan":
    case "not_nullable":
      return false;
    case "boolean":
    case "literal":
    case "function":
      return false;
    case "string":
      if (inline === "none") {
        // Bare/range strings use compact _vStr() inline in size mode; share regex/format/heavy strings via LTO
        return node.coerce || node.checks.some((c) => c.kind !== "min_length" && c.kind !== "max_length");
      }
      if (inline === "leaf") return isStringFormatOrHeavy(node);
      return node.checks.some((c) => c.kind === "regex");
    case "number":
      if (inline === "none") {
        return (
          node.coerce ||
          node.allowNaN === true ||
          node.checks.some(
            (c) =>
              !(
                c.kind === "gt" ||
                c.kind === "lt" ||
                (c.kind === "format" && (c.format === "integer" || c.format === "safeint"))
              ),
          )
        );
      }
      if (inline === "leaf") {
        return node.coerce || node.checks.length >= 2;
      }
      return false;
    case "bigint":
    case "date":
      if (inline === "none") return true;
      return inline === "leaf" && (node.coerce || node.checks.length >= 2);
    case "enum":
      if (inline === "none") return true;
      return node.values.length >= 2;
    case "optional":
    case "nullable":
    case "nonoptional":
      return false;
    case "custom_check":
    case "custom_transform":
      return node.closure.kind === "inline";
    default:
      // All compound containers & wrappers (object, array, tuple, record, union,
      // intersection, pipe, set, map, default, prefault, catch, readonly, exclude,
      // builtin_transform) are worth sharing across schemas.
      return true;
  }
}

export interface LtoHashTable {
  getLtoModuleId(id: NodeId, nonStrict: boolean): string | null;
}

export function computeLtoHashTable(ir: CompiledIR, inline: InlineLevel): LtoHashTable {
  const n = ir.nodes.length;
  const canReachCycle = new Set<NodeId>();
  const state = new Uint8Array(n); // 0 = unvisited, 1 = visiting, 2 = done

  const dfs = (id: NodeId): boolean => {
    if (state[id] === 1) {
      canReachCycle.add(id);
      return true;
    }
    if (state[id] === 2) return canReachCycle.has(id);
    state[id] = 1;
    const node = ir.nodes[id];
    let cyclic = false;
    if (node) {
      for (const child of collectChildIds(node)) {
        if (dfs(child)) cyclic = true;
      }
    }
    state[id] = 2;
    if (cyclic) canReachCycle.add(id);
    return cyclic;
  };
  for (let i = 0; i < n; i++) dfs(i);

  const hashes = new Map<NodeId, string>();
  const getHash = (id: NodeId): string => {
    const existing = hashes.get(id);
    if (existing !== undefined) return existing;
    const node = ir.nodes[id];
    if (!node) return "missing";
    const canon = canonicalizeNode(node, getHash);
    const h = hash128Hex(canon);
    hashes.set(id, h);
    return h;
  };

  for (let i = 0; i < n; i++) {
    if (!canReachCycle.has(i)) getHash(i);
  }

  return {
    getLtoModuleId(id: NodeId, nonStrict: boolean): string | null {
      if (canReachCycle.has(id)) return null;
      if (!isLtoWorthyNode(ir, id, inline)) return null;
      const baseHash = hashes.get(id);
      if (!baseHash) return null;
      const tag = `${inline}:${nonStrict ? "ns" : "s"}:${baseHash}`;
      const finalHash = hash128Hex(tag).slice(0, 12);
      return `virtual:turboschema/sub-${finalHash}.js`;
    },
  };
}
