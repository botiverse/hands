import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import {
  enqueueDueDeliveries,
  handleWebhookQueue,
  processDeliveryById,
} from "../src/routes/webhooks";

// Same minimal schema as webhook_reaper.test.ts (D1-stub over better-sqlite3).
function makeDb() {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE webhooks (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      secret TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      archived_at INTEGER
    );
    CREATE TABLE webhook_deliveries (
      id TEXT PRIMARY KEY,
      webhook_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      event_id TEXT,
      external_event_id TEXT,
      feedback_submission_event_id TEXT,
      payload_json TEXT NOT NULL,
      signing_secret TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      last_attempt_at INTEGER,
      next_attempt_at INTEGER,
      last_response_status INTEGER,
      last_response_body TEXT,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER, claimed_until INTEGER
    );
  `);
  return {
    prepare(sql: string) {
      const indexes: number[] = [];
      const normalized = sql.replace(/\?(\d+)/g, (_m, i) => {
        indexes.push(Number(i));
        return "?";
      });
      const statement = sqlite.prepare(normalized);
      const bind = (...params: unknown[]) => {
        const expanded = indexes.length > 0
          ? indexes.map((index) => params[index - 1])
          : params;
        return {
          run: async () => {
            const r = statement.run(...expanded);
            return { success: true, meta: { changes: r.changes } };
          },
          all: async <T>() => ({ results: statement.all(...expanded) as T[], success: true }),
          first: async <T>() => (statement.get(...expanded) as T | undefined) ?? null,
        };
      };
      return { bind, run: () => bind().run(), all: <T>() => bind().all<T>(), first: <T>() => bind().first<T>() };
    },
  };
}

type Db = ReturnType<typeof makeDb>;

// A sendBatch-only stand-in cast to Queue: the consumer path only ever calls
// sendBatch, and the full Queue interface (metrics/send/etc.) isn't needed to
// exercise the enqueue + deliver flow. The cast keeps the typecheck honest
// without mocking a dozen unrelated members.
const env = (db: Db, queue?: { sent: string[] }) => {
  const base = { DB: db as unknown as D1Database };
  if (!queue) return base;
  const WEBHOOK_QUEUE = {
    sendBatch: async (msgs: { body: { delivery_id: string } }[]) => {
      for (const m of msgs) queue.sent.push(m.body.delivery_id);
      return { success: true };
    },
  } as unknown as Queue<unknown>;
  return { ...base, WEBHOOK_QUEUE };
};

async function insertWebhook(db: Db, id: string) {
  await db.prepare(
    `INSERT INTO webhooks (id, url, secret, enabled, archived_at) VALUES (?1,?2,?3,1,NULL)`,
  ).bind(id, `https://receiver.example/${id}`, `secret-${id}`).run();
}
async function insertDelivery(db: Db, id: string, webhookId: string, createdAt: number, opts: { status?: string; nextAttemptAt?: number | null } = {}) {
  await db.prepare(
    `INSERT INTO webhook_deliveries
     (id, webhook_id, event_type, event_id, payload_json, signing_secret, status,
      attempts, max_attempts, next_attempt_at, created_at, updated_at)
     VALUES (?1,?2,'feedback:status_changed',?3,?4,?5,?6,0,3,?7,?8,?8)`,
  ).bind(
    id, webhookId, `event-${id}`,
    JSON.stringify({ event: "feedback:status_changed", marker: `body-${id}` }),
    `frozen-${webhookId}`,
    opts.status ?? "pending",
    opts.nextAttemptAt ?? null,
    createdAt,
  ).run();
}
const ledger = (db: Db, id: string) => db.prepare(
  `SELECT status, attempts, last_error, completed_at FROM webhook_deliveries WHERE id=?1`,
).bind(id).first<{ status: string; attempts: number; last_error: string | null; completed_at: number | null }>();

const okFetch = vi.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch;

function batchOf(ids: (string | null)[]): MessageBatch<{ delivery_id?: string }> {
  return {
    queue: "hands-webhook-deliveries",
    messages: ids.map((id, i) => ({
      id: `m${i}`,
      timestamp: new Date(),
      body: id === null ? {} : { delivery_id: id },
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    })),
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  } as unknown as MessageBatch<{ delivery_id?: string }>;
}

describe("webhook queue — real-time first attempt", () => {
  it("enqueues only the pending deliveries created at that `now`", async () => {
    const db = makeDb();
    await insertWebhook(db, "w1");
    await insertDelivery(db, "d-new", "w1", 5000);
    await insertDelivery(db, "d-old", "w1", 1000);
    const sent: string[] = [];
    const n = await enqueueDueDeliveries(env(db, { sent }), 5000);
    expect(n).toBe(1);
    expect(sent).toEqual(["d-new"]);
  });

  it("processDeliveryById posts immediately and marks succeeded", async () => {
    const db = makeDb();
    await insertWebhook(db, "w1");
    await insertDelivery(db, "d1", "w1", 1);
    const outcome = await processDeliveryById(env(db), "d1", { fetchImpl: okFetch });
    expect(outcome).toBe("succeeded");
    expect(await ledger(db, "d1")).toMatchObject({ status: "succeeded", attempts: 1 });
  });

  it("queue consumer resolves ids, delivers, and acks every message", async () => {
    const db = makeDb();
    await insertWebhook(db, "w1");
    await insertDelivery(db, "d1", "w1", 1);
    await insertDelivery(db, "d2", "w1", 1);
    const batch = batchOf(["d1", "d2", "ghost", null]);
    // Inject the fetch the consumer's postOnce will use via a module seam is
    // unavailable; handleWebhookQueue uses global fetch — stub it.
    const realFetch = globalThis.fetch;
    globalThis.fetch = okFetch;
    try {
      await handleWebhookQueue(batch, env(db));
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(await ledger(db, "d1")).toMatchObject({ status: "succeeded" });
    expect(await ledger(db, "d2")).toMatchObject({ status: "succeeded" });
    for (const m of batch.messages) expect(m.ack).toHaveBeenCalled();
  });

  it("a non-pending delivery id is a no-op (duplicate queue message)", async () => {
    const db = makeDb();
    await insertWebhook(db, "w1");
    await insertDelivery(db, "d1", "w1", 1, { status: "succeeded" });
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy;
    try {
      const outcome = await processDeliveryById(env(db), "d1", { fetchImpl: fetchSpy });
      expect(outcome).toBe("already_terminal");
    } finally {
      globalThis.fetch = realFetch;
    }
    expect((fetchSpy as unknown as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("enqueues rows created after `createdAt` too, so a caller that took its timestamp early still reaches them", async () => {
    const db = makeDb();
    await insertWebhook(db, "w1");
    await insertDelivery(db, "d-before", "w1", 999);
    await insertDelivery(db, "d-at", "w1", 1000);
    await insertDelivery(db, "d-after", "w1", 1041);
    const sent: string[] = [];
    await enqueueDueDeliveries(env(db, { sent }), 1000);
    expect(sent).toEqual(["d-at", "d-after"]);
  });
});

describe("webhook queue — per-webhook order", () => {
  const recordingFetch = (posted: string[]) => vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    posted.push(JSON.parse(String(init?.body)).marker);
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;

  it("sends an older pending delivery of the same webhook before the one the message names", async () => {
    const db = makeDb();
    await insertWebhook(db, "w1");
    await insertWebhook(db, "w2");
    await insertDelivery(db, "d-old", "w1", 1000);
    await insertDelivery(db, "d-new", "w1", 2000);
    await insertDelivery(db, "d-other", "w2", 500);
    const posted: string[] = [];
    const outcome = await processDeliveryById(env(db), "d-new", { fetchImpl: recordingFetch(posted) });
    expect(outcome).toBe("succeeded");
    expect(posted).toEqual(["body-d-old", "body-d-new"]);
    expect(await ledger(db, "d-other")).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("waits while another worker is sending an older delivery of the webhook", async () => {
    const db = makeDb();
    await insertWebhook(db, "w1");
    await insertDelivery(db, "d-old", "w1", 1000);
    await insertDelivery(db, "d-new", "w1", 2000);
    await db.prepare(`UPDATE webhook_deliveries SET claimed_until = ?1 WHERE id = 'd-old'`)
      .bind(Date.now() + 30_000).run();
    const posted: string[] = [];
    const outcome = await processDeliveryById(env(db), "d-new", { fetchImpl: recordingFetch(posted) });
    expect(outcome).toBe("deferred");
    expect(posted).toEqual([]);
    expect(await ledger(db, "d-new")).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("takes over a delivery whose claim expired, still oldest first", async () => {
    const db = makeDb();
    await insertWebhook(db, "w1");
    await insertDelivery(db, "d-old", "w1", 1000);
    await insertDelivery(db, "d-new", "w1", 2000);
    await db.prepare(`UPDATE webhook_deliveries SET claimed_until = ?1 WHERE id = 'd-old'`)
      .bind(Date.now() - 1).run();
    const posted: string[] = [];
    await processDeliveryById(env(db), "d-new", { fetchImpl: recordingFetch(posted) });
    expect(posted).toEqual(["body-d-old", "body-d-new"]);
  });

  const retrying = async (db: Db, id: string, attempts: number) => {
    await db.prepare(`UPDATE webhook_deliveries SET attempts = ?2, next_attempt_at = ?3 WHERE id = ?1`)
      .bind(id, attempts, Date.now() + 300_000).run();
  };

  it("holds newer deliveries behind one whose first attempt failed, until its retry", async () => {
    const db = makeDb();
    await insertWebhook(db, "w1");
    await insertDelivery(db, "d-retrying", "w1", 1000);
    await retrying(db, "d-retrying", 1);
    await insertDelivery(db, "d-new", "w1", 2000);
    const posted: string[] = [];
    const outcome = await processDeliveryById(env(db), "d-new", { fetchImpl: recordingFetch(posted) });
    expect(outcome).toBe("deferred");
    expect(posted).toEqual([]);
  });

  it("stops holding newer deliveries once the older one failed twice", async () => {
    const db = makeDb();
    await insertWebhook(db, "w1");
    await insertDelivery(db, "d-retrying", "w1", 1000);
    await retrying(db, "d-retrying", 2);
    await insertDelivery(db, "d-new", "w1", 2000);
    const posted: string[] = [];
    const outcome = await processDeliveryById(env(db), "d-new", { fetchImpl: recordingFetch(posted) });
    expect(outcome).toBe("succeeded");
    expect(posted).toEqual(["body-d-new"]);
  });

  it("a newer delivery waits when the older one's first attempt fails in the same drain", async () => {
    const db = makeDb();
    await insertWebhook(db, "w1");
    await insertDelivery(db, "d-old", "w1", 1000);
    await insertDelivery(db, "d-new", "w1", 2000);
    const posted: string[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const marker = JSON.parse(String(init?.body)).marker;
      posted.push(marker);
      return new Response(null, { status: marker === "body-d-old" ? 503 : 204 });
    }) as unknown as typeof fetch;
    const outcome = await processDeliveryById(env(db), "d-new", { fetchImpl });
    expect(outcome).toBe("deferred");
    expect(posted).toEqual(["body-d-old"]);
    expect(await ledger(db, "d-old")).toMatchObject({ status: "pending", attempts: 1 });
  });

  it("does not re-send a row another worker sent and failed after it was read", async () => {
    const db = makeDb();
    await insertWebhook(db, "w1");
    await insertDelivery(db, "d1", "w1", 1000);
    // Between this worker's read and its claim, another worker claims d1,
    // sends it, gets an error and schedules the retry (claim cleared).
    let raced = false;
    const racingDb = {
      prepare(sql: string) {
        if (!raced && sql.includes("SET claimed_until = ?2")) {
          raced = true;
          return {
            bind: (...args: unknown[]) => ({
              run: async () => {
                await db.prepare(`UPDATE webhook_deliveries SET attempts = 1, next_attempt_at = ?1, claimed_until = NULL WHERE id = 'd1'`)
                  .bind(Date.now() + 300_000).run();
                return db.prepare(sql).bind(...args).run();
              },
            }),
          };
        }
        return db.prepare(sql);
      },
    } as unknown as Db;
    const posted: string[] = [];
    await processDeliveryById(env(racingDb), "d1", { fetchImpl: recordingFetch(posted) });
    expect(raced).toBe(true);
    expect(posted).toEqual([]);
    expect(await ledger(db, "d1")).toMatchObject({ status: "pending", attempts: 1 });
  });

  it("skips a test ping that is being sent instead of waiting for it", async () => {
    const db = makeDb();
    await insertWebhook(db, "w1");
    await insertDelivery(db, "d-ping", "w1", 1000);
    await db.prepare(`UPDATE webhook_deliveries SET event_type = 'ping', claimed_until = ?1 WHERE id = 'd-ping'`)
      .bind(Date.now() + 30_000).run();
    await insertDelivery(db, "d-new", "w1", 2000);
    const posted: string[] = [];
    const outcome = await processDeliveryById(env(db), "d-new", { fetchImpl: recordingFetch(posted) });
    expect(outcome).toBe("succeeded");
    expect(posted).toEqual(["body-d-new"]);
  });

  it("retries a held-back queue message later instead of acking it", async () => {
    const db = makeDb();
    await insertWebhook(db, "w1");
    await insertDelivery(db, "d-old", "w1", 1000);
    await insertDelivery(db, "d-new", "w1", 2000);
    await db.prepare(`UPDATE webhook_deliveries SET claimed_until = ?1 WHERE id = 'd-old'`)
      .bind(Date.now() + 30_000).run();
    const batch = batchOf(["d-new"]);
    await handleWebhookQueue(batch, env(db));
    const [message] = batch.messages;
    expect(message!.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    expect(message!.ack).not.toHaveBeenCalled();
  });

  it("queue messages for one webhook arriving newest first still post oldest first, once each", async () => {
    const db = makeDb();
    await insertWebhook(db, "w1");
    await insertDelivery(db, "d-failed-event", "w1", 1000);
    await insertDelivery(db, "d-succeeded-event", "w1", 1041);
    const posted: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = recordingFetch(posted);
    try {
      await handleWebhookQueue(batchOf(["d-succeeded-event", "d-failed-event"]), env(db));
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(posted).toEqual(["body-d-failed-event", "body-d-succeeded-event"]);
  });

  it("clears the claim when a send finishes", async () => {
    const db = makeDb();
    await insertWebhook(db, "w1");
    await insertDelivery(db, "d1", "w1", 1);
    await processDeliveryById(env(db), "d1", { fetchImpl: okFetch });
    const row = await db.prepare(`SELECT claimed_until FROM webhook_deliveries WHERE id='d1'`).bind()
      .first<{ claimed_until: number | null }>();
    expect(row?.claimed_until).toBeNull();
  });
});
