/**
 * Realistic 12-schema Cloudflare Worker + Durable Object benchmark suite.
 *
 * Models a collaborative workspace SaaS Worker + Durable Object:
 *  - 9 HTTP API / webhook / audit schemas (CreateUser, CreateProject, UpdateProject,
 *    CreateInvite, CreateApiToken, ListQuery, WebhookEvent, AuditLogEntry, BillingWebhook)
 *  - 2 Durable Object WebSocket discriminated unions (ClientMessage 4 variants,
 *    ServerEvent 3 variants)
 *  - 1 Durable Object persisted storage snapshot (RoomSnapshot)
 *
 * Every library runs the exact same 12 schemas, the exact same 16 valid polymorphic
 * payloads, and the exact same 16 invalid payloads. For each library, the native Worker
 * and the turboschema Worker compile the EXACT SAME TypeScript source file — differing
 * only by adding `turboschemaEsbuild()` to the esbuild plugin list.
 */

export const SCHEMA_COUNT = 12;

export const SHARED_PAYLOADS_AND_HARNESS = `
type Validator = (v: unknown) => boolean;

interface Case {
  readonly schema: number;
  readonly raw: string;
  readonly obj: unknown;
}

const RAW_VALID: ReadonlyArray<readonly [number, unknown]> = [
  // 0: CreateUser
  [0, {
    email: "alice@acme.dev",
    name: "Alice Rivera",
    role: "admin",
    avatarUrl: ["https:", "", "cdn.acme.dev", "avatars", "alice.png"].join("/"),
    timezone: "America/Los_Angeles",
  }],
  // 1: CreateProject
  [1, {
    orgId: "550e8400-e29b-41d4-a716-446655440000",
    slug: "edge-runtime",
    name: "Edge Runtime Workspace",
    visibility: "team",
    tags: ["workers", "durable-objects", "v8"],
    settings: { retentionDays: 90, allowGuests: false, region: "wnam" },
  }],
  // 2: UpdateProject
  [2, {
    name: "Edge Runtime v2",
    visibility: "private",
    tags: ["workers", "production"],
    archived: false,
  }],
  // 3: CreateInvite
  [3, {
    projectId: "6ba7b810-9dad-41d1-80b4-00c04fd430c8",
    email: "bob@acme.dev",
    role: "member",
    expiresInHours: 72,
    message: "Welcome to the team workspace",
  }],
  // 4: CreateApiToken
  [4, {
    name: "ci-deploy-worker",
    scopes: ["read", "write", "deploy"],
    expiresAt: 1798761600,
    ipAllowlist: ["192.0.2.10", "198.51.100.42"],
  }],
  // 5: ListQuery
  [5, {
    limit: 50,
    cursor: "eyJpZCI6MTAwfQ",
    sort: "updated_desc",
    includeArchived: false,
    query: "durable",
  }],
  // 6: WebhookEvent
  [6, {
    id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    event: "deploy.succeeded",
    timestamp: 1744000123,
    actorId: "550e8400-e29b-41d4-a716-446655440001",
    deliveryAttempt: 1,
    payload: {
      projectId: "6ba7b810-9dad-41d1-80b4-00c04fd430c8",
      env: "prod",
      commitSha: "9720306abcdef1234567890",
    },
  }],
  // 7: AuditLogEntry
  [7, {
    id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    actorId: "550e8400-e29b-41d4-a716-446655440000",
    action: "token.created",
    resourceType: "token",
    resourceId: "tok_01J9XYZ88412",
    ok: true,
    durationMs: 14,
    timestamp: 1744000500,
  }],
  // 8: BillingWebhook
  [8, {
    invoiceId: "in_1R8k2mABC991",
    customerId: "cus_Q7mN00123",
    amountCents: 4900,
    currency: "USD",
    status: "paid",
    paidAt: 1744000900,
  }],
  // 9: ClientMessage — join
  [9, {
    type: "join",
    roomId: "123e4567-e89b-42d3-a456-426614174000",
    user: "leostera",
    spectator: false,
  }],
  // 9: ClientMessage — cursor
  [9, {
    type: "cursor",
    x: 420,
    y: 180,
    seq: 9912,
  }],
  // 9: ClientMessage — patch
  [9, {
    type: "patch",
    rev: 12,
    ops: [
      { op: "set", key: "title", val: "Hello Durable Objects" },
      { op: "set", key: "author", val: "leostera" },
      { op: "del", key: "draft" },
    ],
  }],
  // 9: ClientMessage — ping
  [9, {
    type: "ping",
    ts: 1744001000,
  }],
  // 10: ServerEvent — presence
  [10, {
    type: "presence",
    roomId: "123e4567-e89b-42d3-a456-426614174000",
    activeUsers: 2,
    members: [
      { id: "550e8400-e29b-41d4-a716-446655440000", name: "Alice", color: "#d49b1a" },
      { id: "550e8400-e29b-41d4-a716-446655440001", name: "Bob", color: "#2f2617" },
    ],
  }],
  // 10: ServerEvent — ack
  [10, {
    type: "ack",
    rev: 13,
    applied: 3,
  }],
  // 11: RoomSnapshot
  [11, {
    roomId: "123e4567-e89b-42d3-a456-426614174000",
    rev: 48,
    updatedAt: 1744001200,
    locked: false,
    title: "Q4 Architecture Review",
    entries: [
      { key: "summary", val: "Move validation ahead of time", updatedBy: "550e8400-e29b-41d4-a716-446655440000" },
      { key: "status", val: "approved", updatedBy: "550e8400-e29b-41d4-a716-446655440001" },
    ],
  }],
];

const RAW_INVALID: ReadonlyArray<readonly [number, unknown]> = [
  // 0: bad email
  [0, { email: "not-an-email", name: "Alice", role: "admin" }],
  // 1: invalid nested region enum
  [1, {
    orgId: "550e8400-e29b-41d4-a716-446655440000",
    slug: "edge",
    name: "Edge",
    visibility: "team",
    tags: ["workers"],
    settings: { retentionDays: 90, allowGuests: false, region: "mars" },
  }],
  // 2: extra unknown key on strict object
  [2, { name: "Ok", unexpected: true }],
  // 3: bad UUID
  [3, { projectId: "not-a-uuid", email: "bob@acme.dev", role: "member", expiresInHours: 24 }],
  // 4: empty scopes array (min 1)
  [4, { name: "tok", scopes: [] }],
  // 5: limit out of range (> 100)
  [5, { limit: 500, sort: "created_desc" }],
  // 6: commitSha too short (< 7)
  [6, {
    id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    event: "deploy.started",
    timestamp: 1744000123,
    actorId: "550e8400-e29b-41d4-a716-446655440001",
    deliveryAttempt: 1,
    payload: { projectId: "6ba7b810-9dad-41d1-80b4-00c04fd430c8", env: "prod", commitSha: "abc" },
  }],
  // 7: negative durationMs
  [7, {
    id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    actorId: "550e8400-e29b-41d4-a716-446655440000",
    action: "token.created",
    resourceType: "token",
    resourceId: "tok_1",
    ok: true,
    durationMs: -5,
    timestamp: 1744000500,
  }],
  // 8: invalid currency
  [8, { invoiceId: "in_1", customerId: "cus_1", amountCents: 100, currency: "BTC", status: "paid" }],
  // 9: join missing user
  [9, { type: "join", roomId: "123e4567-e89b-42d3-a456-426614174000" }],
  // 9: cursor negative y
  [9, { type: "cursor", x: 420, y: -5, seq: 9912 }],
  // 9: patch invalid op
  [9, { type: "patch", rev: 12, ops: [{ op: "noop", key: "k" }] }],
  // 9: unknown union tag
  [9, { type: "destroy", ts: 1 }],
  // 10: presence invalid member uuid
  [10, {
    type: "presence",
    roomId: "123e4567-e89b-42d3-a456-426614174000",
    activeUsers: 1,
    members: [{ id: "bad", name: "Alice", color: "#fff" }],
  }],
  // 10: error unknown code
  [10, { type: "error", code: "exploded", message: "boom", retryable: false }],
  // 11: RoomSnapshot extra key on nested entry
  [11, {
    roomId: "123e4567-e89b-42d3-a456-426614174000",
    rev: 1,
    updatedAt: 1744001200,
    locked: false,
    title: "Doc",
    entries: [{ key: "a", val: "b", updatedBy: "550e8400-e29b-41d4-a716-446655440000", extra: 1 }],
  }],
];

const VALID_CASES: ReadonlyArray<Case> = RAW_VALID.map(([schema, obj]) => ({
  schema,
  raw: JSON.stringify(obj),
  obj,
}));

const INVALID_CASES: ReadonlyArray<Case> = RAW_INVALID.map(([schema, obj]) => ({
  schema,
  raw: JSON.stringify(obj),
  obj,
}));

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname === "/verify") {
      const failures: string[] = [];
      for (let i = 0; i < VALID_CASES.length; i++) {
        const c = VALID_CASES[i]!;
        const fn = VALIDATORS[c.schema]!;
        if (!fn(JSON.parse(c.raw))) failures.push("valid[" + i + "] rejected");
      }
      for (let i = 0; i < INVALID_CASES.length; i++) {
        const c = INVALID_CASES[i]!;
        const fn = VALIDATORS[c.schema]!;
        if (fn(JSON.parse(c.raw))) failures.push("invalid[" + i + "] accepted");
      }
      return new Response(JSON.stringify({ ok: failures.length === 0, failures }), {
        status: failures.length === 0 ? 200 : 500,
        headers: { "content-type": "application/json" },
      });
    }

    const op = url.searchParams.get("op") ?? "noop";
    const n = Number(url.searchParams.get("n") ?? "0");
    let acc = 0;

    if (op === "json_valid") {
      const len = VALID_CASES.length;
      for (let i = 0; i < n; i++) {
        const c = VALID_CASES[i % len]!;
        if (VALIDATORS[c.schema]!(JSON.parse(c.raw))) acc++;
      }
    } else if (op === "validate_valid") {
      const len = VALID_CASES.length;
      for (let i = 0; i < n; i++) {
        const c = VALID_CASES[i % len]!;
        if (VALIDATORS[c.schema]!(c.obj)) acc++;
      }
    } else if (op === "json_invalid") {
      const len = INVALID_CASES.length;
      for (let i = 0; i < n; i++) {
        const c = INVALID_CASES[i % len]!;
        if (!VALIDATORS[c.schema]!(JSON.parse(c.raw))) acc++;
      }
    } else if (op === "validate_invalid") {
      const len = INVALID_CASES.length;
      for (let i = 0; i < n; i++) {
        const c = INVALID_CASES[i % len]!;
        if (!VALIDATORS[c.schema]!(c.obj)) acc++;
      }
    }

    return new Response(String(acc));
  },
};
`;

export const ZOD_APP_SRC = `import { z } from "zod";

const CreateUser = z.strictObject({
  email: z.email(),
  name: z.string().min(1).max(80),
  role: z.enum(["owner", "admin", "member", "viewer"]),
  avatarUrl: z.url().optional(),
  timezone: z.string().min(1).max(64).optional(),
});

const CreateProject = z.strictObject({
  orgId: z.uuid(),
  slug: z.string().min(1).max(48),
  name: z.string().min(1).max(80),
  visibility: z.enum(["private", "team", "public"]),
  tags: z.array(z.string().min(1).max(32)).max(16),
  settings: z.strictObject({
    retentionDays: z.int32().min(1).max(3650),
    allowGuests: z.boolean(),
    region: z.enum(["wnam", "enam", "weur", "apac"]),
  }),
});

const UpdateProject = z.strictObject({
  name: z.string().min(1).max(80).optional(),
  visibility: z.enum(["private", "team", "public"]).optional(),
  tags: z.array(z.string().min(1).max(32)).max(16).optional(),
  archived: z.boolean().optional(),
});

const CreateInvite = z.strictObject({
  projectId: z.uuid(),
  email: z.email(),
  role: z.enum(["admin", "member", "viewer"]),
  expiresInHours: z.int32().min(1).max(720),
  message: z.string().max(280).optional(),
});

const CreateApiToken = z.strictObject({
  name: z.string().min(1).max(64),
  scopes: z.array(z.enum(["read", "write", "admin", "deploy"])).min(1).max(4),
  expiresAt: z.int32().min(0).optional(),
  ipAllowlist: z.array(z.string().min(7).max(45)).max(10).optional(),
});

const ListQuery = z.strictObject({
  limit: z.int32().min(1).max(100),
  cursor: z.string().min(1).max(128).optional(),
  sort: z.enum(["created_desc", "updated_desc", "name_asc"]),
  includeArchived: z.boolean().optional(),
  query: z.string().max(128).optional(),
});

const WebhookEvent = z.strictObject({
  id: z.uuid(),
  event: z.enum(["deploy.started", "deploy.succeeded", "deploy.failed", "member.joined"]),
  timestamp: z.int32().min(0),
  actorId: z.uuid(),
  deliveryAttempt: z.int32().min(1).max(10),
  payload: z.strictObject({
    projectId: z.uuid(),
    env: z.enum(["prod", "staging", "dev"]),
    commitSha: z.string().min(7).max(40),
  }),
});

const AuditLogEntry = z.strictObject({
  id: z.uuid(),
  actorId: z.uuid(),
  action: z.string().min(1).max(64),
  resourceType: z.enum(["project", "member", "token", "webhook"]),
  resourceId: z.string().min(1).max(64),
  ok: z.boolean(),
  durationMs: z.int32().min(0),
  timestamp: z.int32().min(0),
});

const BillingWebhook = z.strictObject({
  invoiceId: z.string().min(1).max(64),
  customerId: z.string().min(1).max(64),
  amountCents: z.int32().min(0),
  currency: z.enum(["USD", "EUR", "GBP"]),
  status: z.enum(["paid", "open", "void", "failed"]),
  paidAt: z.int32().min(0).optional(),
});

const ClientMessage = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("join"),
    roomId: z.uuid(),
    user: z.string().min(1).max(32),
    spectator: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("cursor"),
    x: z.int32().min(0),
    y: z.int32().min(0),
    seq: z.uint32(),
  }),
  z.strictObject({
    type: z.literal("patch"),
    rev: z.int32().min(0),
    ops: z.array(z.strictObject({
      op: z.enum(["set", "del"]),
      key: z.string().min(1).max(64),
      val: z.string().max(1024).optional(),
    })).max(50),
  }),
  z.strictObject({
    type: z.literal("ping"),
    ts: z.int32().min(0),
  }),
]);

const ServerEvent = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("presence"),
    roomId: z.uuid(),
    activeUsers: z.int32().min(0),
    members: z.array(z.strictObject({
      id: z.uuid(),
      name: z.string().min(1).max(32),
      color: z.string().min(4).max(7),
    })).max(64),
  }),
  z.strictObject({
    type: z.literal("ack"),
    rev: z.int32().min(0),
    applied: z.int32().min(0),
  }),
  z.strictObject({
    type: z.literal("error"),
    code: z.enum(["rate_limited", "invalid_patch", "unauthorized", "room_full"]),
    message: z.string().min(1).max(200),
    retryable: z.boolean(),
  }),
]);

const RoomSnapshot = z.strictObject({
  roomId: z.uuid(),
  rev: z.int32().min(0),
  updatedAt: z.int32().min(0),
  locked: z.boolean(),
  title: z.string().min(1).max(120),
  entries: z.array(z.strictObject({
    key: z.string().min(1).max(64),
    val: z.string().max(1024),
    updatedBy: z.uuid(),
  })).max(200),
});

const VALIDATORS: ReadonlyArray<Validator> = [
  (v) => CreateUser.safeParse(v).success,
  (v) => CreateProject.safeParse(v).success,
  (v) => UpdateProject.safeParse(v).success,
  (v) => CreateInvite.safeParse(v).success,
  (v) => CreateApiToken.safeParse(v).success,
  (v) => ListQuery.safeParse(v).success,
  (v) => WebhookEvent.safeParse(v).success,
  (v) => AuditLogEntry.safeParse(v).success,
  (v) => BillingWebhook.safeParse(v).success,
  (v) => ClientMessage.safeParse(v).success,
  (v) => ServerEvent.safeParse(v).success,
  (v) => RoomSnapshot.safeParse(v).success,
];
${SHARED_PAYLOADS_AND_HARNESS}`;

export const VALIBOT_APP_SRC = `import * as v from "valibot";

const int32 = (min: number, max = 2147483647) =>
  v.pipe(v.number(), v.integer(), v.minValue(min), v.maxValue(max));
const uint32 = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(4294967295));
const str = (min: number, max: number) =>
  min > 0 ? v.pipe(v.string(), v.minLength(min), v.maxLength(max)) : v.pipe(v.string(), v.maxLength(max));
const uuid = v.pipe(v.string(), v.uuid());
const email = v.pipe(v.string(), v.email());
const url = v.pipe(v.string(), v.url());

const CreateUser = v.strictObject({
  email,
  name: str(1, 80),
  role: v.picklist(["owner", "admin", "member", "viewer"]),
  avatarUrl: v.optional(url),
  timezone: v.optional(str(1, 64)),
});

const CreateProject = v.strictObject({
  orgId: uuid,
  slug: str(1, 48),
  name: str(1, 80),
  visibility: v.picklist(["private", "team", "public"]),
  tags: v.pipe(v.array(str(1, 32)), v.maxLength(16)),
  settings: v.strictObject({
    retentionDays: int32(1, 3650),
    allowGuests: v.boolean(),
    region: v.picklist(["wnam", "enam", "weur", "apac"]),
  }),
});

const UpdateProject = v.strictObject({
  name: v.optional(str(1, 80)),
  visibility: v.optional(v.picklist(["private", "team", "public"])),
  tags: v.optional(v.pipe(v.array(str(1, 32)), v.maxLength(16))),
  archived: v.optional(v.boolean()),
});

const CreateInvite = v.strictObject({
  projectId: uuid,
  email,
  role: v.picklist(["admin", "member", "viewer"]),
  expiresInHours: int32(1, 720),
  message: v.optional(str(0, 280)),
});

const CreateApiToken = v.strictObject({
  name: str(1, 64),
  scopes: v.pipe(v.array(v.picklist(["read", "write", "admin", "deploy"])), v.minLength(1), v.maxLength(4)),
  expiresAt: v.optional(int32(0)),
  ipAllowlist: v.optional(v.pipe(v.array(str(7, 45)), v.maxLength(10))),
});

const ListQuery = v.strictObject({
  limit: int32(1, 100),
  cursor: v.optional(str(1, 128)),
  sort: v.picklist(["created_desc", "updated_desc", "name_asc"]),
  includeArchived: v.optional(v.boolean()),
  query: v.optional(str(0, 128)),
});

const WebhookEvent = v.strictObject({
  id: uuid,
  event: v.picklist(["deploy.started", "deploy.succeeded", "deploy.failed", "member.joined"]),
  timestamp: int32(0),
  actorId: uuid,
  deliveryAttempt: int32(1, 10),
  payload: v.strictObject({
    projectId: uuid,
    env: v.picklist(["prod", "staging", "dev"]),
    commitSha: str(7, 40),
  }),
});

const AuditLogEntry = v.strictObject({
  id: uuid,
  actorId: uuid,
  action: str(1, 64),
  resourceType: v.picklist(["project", "member", "token", "webhook"]),
  resourceId: str(1, 64),
  ok: v.boolean(),
  durationMs: int32(0),
  timestamp: int32(0),
});

const BillingWebhook = v.strictObject({
  invoiceId: str(1, 64),
  customerId: str(1, 64),
  amountCents: int32(0),
  currency: v.picklist(["USD", "EUR", "GBP"]),
  status: v.picklist(["paid", "open", "void", "failed"]),
  paidAt: v.optional(int32(0)),
});

const ClientMessage = v.variant("type", [
  v.strictObject({
    type: v.literal("join"),
    roomId: uuid,
    user: str(1, 32),
    spectator: v.optional(v.boolean()),
  }),
  v.strictObject({
    type: v.literal("cursor"),
    x: int32(0),
    y: int32(0),
    seq: uint32,
  }),
  v.strictObject({
    type: v.literal("patch"),
    rev: int32(0),
    ops: v.pipe(
      v.array(v.strictObject({
        op: v.picklist(["set", "del"]),
        key: str(1, 64),
        val: v.optional(str(0, 1024)),
      })),
      v.maxLength(50),
    ),
  }),
  v.strictObject({
    type: v.literal("ping"),
    ts: int32(0),
  }),
]);

const ServerEvent = v.variant("type", [
  v.strictObject({
    type: v.literal("presence"),
    roomId: uuid,
    activeUsers: int32(0),
    members: v.pipe(
      v.array(v.strictObject({
        id: uuid,
        name: str(1, 32),
        color: str(4, 7),
      })),
      v.maxLength(64),
    ),
  }),
  v.strictObject({
    type: v.literal("ack"),
    rev: int32(0),
    applied: int32(0),
  }),
  v.strictObject({
    type: v.literal("error"),
    code: v.picklist(["rate_limited", "invalid_patch", "unauthorized", "room_full"]),
    message: str(1, 200),
    retryable: v.boolean(),
  }),
]);

const RoomSnapshot = v.strictObject({
  roomId: uuid,
  rev: int32(0),
  updatedAt: int32(0),
  locked: v.boolean(),
  title: str(1, 120),
  entries: v.pipe(
    v.array(v.strictObject({
      key: str(1, 64),
      val: str(0, 1024),
      updatedBy: uuid,
    })),
    v.maxLength(200),
  ),
});

const VALIDATORS: ReadonlyArray<Validator> = [
  (x) => v.safeParse(CreateUser, x).success,
  (x) => v.safeParse(CreateProject, x).success,
  (x) => v.safeParse(UpdateProject, x).success,
  (x) => v.safeParse(CreateInvite, x).success,
  (x) => v.safeParse(CreateApiToken, x).success,
  (x) => v.safeParse(ListQuery, x).success,
  (x) => v.safeParse(WebhookEvent, x).success,
  (x) => v.safeParse(AuditLogEntry, x).success,
  (x) => v.safeParse(BillingWebhook, x).success,
  (x) => v.safeParse(ClientMessage, x).success,
  (x) => v.safeParse(ServerEvent, x).success,
  (x) => v.safeParse(RoomSnapshot, x).success,
];
${SHARED_PAYLOADS_AND_HARNESS}`;

export const ARKTYPE_APP_SRC = `import { type } from "arktype";

const int32Min0 = type("0 <= number.integer <= 2147483647");
const uint32 = type("0 <= number.integer <= 4294967295");

const CreateUser = type({
  "+": "reject",
  email: "string.email",
  name: "1 <= string <= 80",
  role: "'owner' | 'admin' | 'member' | 'viewer'",
  "avatarUrl?": "string.url",
  "timezone?": "1 <= string <= 64",
});

const CreateProject = type({
  "+": "reject",
  orgId: "string.uuid",
  slug: "1 <= string <= 48",
  name: "1 <= string <= 80",
  visibility: "'private' | 'team' | 'public'",
  tags: type("1 <= string <= 32").array().atMostLength(16),
  settings: {
    "+": "reject",
    retentionDays: "1 <= number.integer <= 3650",
    allowGuests: "boolean",
    region: "'wnam' | 'enam' | 'weur' | 'apac'",
  },
});

const UpdateProject = type({
  "+": "reject",
  "name?": "1 <= string <= 80",
  "visibility?": "'private' | 'team' | 'public'",
  "tags?": type("1 <= string <= 32").array().atMostLength(16),
  "archived?": "boolean",
});

const CreateInvite = type({
  "+": "reject",
  projectId: "string.uuid",
  email: "string.email",
  role: "'admin' | 'member' | 'viewer'",
  expiresInHours: "1 <= number.integer <= 720",
  "message?": "string <= 280",
});

const CreateApiToken = type({
  "+": "reject",
  name: "1 <= string <= 64",
  scopes: type("'read' | 'write' | 'admin' | 'deploy'").array().atLeastLength(1).atMostLength(4),
  "expiresAt?": int32Min0,
  "ipAllowlist?": type("7 <= string <= 45").array().atMostLength(10),
});

const ListQuery = type({
  "+": "reject",
  limit: "1 <= number.integer <= 100",
  "cursor?": "1 <= string <= 128",
  sort: "'created_desc' | 'updated_desc' | 'name_asc'",
  "includeArchived?": "boolean",
  "query?": "string <= 128",
});

const WebhookEvent = type({
  "+": "reject",
  id: "string.uuid",
  event: "'deploy.started' | 'deploy.succeeded' | 'deploy.failed' | 'member.joined'",
  timestamp: int32Min0,
  actorId: "string.uuid",
  deliveryAttempt: "1 <= number.integer <= 10",
  payload: {
    "+": "reject",
    projectId: "string.uuid",
    env: "'prod' | 'staging' | 'dev'",
    commitSha: "7 <= string <= 40",
  },
});

const AuditLogEntry = type({
  "+": "reject",
  id: "string.uuid",
  actorId: "string.uuid",
  action: "1 <= string <= 64",
  resourceType: "'project' | 'member' | 'token' | 'webhook'",
  resourceId: "1 <= string <= 64",
  ok: "boolean",
  durationMs: int32Min0,
  timestamp: int32Min0,
});

const BillingWebhook = type({
  "+": "reject",
  invoiceId: "1 <= string <= 64",
  customerId: "1 <= string <= 64",
  amountCents: int32Min0,
  currency: "'USD' | 'EUR' | 'GBP'",
  status: "'paid' | 'open' | 'void' | 'failed'",
  "paidAt?": int32Min0,
});

const JoinMsg = type({
  "+": "reject",
  type: "'join'",
  roomId: "string.uuid",
  user: "1 <= string <= 32",
  "spectator?": "boolean",
});
const CursorMsg = type({
  "+": "reject",
  type: "'cursor'",
  x: int32Min0,
  y: int32Min0,
  seq: uint32,
});
const PatchOp = type({
  "+": "reject",
  op: "'set' | 'del'",
  key: "1 <= string <= 64",
  "val?": "string <= 1024",
});
const PatchMsg = type({
  "+": "reject",
  type: "'patch'",
  rev: int32Min0,
  ops: PatchOp.array().atMostLength(50),
});
const PingMsg = type({
  "+": "reject",
  type: "'ping'",
  ts: int32Min0,
});
const ClientMessage = JoinMsg.or(CursorMsg).or(PatchMsg).or(PingMsg);

const Member = type({
  "+": "reject",
  id: "string.uuid",
  name: "1 <= string <= 32",
  color: "4 <= string <= 7",
});
const PresenceEvt = type({
  "+": "reject",
  type: "'presence'",
  roomId: "string.uuid",
  activeUsers: int32Min0,
  members: Member.array().atMostLength(64),
});
const AckEvt = type({
  "+": "reject",
  type: "'ack'",
  rev: int32Min0,
  applied: int32Min0,
});
const ErrorEvt = type({
  "+": "reject",
  type: "'error'",
  code: "'rate_limited' | 'invalid_patch' | 'unauthorized' | 'room_full'",
  message: "1 <= string <= 200",
  retryable: "boolean",
});
const ServerEvent = PresenceEvt.or(AckEvt).or(ErrorEvt);

const SnapshotEntry = type({
  "+": "reject",
  key: "1 <= string <= 64",
  val: "string <= 1024",
  updatedBy: "string.uuid",
});
const RoomSnapshot = type({
  "+": "reject",
  roomId: "string.uuid",
  rev: int32Min0,
  updatedAt: int32Min0,
  locked: "boolean",
  title: "1 <= string <= 120",
  entries: SnapshotEntry.array().atMostLength(200),
});

const VALIDATORS: ReadonlyArray<Validator> = [
  (x) => !(CreateUser(x) instanceof type.errors),
  (x) => !(CreateProject(x) instanceof type.errors),
  (x) => !(UpdateProject(x) instanceof type.errors),
  (x) => !(CreateInvite(x) instanceof type.errors),
  (x) => !(CreateApiToken(x) instanceof type.errors),
  (x) => !(ListQuery(x) instanceof type.errors),
  (x) => !(WebhookEvent(x) instanceof type.errors),
  (x) => !(AuditLogEntry(x) instanceof type.errors),
  (x) => !(BillingWebhook(x) instanceof type.errors),
  (x) => !(ClientMessage(x) instanceof type.errors),
  (x) => !(ServerEvent(x) instanceof type.errors),
  (x) => !(RoomSnapshot(x) instanceof type.errors),
];
${SHARED_PAYLOADS_AND_HARNESS}`;

export const EFFECT_APP_SRC = `import * as S from "effect/Schema";

const int32 = (min: number, max = 2147483647) => S.Int.pipe(S.between(min, max));
const uint32 = S.Int.pipe(S.between(0, 4294967295));
const str = (min: number, max: number) =>
  min > 0 ? S.String.pipe(S.minLength(min), S.maxLength(max)) : S.String.pipe(S.maxLength(max));
const email = S.String.pipe(S.pattern(/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/));
const url = S.String.pipe(S.pattern(/^https?:\\/\\/.+$/));


const CreateUser = S.Struct({
  email,
  name: str(1, 80),
  role: S.Literal("owner", "admin", "member", "viewer"),
  avatarUrl: S.optional(url),
  timezone: S.optional(str(1, 64)),
});

const CreateProject = S.Struct({
  orgId: S.UUID,
  slug: str(1, 48),
  name: str(1, 80),
  visibility: S.Literal("private", "team", "public"),
  tags: S.Array(str(1, 32)).pipe(S.maxItems(16)),
  settings: S.Struct({
    retentionDays: int32(1, 3650),
    allowGuests: S.Boolean,
    region: S.Literal("wnam", "enam", "weur", "apac"),
  }),
});

const UpdateProject = S.Struct({
  name: S.optional(str(1, 80)),
  visibility: S.optional(S.Literal("private", "team", "public")),
  tags: S.optional(S.Array(str(1, 32)).pipe(S.maxItems(16))),
  archived: S.optional(S.Boolean),
});

const CreateInvite = S.Struct({
  projectId: S.UUID,
  email,
  role: S.Literal("admin", "member", "viewer"),
  expiresInHours: int32(1, 720),
  message: S.optional(str(0, 280)),
});

const CreateApiToken = S.Struct({
  name: str(1, 64),
  scopes: S.Array(S.Literal("read", "write", "admin", "deploy")).pipe(S.minItems(1), S.maxItems(4)),
  expiresAt: S.optional(int32(0)),
  ipAllowlist: S.optional(S.Array(str(7, 45)).pipe(S.maxItems(10))),
});

const ListQuery = S.Struct({
  limit: int32(1, 100),
  cursor: S.optional(str(1, 128)),
  sort: S.Literal("created_desc", "updated_desc", "name_asc"),
  includeArchived: S.optional(S.Boolean),
  query: S.optional(str(0, 128)),
});

const WebhookEvent = S.Struct({
  id: S.UUID,
  event: S.Literal("deploy.started", "deploy.succeeded", "deploy.failed", "member.joined"),
  timestamp: int32(0),
  actorId: S.UUID,
  deliveryAttempt: int32(1, 10),
  payload: S.Struct({
    projectId: S.UUID,
    env: S.Literal("prod", "staging", "dev"),
    commitSha: str(7, 40),
  }),
});

const AuditLogEntry = S.Struct({
  id: S.UUID,
  actorId: S.UUID,
  action: str(1, 64),
  resourceType: S.Literal("project", "member", "token", "webhook"),
  resourceId: str(1, 64),
  ok: S.Boolean,
  durationMs: int32(0),
  timestamp: int32(0),
});

const BillingWebhook = S.Struct({
  invoiceId: str(1, 64),
  customerId: str(1, 64),
  amountCents: int32(0),
  currency: S.Literal("USD", "EUR", "GBP"),
  status: S.Literal("paid", "open", "void", "failed"),
  paidAt: S.optional(int32(0)),
});

const ClientMessage = S.Union(
  S.Struct({
    type: S.Literal("join"),
    roomId: S.UUID,
    user: str(1, 32),
    spectator: S.optional(S.Boolean),
  }),
  S.Struct({
    type: S.Literal("cursor"),
    x: int32(0),
    y: int32(0),
    seq: uint32,
  }),
  S.Struct({
    type: S.Literal("patch"),
    rev: int32(0),
    ops: S.Array(S.Struct({
      op: S.Literal("set", "del"),
      key: str(1, 64),
      val: S.optional(str(0, 1024)),
    })).pipe(S.maxItems(50)),
  }),
  S.Struct({
    type: S.Literal("ping"),
    ts: int32(0),
  }),
);

const ServerEvent = S.Union(
  S.Struct({
    type: S.Literal("presence"),
    roomId: S.UUID,
    activeUsers: int32(0),
    members: S.Array(S.Struct({
      id: S.UUID,
      name: str(1, 32),
      color: str(4, 7),
    })).pipe(S.maxItems(64)),
  }),
  S.Struct({
    type: S.Literal("ack"),
    rev: int32(0),
    applied: int32(0),
  }),
  S.Struct({
    type: S.Literal("error"),
    code: S.Literal("rate_limited", "invalid_patch", "unauthorized", "room_full"),
    message: str(1, 200),
    retryable: S.Boolean,
  }),
);

const RoomSnapshot = S.Struct({
  roomId: S.UUID,
  rev: int32(0),
  updatedAt: int32(0),
  locked: S.Boolean,
  title: str(1, 120),
  entries: S.Array(S.Struct({
    key: str(1, 64),
    val: str(0, 1024),
    updatedBy: S.UUID,
  })).pipe(S.maxItems(200)),
});

const d0 = S.decodeUnknownSync(CreateUser, { onExcessProperty: "error" });
const d1 = S.decodeUnknownSync(CreateProject, { onExcessProperty: "error" });
const d2 = S.decodeUnknownSync(UpdateProject, { onExcessProperty: "error" });
const d3 = S.decodeUnknownSync(CreateInvite, { onExcessProperty: "error" });
const d4 = S.decodeUnknownSync(CreateApiToken, { onExcessProperty: "error" });
const d5 = S.decodeUnknownSync(ListQuery, { onExcessProperty: "error" });
const d6 = S.decodeUnknownSync(WebhookEvent, { onExcessProperty: "error" });
const d7 = S.decodeUnknownSync(AuditLogEntry, { onExcessProperty: "error" });
const d8 = S.decodeUnknownSync(BillingWebhook, { onExcessProperty: "error" });
const d9 = S.decodeUnknownSync(ClientMessage, { onExcessProperty: "error" });
const d10 = S.decodeUnknownSync(ServerEvent, { onExcessProperty: "error" });
const d11 = S.decodeUnknownSync(RoomSnapshot, { onExcessProperty: "error" });

function runDecode(fn: (v: unknown) => unknown, x: unknown): boolean {
  try {
    fn(x);
    return true;
  } catch {
    return false;
  }
}

const VALIDATORS: ReadonlyArray<Validator> = [
  (x) => runDecode(d0, x),
  (x) => runDecode(d1, x),
  (x) => runDecode(d2, x),
  (x) => runDecode(d3, x),
  (x) => runDecode(d4, x),
  (x) => runDecode(d5, x),
  (x) => runDecode(d6, x),
  (x) => runDecode(d7, x),
  (x) => runDecode(d8, x),
  (x) => runDecode(d9, x),
  (x) => runDecode(d10, x),
  (x) => runDecode(d11, x),
];
${SHARED_PAYLOADS_AND_HARNESS}`;

export const YUP_APP_SRC = `import * as yup from "yup";

const int32 = (min: number, max = 2147483647) =>
  yup.number().strict(true).integer().min(min).max(max);
const uint32 = yup.number().strict(true).integer().min(0).max(4294967295);
const reqStr = (min: number, max: number) =>
  yup.string().strict(true).min(min).max(max).required();
const optStr = (min: number, max: number) =>
  min > 0 ? yup.string().strict(true).min(min).max(max) : yup.string().strict(true).max(max);
const reqUuid = () => yup.string().strict(true).uuid().required();
const reqEmail = () => yup.string().strict(true).email().required();
const optUrl = () => yup.string().strict(true).url();
const reqBool = () => yup.boolean().strict(true).required();
const optBool = () => yup.boolean().strict(true);

const CreateUser = yup.object({
  email: reqEmail(),
  name: reqStr(1, 80),
  role: yup.string().strict(true).oneOf(["owner", "admin", "member", "viewer"]).required(),
  avatarUrl: optUrl(),
  timezone: optStr(1, 64),
}).strict(true).noUnknown(true);

const CreateProject = yup.object({
  orgId: reqUuid(),
  slug: reqStr(1, 48),
  name: reqStr(1, 80),
  visibility: yup.string().strict(true).oneOf(["private", "team", "public"]).required(),
  tags: yup.array(reqStr(1, 32)).max(16).required(),
  settings: yup.object({
    retentionDays: int32(1, 3650).required(),
    allowGuests: reqBool(),
    region: yup.string().strict(true).oneOf(["wnam", "enam", "weur", "apac"]).required(),
  }).strict(true).noUnknown(true).required(),
}).strict(true).noUnknown(true);

const UpdateProject = yup.object({
  name: optStr(1, 80),
  visibility: yup.string().strict(true).oneOf(["private", "team", "public"]),
  tags: yup.array(reqStr(1, 32)).max(16),
  archived: optBool(),
}).strict(true).noUnknown(true);

const CreateInvite = yup.object({
  projectId: reqUuid(),
  email: reqEmail(),
  role: yup.string().strict(true).oneOf(["admin", "member", "viewer"]).required(),
  expiresInHours: int32(1, 720).required(),
  message: optStr(0, 280),
}).strict(true).noUnknown(true);

const CreateApiToken = yup.object({
  name: reqStr(1, 64),
  scopes: yup.array(yup.string().strict(true).oneOf(["read", "write", "admin", "deploy"]).required()).min(1).max(4).required(),
  expiresAt: int32(0),
  ipAllowlist: yup.array(reqStr(7, 45)).max(10),
}).strict(true).noUnknown(true);

const ListQuery = yup.object({
  limit: int32(1, 100).required(),
  cursor: optStr(1, 128),
  sort: yup.string().strict(true).oneOf(["created_desc", "updated_desc", "name_asc"]).required(),
  includeArchived: optBool(),
  query: optStr(0, 128),
}).strict(true).noUnknown(true);

const WebhookEvent = yup.object({
  id: reqUuid(),
  event: yup.string().strict(true).oneOf(["deploy.started", "deploy.succeeded", "deploy.failed", "member.joined"]).required(),
  timestamp: int32(0).required(),
  actorId: reqUuid(),
  deliveryAttempt: int32(1, 10).required(),
  payload: yup.object({
    projectId: reqUuid(),
    env: yup.string().strict(true).oneOf(["prod", "staging", "dev"]).required(),
    commitSha: reqStr(7, 40),
  }).strict(true).noUnknown(true).required(),
}).strict(true).noUnknown(true);

const AuditLogEntry = yup.object({
  id: reqUuid(),
  actorId: reqUuid(),
  action: reqStr(1, 64),
  resourceType: yup.string().strict(true).oneOf(["project", "member", "token", "webhook"]).required(),
  resourceId: reqStr(1, 64),
  ok: reqBool(),
  durationMs: int32(0).required(),
  timestamp: int32(0).required(),
}).strict(true).noUnknown(true);

const BillingWebhook = yup.object({
  invoiceId: reqStr(1, 64),
  customerId: reqStr(1, 64),
  amountCents: int32(0).required(),
  currency: yup.string().strict(true).oneOf(["USD", "EUR", "GBP"]).required(),
  status: yup.string().strict(true).oneOf(["paid", "open", "void", "failed"]).required(),
  paidAt: int32(0),
}).strict(true).noUnknown(true);

const JoinMsg = yup.object({
  type: yup.string().strict(true).oneOf(["join"]).required(),
  roomId: reqUuid(),
  user: reqStr(1, 32),
  spectator: optBool(),
}).strict(true).noUnknown(true);

const CursorMsg = yup.object({
  type: yup.string().strict(true).oneOf(["cursor"]).required(),
  x: int32(0).required(),
  y: int32(0).required(),
  seq: uint32.required(),
}).strict(true).noUnknown(true);

const PatchMsg = yup.object({
  type: yup.string().strict(true).oneOf(["patch"]).required(),
  rev: int32(0).required(),
  ops: yup.array(
    yup.object({
      op: yup.string().strict(true).oneOf(["set", "del"]).required(),
      key: reqStr(1, 64),
      val: optStr(0, 1024),
    }).strict(true).noUnknown(true).required(),
  ).max(50).required(),
}).strict(true).noUnknown(true);

const PingMsg = yup.object({
  type: yup.string().strict(true).oneOf(["ping"]).required(),
  ts: int32(0).required(),
}).strict(true).noUnknown(true);

const PresenceEvt = yup.object({
  type: yup.string().strict(true).oneOf(["presence"]).required(),
  roomId: reqUuid(),
  activeUsers: int32(0).required(),
  members: yup.array(
    yup.object({
      id: reqUuid(),
      name: reqStr(1, 32),
      color: reqStr(4, 7),
    }).strict(true).noUnknown(true).required(),
  ).max(64).required(),
}).strict(true).noUnknown(true);

const AckEvt = yup.object({
  type: yup.string().strict(true).oneOf(["ack"]).required(),
  rev: int32(0).required(),
  applied: int32(0).required(),
}).strict(true).noUnknown(true);

const ErrorEvt = yup.object({
  type: yup.string().strict(true).oneOf(["error"]).required(),
  code: yup.string().strict(true).oneOf(["rate_limited", "invalid_patch", "unauthorized", "room_full"]).required(),
  message: reqStr(1, 200),
  retryable: reqBool(),
}).strict(true).noUnknown(true);

const RoomSnapshot = yup.object({
  roomId: reqUuid(),
  rev: int32(0).required(),
  updatedAt: int32(0).required(),
  locked: reqBool(),
  title: reqStr(1, 120),
  entries: yup.array(
    yup.object({
      key: reqStr(1, 64),
      val: yup.string().strict(true).max(1024).defined(),
      updatedBy: reqUuid(),
    }).strict(true).noUnknown(true).required(),
  ).max(200).required(),
}).strict(true).noUnknown(true);

function validateClientMessage(x: unknown): boolean {
  if (typeof x !== "object" || x === null) return false;
  switch ((x as { type?: unknown }).type) {
    case "join": return JoinMsg.isValidSync(x);
    case "cursor": return CursorMsg.isValidSync(x);
    case "patch": return PatchMsg.isValidSync(x);
    case "ping": return PingMsg.isValidSync(x);
    default: return false;
  }
}

function validateServerEvent(x: unknown): boolean {
  if (typeof x !== "object" || x === null) return false;
  switch ((x as { type?: unknown }).type) {
    case "presence": return PresenceEvt.isValidSync(x);
    case "ack": return AckEvt.isValidSync(x);
    case "error": return ErrorEvt.isValidSync(x);
    default: return false;
  }
}

const VALIDATORS: ReadonlyArray<Validator> = [
  (x) => CreateUser.isValidSync(x),
  (x) => CreateProject.isValidSync(x),
  (x) => UpdateProject.isValidSync(x),
  (x) => CreateInvite.isValidSync(x),
  (x) => CreateApiToken.isValidSync(x),
  (x) => ListQuery.isValidSync(x),
  (x) => WebhookEvent.isValidSync(x),
  (x) => AuditLogEntry.isValidSync(x),
  (x) => BillingWebhook.isValidSync(x),
  validateClientMessage,
  validateServerEvent,
  (x) => RoomSnapshot.isValidSync(x),
];
${SHARED_PAYLOADS_AND_HARNESS}`;

export const TYPIA_APP_SRC = `import typia, { type tags } from "typia";

type Int32Min0 = number & tags.Type<"int32"> & tags.Minimum<0>;
type Uint32 = number & tags.Type<"uint32">;
type Uuid = string & tags.Format<"uuid">;
type Email = string & tags.Format<"email">;
type Url = string & tags.Format<"url">;

interface CreateUser {
  email: Email;
  name: string & tags.MinLength<1> & tags.MaxLength<80>;
  role: "owner" | "admin" | "member" | "viewer";
  avatarUrl?: Url;
  timezone?: string & tags.MinLength<1> & tags.MaxLength<64>;
}

interface CreateProject {
  orgId: Uuid;
  slug: string & tags.MinLength<1> & tags.MaxLength<48>;
  name: string & tags.MinLength<1> & tags.MaxLength<80>;
  visibility: "private" | "team" | "public";
  tags: (string & tags.MinLength<1> & tags.MaxLength<32>)[] & tags.MaxItems<16>;
  settings: {
    retentionDays: number & tags.Type<"int32"> & tags.Minimum<1> & tags.Maximum<3650>;
    allowGuests: boolean;
    region: "wnam" | "enam" | "weur" | "apac";
  };
}

interface UpdateProject {
  name?: string & tags.MinLength<1> & tags.MaxLength<80>;
  visibility?: "private" | "team" | "public";
  tags?: (string & tags.MinLength<1> & tags.MaxLength<32>)[] & tags.MaxItems<16>;
  archived?: boolean;
}

interface CreateInvite {
  projectId: Uuid;
  email: Email;
  role: "admin" | "member" | "viewer";
  expiresInHours: number & tags.Type<"int32"> & tags.Minimum<1> & tags.Maximum<720>;
  message?: string & tags.MaxLength<280>;
}

interface CreateApiToken {
  name: string & tags.MinLength<1> & tags.MaxLength<64>;
  scopes: ("read" | "write" | "admin" | "deploy")[] & tags.MinItems<1> & tags.MaxItems<4>;
  expiresAt?: Int32Min0;
  ipAllowlist?: (string & tags.MinLength<7> & tags.MaxLength<45>)[] & tags.MaxItems<10>;
}

interface ListQuery {
  limit: number & tags.Type<"int32"> & tags.Minimum<1> & tags.Maximum<100>;
  cursor?: string & tags.MinLength<1> & tags.MaxLength<128>;
  sort: "created_desc" | "updated_desc" | "name_asc";
  includeArchived?: boolean;
  query?: string & tags.MaxLength<128>;
}

interface WebhookEvent {
  id: Uuid;
  event: "deploy.started" | "deploy.succeeded" | "deploy.failed" | "member.joined";
  timestamp: Int32Min0;
  actorId: Uuid;
  deliveryAttempt: number & tags.Type<"int32"> & tags.Minimum<1> & tags.Maximum<10>;
  payload: {
    projectId: Uuid;
    env: "prod" | "staging" | "dev";
    commitSha: string & tags.MinLength<7> & tags.MaxLength<40>;
  };
}

interface AuditLogEntry {
  id: Uuid;
  actorId: Uuid;
  action: string & tags.MinLength<1> & tags.MaxLength<64>;
  resourceType: "project" | "member" | "token" | "webhook";
  resourceId: string & tags.MinLength<1> & tags.MaxLength<64>;
  ok: boolean;
  durationMs: Int32Min0;
  timestamp: Int32Min0;
}

interface BillingWebhook {
  invoiceId: string & tags.MinLength<1> & tags.MaxLength<64>;
  customerId: string & tags.MinLength<1> & tags.MaxLength<64>;
  amountCents: Int32Min0;
  currency: "USD" | "EUR" | "GBP";
  status: "paid" | "open" | "void" | "failed";
  paidAt?: Int32Min0;
}

type ClientMessage =
  | {
      type: "join";
      roomId: Uuid;
      user: string & tags.MinLength<1> & tags.MaxLength<32>;
      spectator?: boolean;
    }
  | {
      type: "cursor";
      x: Int32Min0;
      y: Int32Min0;
      seq: Uint32;
    }
  | {
      type: "patch";
      rev: Int32Min0;
      ops: {
        op: "set" | "del";
        key: string & tags.MinLength<1> & tags.MaxLength<64>;
        val?: string & tags.MaxLength<1024>;
      }[] & tags.MaxItems<50>;
    }
  | {
      type: "ping";
      ts: Int32Min0;
    };

type ServerEvent =
  | {
      type: "presence";
      roomId: Uuid;
      activeUsers: Int32Min0;
      members: {
        id: Uuid;
        name: string & tags.MinLength<1> & tags.MaxLength<32>;
        color: string & tags.MinLength<4> & tags.MaxLength<7>;
      }[] & tags.MaxItems<64>;
    }
  | {
      type: "ack";
      rev: Int32Min0;
      applied: Int32Min0;
    }
  | {
      type: "error";
      code: "rate_limited" | "invalid_patch" | "unauthorized" | "room_full";
      message: string & tags.MinLength<1> & tags.MaxLength<200>;
      retryable: boolean;
    };

interface RoomSnapshot {
  roomId: Uuid;
  rev: Int32Min0;
  updatedAt: Int32Min0;
  locked: boolean;
  title: string & tags.MinLength<1> & tags.MaxLength<120>;
  entries: {
    key: string & tags.MinLength<1> & tags.MaxLength<64>;
    val: string & tags.MaxLength<1024>;
    updatedBy: Uuid;
  }[] & tags.MaxItems<200>;
}

const v0 = typia.createValidateEquals<CreateUser>();
const v1 = typia.createValidateEquals<CreateProject>();
const v2 = typia.createValidateEquals<UpdateProject>();
const v3 = typia.createValidateEquals<CreateInvite>();
const v4 = typia.createValidateEquals<CreateApiToken>();
const v5 = typia.createValidateEquals<ListQuery>();
const v6 = typia.createValidateEquals<WebhookEvent>();
const v7 = typia.createValidateEquals<AuditLogEntry>();
const v8 = typia.createValidateEquals<BillingWebhook>();
const v9 = typia.createValidateEquals<ClientMessage>();
const v10 = typia.createValidateEquals<ServerEvent>();
const v11 = typia.createValidateEquals<RoomSnapshot>();

const VALIDATORS: ReadonlyArray<Validator> = [
  (x) => v0(x).success,
  (x) => v1(x).success,
  (x) => v2(x).success,
  (x) => v3(x).success,
  (x) => v4(x).success,
  (x) => v5(x).success,
  (x) => v6(x).success,
  (x) => v7(x).success,
  (x) => v8(x).success,
  (x) => v9(x).success,
  (x) => v10(x).success,
  (x) => v11(x).success,
];
${SHARED_PAYLOADS_AND_HARNESS}`;
