import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { ruleMatches, validateMatch, isHighRiskExit, descriptionMatches, DEFAULT_FEEDBACK_RULES } from "../src/lib/feedback_rules";
import { handleCreateFeedbackRule, handleDeleteFeedbackRule, handleListFeedbackRules, handlePreviewFeedbackRule, handleUpdateFeedbackRule } from "../src/routes/feedback_rules";

const dir = fileURLToPath(new URL("../../migrations/sql/", import.meta.url));

function d1(sqlite: Database.Database): D1Database {
  const prepare = (sql: string) => {
    const indexes: number[] = [];
    const st = sqlite.prepare(sql.replace(/\?(\d+)/g, (_m, i) => { indexes.push(Number(i)); return "?"; }));
    const bind = (...p: unknown[]) => {
      const args = (indexes.length ? indexes.map((i) => p[i - 1]) : p).map((v) => v === undefined ? null : v);
      return {
        run: async () => ({ success: true, meta: { changes: st.run(...args).changes } }),
        all: async () => ({ success: true, results: st.all(...args) }),
        first: async () => (st.get(...args) as Record<string, unknown> | undefined) ?? null,
      };
    };
    return { bind };
  };
  return { prepare } as unknown as D1Database;
}

function harness() {
  const sqlite = new Database(":memory:");
  for (const n of readdirSync(dir).sort()) if (n.endsWith(".sql")) sqlite.exec(readFileSync(`${dir}${n}`, "utf8"));
  sqlite.prepare("INSERT INTO apps (id, slug, name, platform, created_at) VALUES ('app', 'raft-android', 'Raft', 'android', 1)").run();
  const app = new Hono<any>();
  app.use("*", async (c, next) => { c.set("admin_actor", "raft:tester@test"); await next(); });
  app.get("/r/:appId", handleListFeedbackRules);
  app.post("/r/:appId/preview", handlePreviewFeedbackRule);
  app.post("/r/:appId", handleCreateFeedbackRule);
  app.patch("/r/:appId/:ruleId", handleUpdateFeedbackRule);
  app.delete("/r/:appId/:ruleId", handleDeleteFeedbackRule);
  const env = { DB: d1(sqlite) } as unknown as Env;
  const call = (method: string, path: string, body?: unknown) => app.fetch(new Request(`https://h.test${path}`, {
    method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
  }), env);
  return { sqlite, call };
}

const kill = (extra: Record<string, unknown>) => ({
  kind: "crash", signature: "SystemKill@signaled", channel: "main", device_model: "HUAWEI P60", version_code: 12900001,
  metadata: { crash_type: "system_kill", crash_exit_reason: "signaled", crash_exit_reason_code: 2, crash_exit_status: 9,
    crash_exit_importance: 230, crash_foreground: false, device_brand: "HUAWEI", ...extra },
});

describe("feedback rule matching", () => {
  const rule = { match: { exit_reason_codes: [2], exit_statuses: [9], exit_importance_min: 200, foreground: false,
    device_brands: ["huawei"], device_models: ["huawei p*"], channels: ["main"], version_code_min: 12900000, signatures: ["SystemKill@*"] },
    protect_high_risk: true };
  it("matches every condition, case-insensitively for devices, with prefixes", () => {
    expect(ruleMatches(rule, kill({}))).toBe(true);
    expect(ruleMatches(rule, kill({ crash_exit_importance: 125 }))).toBe(false);
    expect(ruleMatches(rule, kill({ crash_foreground: true }))).toBe(false);
    expect(ruleMatches(rule, kill({ device_brand: "Xiaomi" }))).toBe(false);
    expect(ruleMatches(rule, { ...kill({}), version_code: 12800000 })).toBe(false);
    expect(ruleMatches(rule, { ...kill({}), kind: "bug" })).toBe(false);
  });
  it("protects native crashes, ANRs and Java exceptions unless told not to", () => {
    for (const extra of [{ crash_exit_reason_code: 5 }, { crash_exit_reason: "anr" }, { crash_type: "java_exception" }]) {
      expect(isHighRiskExit(kill(extra))).toBe(true);
    }
    const loose = { match: { exit_statuses: [9] }, protect_high_risk: true };
    expect(ruleMatches(loose, kill({ crash_exit_reason_code: 5 }))).toBe(false);
    expect(ruleMatches({ ...loose, protect_high_risk: false }, kill({ crash_exit_reason_code: 5 }))).toBe(true);
  });
  it("matches the exit description exactly", () => {
    const swipe = { match: { exit_reason_codes: [13], exit_descriptions: ["SwipeUpClean"] }, protect_high_risk: true };
    expect(ruleMatches(swipe, kill({ crash_exit_reason_code: 13, crash_exit_description: "SwipeUpClean" }))).toBe(true);
    expect(ruleMatches(swipe, kill({ crash_exit_reason_code: 13, crash_exit_description: "swipeupclean" }))).toBe(false);
    expect(ruleMatches(swipe, kill({ crash_exit_reason_code: 13, crash_exit_description: "SwipeUpClean extra" }))).toBe(false);
    expect(ruleMatches(swipe, kill({ crash_exit_reason_code: 13 }))).toBe(false);
    expect(validateMatch({ exit_descriptions: ["SwipeUpClean"] })).toEqual({ match: { exit_descriptions: ["SwipeUpClean"] } });
    expect(validateMatch({ exit_descriptions: [] })).toMatchObject({ error: expect.stringMatching(/exit_descriptions/) });
    expect(validateMatch({ exit_descriptions: ["x".repeat(1001)] })).toMatchObject({ error: expect.stringMatching(/exit_descriptions/) });
  });

  it("matches a description ending in *ms against -1ms or a positive whole number of milliseconds", () => {
    const p = "iAwareF[LowMem](fg-service) *ms";
    for (const d of ["iAwareF[LowMem](fg-service) -1ms", "iAwareF[LowMem](fg-service) 1ms", "iAwareF[LowMem](fg-service) 1326452ms"]) {
      expect([d, descriptionMatches(p, d)]).toEqual([d, true]);
    }
    for (const d of ["iAwareF[LowMem](fg-service) 0ms", "iAwareF[LowMem](fg-service) 012ms", "iAwareF[LowMem](fg-service) -2ms",
      "iAwareF[LowMem](fg-service) 1.5ms", "iAwareF[LowMem](fg-service) 12 ms", "iAwareF[LowMem](fg-service) ms",
      "iAwareF[LowMem](fg-service) 12ms ", "iAwareF[LowMem](fg-service)12ms", "iAwareF[AK-LowMem](fg-service) 12ms",
      "iAwareF[LowMem](fg-service) 12345678901234567ms"]) {
      expect([d, descriptionMatches(p, d)]).toEqual([d, false]);
    }
    // Without the *ms suffix or a "*" word, entries stay exact.
    expect(descriptionMatches("a*", "abc")).toBe(false);
    expect(descriptionMatches("a *b", "a xb")).toBe(false);
    expect(descriptionMatches("a *b", "a *b")).toBe(true);
    expect(descriptionMatches("SwipeUpClean", "SwipeUpClean")).toBe(true);
  });

  it("matches a word that is exactly * against any one word", () => {
    const p = "[UNKNOWN] stop * due to o-stop(40)";
    for (const d of ["[UNKNOWN] stop build.raft.app due to o-stop(40)", "[UNKNOWN] stop com.example.app.preview due to o-stop(40)"]) {
      expect([d, descriptionMatches(p, d)]).toEqual([d, true]);
    }
    for (const d of ["[UNKNOWN] stop  due to o-stop(40)", "[UNKNOWN] stop a b due to o-stop(40)", "[UNKNOWN] stop a due to o-stop(4008)",
      "[UNKNOWN] stop a due to o-stop(40) ", "[UNKNOWN] stop a due to o-stopX40)", "x[UNKNOWN] stop a due to o-stop(40)"]) {
      expect([d, descriptionMatches(p, d)]).toEqual([d, false]);
    }
    expect(descriptionMatches("* killed", "app killed")).toBe(true);
    expect(descriptionMatches("killed *", "killed app")).toBe(true);
    expect(descriptionMatches("killed *", "killed ")).toBe(false);
    expect(descriptionMatches("kill * after *ms", "kill app after 12ms")).toBe(true);
    expect(descriptionMatches("kill * after *ms", "kill app after 0ms")).toBe(false);
  });

  it("matches the app's recent foreground evidence and background timings", () => {
    const base = { crash_recent_foreground: true, crash_background_duration_ms: 39734, crash_last_interaction_age_ms: 40390 };
    const m = (match: Record<string, unknown>) => ruleMatches({ match, protect_high_risk: true }, kill(base));
    expect(m({ recent_foreground: true })).toBe(true);
    expect(m({ recent_foreground: false })).toBe(false);
    expect(ruleMatches({ match: { recent_foreground: false }, protect_high_risk: true }, kill({}))).toBe(false);
    expect(m({ background_duration_ms_min: 39734 })).toBe(true);
    expect(m({ background_duration_ms_min: 60000 })).toBe(false);
    expect(m({ background_duration_ms_max: 39733 })).toBe(false);
    expect(m({ last_interaction_age_ms_min: 300000 })).toBe(false);
    expect(m({ last_interaction_age_ms_min: 1000, last_interaction_age_ms_max: 40390 })).toBe(true);
    // Unknown (-1) or missing values never satisfy a bound.
    expect(ruleMatches({ match: { last_interaction_age_ms_max: 100 }, protect_high_risk: true },
      kill({ crash_last_interaction_age_ms: -1 }))).toBe(false);
    expect(ruleMatches({ match: { background_duration_ms_max: 100 }, protect_high_risk: true }, kill({}))).toBe(false);
    expect(validateMatch({ background_duration_ms_min: 1.5 })).toMatchObject({ error: expect.stringMatching(/integer/) });
    expect(validateMatch({ recent_foreground: "no" })).toEqual({ error: "match.recent_foreground must be true or false" });
    expect(validateMatch({ recent_foreground: false, last_interaction_age_ms_min: 60000 }))
      .toEqual({ match: { recent_foreground: false, last_interaction_age_ms_min: 60000 } });
  });

  it("closes ColorOS background reclaims and REQUEST_INSTALL_PACKAGES restarts by default", () => {
    const rule = (key: string) => DEFAULT_FEEDBACK_RULES.find((r) => r.key === key)!;
    const coloros = rule("coloros-background-reclaim");
    const oppo = (extra: Record<string, unknown>) => kill({ crash_exit_reason: "other", crash_exit_reason_code: 13, crash_exit_status: 0,
      crash_exit_importance: 400, crash_foreground: false, device_brand: "OnePlus", device_manufacturer: "OnePlus",
      crash_exit_description: "[UNKNOWN] stop build.raft.app due to o-stop(40)", ...extra });
    expect(ruleMatches(coloros, oppo({}))).toBe(true);
    for (const d of ["[UNKNOWN] stop com.example.preview due to o-stop(2)", "[UNKNOWN] o-kill(40)", "[UNKNOWN] o-kill(4008)",
      "[UNKNOWN] o-kill(4012)", "[UNKNOWN] o-kill(2)", "[UNKNOWN] grp(lowmem-qb)[(oplus-recent)]", "[UNKNOWN] grp(nirvana)[(oplus-recent)]"]) {
      expect([d, ruleMatches(coloros, oppo({ crash_exit_description: d }))]).toEqual([d, true]);
    }
    expect(ruleMatches(coloros, oppo({ crash_exit_description: "[UNKNOWN] o-kill(4014)" }))).toBe(false);
    expect(ruleMatches(coloros, oppo({ crash_exit_importance: 100, crash_foreground: true }))).toBe(false);
    expect(ruleMatches(coloros, oppo({ crash_exit_importance: 300 }))).toBe(false);
    expect(ruleMatches(coloros, oppo({ device_brand: "Xiaomi", device_manufacturer: "Xiaomi" }))).toBe(false);
    expect(ruleMatches(coloros, oppo({ crash_exit_reason_code: 6 }))).toBe(false);

    const colorosFg = rule("coloros-fg-service-reclaim");
    for (const d of ["[UNKNOWN] o-kill(4010)", "[UNKNOWN] o-kill(4012)", "[UNKNOWN] o-kill(2006)", "[UNKNOWN] o-kill(4008)", "[UNKNOWN] o-kill(40)"]) {
      expect([d, ruleMatches(colorosFg, oppo({ crash_exit_importance: 125, crash_exit_description: d }))]).toEqual([d, true]);
    }
    expect(ruleMatches(colorosFg, oppo({ crash_exit_importance: 200, crash_exit_description: "[UNKNOWN] o-kill(4010)" }))).toBe(false);
    expect(ruleMatches(colorosFg, oppo({ crash_exit_importance: 125, crash_foreground: true, crash_exit_description: "[UNKNOWN] o-kill(4010)" }))).toBe(false);

    const oneKey = rule("xiaomi-one-key-clean");
    const xiaomi = (extra: Record<string, unknown>) => kill({ crash_exit_reason: "other", crash_exit_reason_code: 13, crash_exit_status: 0,
      crash_exit_importance: 400, crash_foreground: false, device_brand: "Redmi", device_manufacturer: "Xiaomi",
      crash_exit_description: "OneKeyClean", ...extra });
    expect(ruleMatches(oneKey, xiaomi({}))).toBe(true);
    expect(ruleMatches(oneKey, xiaomi({ crash_foreground: true }))).toBe(false);
    expect(ruleMatches(oneKey, xiaomi({ device_brand: "HUAWEI", device_manufacturer: "HUAWEI" }))).toBe(false);

    const huaweiCamera = rule("huawei-honor-camera-fg-service");
    expect(ruleMatches(huaweiCamera, kill({ crash_exit_importance: 125, crash_background_duration_ms: 433733,
      crash_exit_description: "iAwareF[AK-Camera](fg-service) 435715ms" }))).toBe(true);
    expect(ruleMatches(huaweiCamera, kill({ crash_exit_reason: "unknown", crash_exit_reason_code: 0, crash_exit_status: 0,
      crash_exit_importance: 125, crash_background_duration_ms: 1325922,
      crash_exit_description: "iAwareF[AK-Camera](fg-service) 1327901ms" }))).toBe(true);
    // Short or missing background duration (e.g. user opened the camera from inside the app) must not match.
    expect(ruleMatches(huaweiCamera, kill({ crash_exit_importance: 125, crash_background_duration_ms: 15000,
      crash_exit_description: "iAwareF[AK-Camera](fg-service) 15000ms" }))).toBe(false);
    expect(ruleMatches(huaweiCamera, kill({ crash_exit_importance: 125,
      crash_exit_description: "iAwareF[AK-Camera](fg-service) 435715ms" }))).toBe(false);
    expect(ruleMatches(huaweiCamera, kill({ crash_exit_importance: 100, crash_foreground: true, crash_background_duration_ms: 433733,
      crash_exit_description: "iAwareF[AK-Camera](fg-service) 435715ms" }))).toBe(false);

    const install = rule("request-install-packages-changed");
    const restart = kill({ crash_exit_reason: "other", crash_exit_reason_code: 13, crash_exit_status: 0, crash_exit_importance: 100,
      crash_exit_description: "[KILL UID] REQUEST_INSTALL_PACKAGES changed." });
    expect(ruleMatches(install, restart)).toBe(true);
    expect(ruleMatches(install, { ...restart, metadata: { ...restart.metadata, crash_exit_reason_code: 10 } })).toBe(false);
    expect(ruleMatches(install, { ...restart, metadata: { ...restart.metadata, crash_exit_description: "[KILL UID] other" } })).toBe(false);
  });
  it("validates conditions", () => {
    expect(validateMatch({ kinds: ["crash"] })).toEqual({ error: "match needs at least one condition besides kinds" });
    expect(validateMatch({ nope: 1 })).toEqual({ error: "match has an unknown condition: nope" });
    expect(validateMatch({ exit_statuses: ["9"] })).toMatchObject({ error: expect.stringMatching(/integers/) });
    expect(validateMatch({ foreground: false })).toEqual({ match: { foreground: false } });
  });
});

describe("feedback rule routes", () => {
  it("creates disabled rules, previews against past tickets without changing them, updates and deletes", async () => {
    const { sqlite, call } = harness();
    const insert = (id: string, meta: Record<string, unknown>, status = "open") => sqlite.prepare(
      `INSERT INTO feedback_tickets (id, app_id, kind, status, closure_reason, message, metadata_json, signature, created_at, updated_at, version_code)
       VALUES (?, 'app', 'crash', ?, ?, 'x', ?, 'SystemKill@signaled', ?, ?, 12900001)`,
    ).run(id, status, status === "closed" ? "not_planned" : null, JSON.stringify(kill(meta).metadata), Date.now(), Date.now());
    insert("t1", {}); insert("t2", {}, "closed"); insert("t3", { crash_exit_importance: 100 }); insert("t4", { crash_exit_reason_code: 5 });
    const match = { exit_reason_codes: [2, 5], exit_importance_min: 200 };
    const preview = await (await call("POST", "/r/app/preview", { match, days: 7 })).json() as any;
    expect(preview).toMatchObject({ scanned: 4, matched: 2, matched_open: 1, by_signature: [{ signature: "SystemKill@signaled", count: 2 }] });
    expect(preview.sample.map((t: any) => t.id).sort()).toEqual(["t1", "t2"]);
    expect(sqlite.prepare("SELECT status FROM feedback_tickets WHERE id = 't1'").get()).toEqual({ status: "open" });

    expect((await call("POST", "/r/app", { name: "x", action: "delete", match })).status).toBe(400);
    const created = await call("POST", "/r/app", { name: "Background kills", action: "close", match });
    expect(created.status).toBe(201);
    const rule = (await created.json() as any).rule;
    expect(rule).toMatchObject({ enabled: false, protect_high_risk: true, action: "close", match });
    const byId = await (await call("POST", "/r/app/preview", { rule_id: rule.id })).json() as any;
    expect(byId.matched).toBe(2);
    expect(((await (await call("PATCH", `/r/app/${rule.id}`, { enabled: true })).json()) as any).rule.enabled).toBe(true);
    expect(((await (await call("GET", "/r/app")).json()) as any).rules.map((r: any) => r.source)).toEqual(["app", "default", "default", "default", "default", "default", "default", "default"]);
    expect((await call("DELETE", `/r/app/${rule.id}`)).status).toBe(200);
    expect((await call("DELETE", `/r/app/${rule.id}`)).status).toBe(404);
    expect(sqlite.prepare("SELECT action FROM audit_logs ORDER BY created_at").all().map((r: any) => r.action))
      .toEqual(["feedback.rule_created", "feedback.rule_updated", "feedback.rule_deleted"]);
  });

  it("lists Hands' default rules for the app's platform; an app can only switch them on or off", async () => {
    const { sqlite, call } = harness();
    sqlite.prepare("INSERT INTO apps (id, slug, name, platform, created_at) VALUES ('ios', 'raft-ios', 'Raft', 'ios', 1)").run();
    expect(((await (await call("GET", "/r/ios")).json()) as any).rules).toEqual([]);
    expect((await call("PATCH", "/r/ios/default:xiaomi-swipe-up-clean", { enabled: false })).status).toBe(404);
    const [rule] = ((await (await call("GET", "/r/app")).json()) as any).rules;
    expect(((await (await call("GET", "/r/app")).json()) as any).rules.map((r: any) => [r.id, r.version])).toEqual([
      ["default:xiaomi-swipe-up-clean", 1], ["default:xiaomi-one-key-clean", 1],
      ["default:huawei-honor-lowmem-fg-service", 4], ["default:huawei-honor-camera-fg-service", 1],
      ["default:coloros-background-reclaim", 2], ["default:coloros-fg-service-reclaim", 1],
      ["default:request-install-packages-changed", 1]]);
    expect(rule).toMatchObject({ id: "default:xiaomi-swipe-up-clean", source: "default", version: 1, enabled: true, action: "close",
      category: "user_cleanup", hits: 0, match: { exit_descriptions: ["SwipeUpClean"], device_brands: ["Xiaomi", "Redmi"] } });
    expect((await call("PATCH", "/r/app/default:xiaomi-swipe-up-clean", { name: "x" })).status).toBe(400);
    expect((await call("PATCH", "/r/app/default:nope", { enabled: false })).status).toBe(404);
    expect((await call("DELETE", "/r/app/default:xiaomi-swipe-up-clean")).status).toBe(400);
    const off = await call("PATCH", "/r/app/default:xiaomi-swipe-up-clean", { enabled: false });
    expect(((await off.json()) as any).rule).toMatchObject({ id: "default:xiaomi-swipe-up-clean", enabled: false });
    expect(sqlite.prepare("SELECT enabled, updated_by FROM feedback_default_rule_settings").all())
      .toEqual([{ enabled: 0, updated_by: "raft:tester@test" }]);
    const on = await call("PATCH", "/r/app/default:xiaomi-swipe-up-clean", { enabled: true });
    expect(((await on.json()) as any).rule.enabled).toBe(true);
    expect(sqlite.prepare("SELECT action, payload FROM audit_logs").all().map((r: any) => [r.action, JSON.parse(r.payload)])).toEqual([
      ["feedback.default_rule_updated", { rule_id: "default:xiaomi-swipe-up-clean", version: 1, enabled: false }],
      ["feedback.default_rule_updated", { rule_id: "default:xiaomi-swipe-up-clean", version: 1, enabled: true }],
    ]);
    sqlite.prepare(
      `INSERT INTO feedback_tickets (id, app_id, kind, status, message, metadata_json, signature, created_at, updated_at, version_code)
       VALUES ('s1', 'app', 'crash', 'open', 'x', ?, 'SystemKill@other', ?, ?, 1)`,
    ).run(JSON.stringify({ crash_type: "system_kill", device_brand: "Xiaomi", crash_exit_reason_code: 13, crash_exit_status: 0,
      crash_exit_importance: 400, crash_foreground: false, crash_exit_description: "SwipeUpClean" }), Date.now(), Date.now());
    const preview = await (await call("POST", "/r/app/preview", { rule_id: "default:xiaomi-swipe-up-clean" })).json() as any;
    expect(preview).toMatchObject({ matched: 1, matched_open: 1 });
  });

  it("records whether a rule's matches are user-started cleanup", async () => {
    const { sqlite, call } = harness();
    const match = { exit_reason_codes: [13], exit_descriptions: ["SwipeUpClean"] };
    expect((await call("POST", "/r/app", { name: "x", action: "close", match, category: "noise" })).status).toBe(400);
    const plain = (await (await call("POST", "/r/app", { name: "Plain", action: "close", match })).json() as any).rule;
    expect(plain.category).toBeNull();
    const created = await call("POST", "/r/app", { name: "Swipe-up clean", action: "close", match, category: "user_cleanup" });
    expect(created.status).toBe(201);
    const rule = (await created.json() as any).rule;
    expect(rule.category).toBe("user_cleanup");
    const cleared = await call("PATCH", `/r/app/${rule.id}`, { category: null });
    expect(((await cleared.json()) as any).rule.category).toBeNull();
    const bad = await call("PATCH", `/r/app/${rule.id}`, { category: "" });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error).toBe("category must be user_cleanup or null");
    expect(((await (await call("PATCH", `/r/app/${plain.id}`, { category: "user_cleanup" })).json()) as any).rule.category).toBe("user_cleanup");
    const audits = sqlite.prepare("SELECT action, payload FROM audit_logs ORDER BY created_at, rowid").all() as any[];
    expect(audits.map((a) => [a.action, JSON.parse(a.payload).category])).toEqual([
      ["feedback.rule_created", null],
      ["feedback.rule_created", "user_cleanup"],
      ["feedback.rule_updated", null],
      ["feedback.rule_updated", "user_cleanup"],
    ]);
  });
});
