/**
 * AGC App Testing group/member management: request shapes follow Huawei's
 * documented endpoints, provider failures in each response envelope surface as
 * errors, and tester input validation stays strict.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgcApiError, addAgcTester, createAgcTestGroup, deleteAgcTestGroup, listAgcTestGroups, listAgcTesters, removeAgcTesters } from "../src/lib/agc_api";
import { parseAgcTesterInputs } from "../src/routes/agc_testing";

const auth = { accessToken: "token-1" };
type Call = [string, RequestInit];
function mock(...bodies: unknown[]) {
  return vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(bodies.shift()), { status: 200 }));
}
const call = (f: ReturnType<typeof mock>, i = 0) => f.mock.calls[i] as unknown as Call;

describe("AGC test groups", () => {
  it("lists external groups by default and internal on request", async () => {
    const f = mock({ rtnCode: 0, groups: [] }, { rtnCode: 0, groups: [{ groupId: "g1" }] });
    await listAgcTestGroups(auth, "app-1", f as unknown as typeof fetch);
    expect(call(f)[0]).toContain("/api/app-test/v1/test-group/list?groupType=0&");
    expect(await listAgcTestGroups(auth, "app-1", f as unknown as typeof fetch, 1)).toEqual([{ groupId: "g1" }]);
    expect(call(f, 1)[0]).toContain("groupType=1");
  });

  it("creates a group with the appId header and returns its id", async () => {
    const f = mock({ rtnCode: 0, rtnDesc: "success", businessCode: 0, groupId: "761e08" });
    const id = await createAgcTestGroup(auth, "app-1", "Deck testers", 0, f as unknown as typeof fetch);
    const [url, init] = call(f);
    expect(url).toBe("https://connect-api.cloud.huawei.com/api/app-test/v1/test-group");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ appId: "app-1" });
    expect(JSON.parse(String(init.body))).toEqual({ groupName: "Deck testers", groupType: 0 });
    expect(id).toBe("761e08");
  });

  it("surfaces a duplicate-name rejection with Huawei's business code", async () => {
    const f = mock({ rtnCode: 1, rtnDesc: "group name exists", businessCode: "100" });
    await expect(createAgcTestGroup(auth, "app-1", "dup", 0, f as unknown as typeof fetch)).rejects.toThrow(/group name exists.*code 1, business code 100/);
  });

  it("fails when Huawei returns no group id", async () => {
    const f = mock({ rtnCode: 0 });
    await expect(createAgcTestGroup(auth, "app-1", "x", 0, f as unknown as typeof fetch)).rejects.toBeInstanceOf(AgcApiError);
  });

  it("deletes a group by query parameter", async () => {
    const f = mock({ rtnCode: 0 });
    await deleteAgcTestGroup(auth, "app-1", "g 1", f as unknown as typeof fetch);
    expect(call(f)[0]).toBe("https://connect-api.cloud.huawei.com/api/app-test/v1/publish-api/test-group?groupId=g%201");
    expect(call(f)[1].method).toBe("DELETE");
  });
});

describe("AGC testers", () => {
  it("pages through members until the last page", async () => {
    const f = mock(
      { ret: { rtnCode: 0 }, groupInfo: { groupId: "g1", groupName: "G" }, testerInfo: [{ id: 41, hwAccount: "a@example.com" }], pageInfo: { current: 1, totalPage: 2 } },
      { ret: { rtnCode: 0 }, testerInfo: [{ id: "42", hwAccount: "86-1300" }], pageInfo: { current: 2, totalPage: 2 } },
    );
    const res = await listAgcTesters(auth, "app-1", "g1", f as unknown as typeof fetch);
    expect(f).toHaveBeenCalledTimes(2);
    expect(call(f)[0]).toContain("/api/publish/v2/test/group?groupId=g1&current=1&pageSize=100");
    expect(call(f, 1)[0]).toContain("current=2");
    expect(res).toEqual({ group: { groupId: "g1", groupName: "G" }, testers: [{ id: "41", hwAccount: "a@example.com" }, { id: "42", hwAccount: "86-1300" }], truncated: false });
  });

  it("adds one member per call and treats a ret.rtnCode failure as an error", async () => {
    const f = mock({ ret: { rtnCode: 0 } }, { ret: { rtnCode: 1, rtnDesc: "invalid account" } });
    await addAgcTester(auth, "app-1", { groupId: "g1", hwAccount: "a@example.com", nickName: "A" }, f as unknown as typeof fetch);
    const [url, init] = call(f);
    expect(url).toBe("https://connect-api.cloud.huawei.com/api/publish/v2/test/user");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ groupId: "g1", hwAccount: "a@example.com", nickName: "A" });
    await expect(addAgcTester(auth, "app-1", { groupId: "g1", hwAccount: "bad" }, f as unknown as typeof fetch)).rejects.toThrow(/invalid account/);
  });

  it("removes members by tester id with a DELETE body", async () => {
    const f = mock({ ret: { rtnCode: 0 } });
    await removeAgcTesters(auth, "app-1", "g1", ["41"], f as unknown as typeof fetch);
    const [url, init] = call(f);
    expect(url).toBe("https://connect-api.cloud.huawei.com/api/publish/v2/test/user");
    expect(init.method).toBe("DELETE");
    expect(JSON.parse(String(init.body))).toEqual({ deleteTesterIds: ["41"], groupId: "g1" });
    await expect(removeAgcTesters(auth, "app-1", "g1", [], f as unknown as typeof fetch)).rejects.toBeInstanceOf(AgcApiError);
  });
});

describe("parseAgcTesterInputs", () => {
  it("accepts strings and objects, trims and de-duplicates case-insensitively", () => {
    expect(parseAgcTesterInputs([" a@example.com ", { account: "86-1300", nickname: "B" }, "A@Example.com"])).toEqual([
      { account: "a@example.com", nickname: undefined, uid: undefined },
      { account: "86-1300", nickname: "B", uid: undefined },
    ]);
  });
  it("rejects empty, oversized and malformed input", () => {
    expect(parseAgcTesterInputs([])).toHaveProperty("error");
    expect(parseAgcTesterInputs(Array.from({ length: 101 }, (_, i) => `u${i}@example.com`))).toHaveProperty("error");
    expect(parseAgcTesterInputs([{ account: "" }])).toHaveProperty("error");
    expect(parseAgcTesterInputs([{ account: "a", nickname: "n".repeat(65) }])).toHaveProperty("error");
    expect(parseAgcTesterInputs("a@example.com")).toHaveProperty("error");
  });
});

describe("AGC group/tester routes", () => {
  const audits: Array<{ action: string; payload: unknown }> = [];
  afterEach(() => { vi.unstubAllGlobals(); vi.doUnmock("../src/lib/agc_credentials"); vi.doUnmock("../src/lib/permissions"); audits.length = 0; });

  async function load(bodies: unknown[], opts: { credential?: boolean } = {}) {
    vi.resetModules();
    vi.doMock("../src/lib/agc_credentials", async (orig) => ({
      ...(await orig<typeof import("../src/lib/agc_credentials")>()),
      getAgcCredentials: async () => (opts.credential === false ? null : { type: "api_client", client_id: "c", client_secret: "s" }),
      agcCredentialKind: () => "api_client",
    }));
    vi.doMock("../src/lib/permissions", () => ({ insertAuditLog: async (_db: unknown, _c: unknown, entry: { action: string; payload: unknown }) => { audits.push(entry); } }));
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/oauth2/")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }));
      calls.push({ url, init: init ?? {} });
      return new Response(JSON.stringify(bodies.shift()));
    }));
    return { routes: await import("../src/routes/agc_testing"), calls };
  }
  function ctx(params: Record<string, string>, body: unknown = {}, bundleId: string | null = "build.raft.deck", knownAgcApps: string[] = []) {
    const db = { prepare: (sql: string) => ({ bind: () => ({
      first: async () => (sql.includes("FROM channels") ? { bundle_id: bundleId } : null),
      all: async () => ({ results: knownAgcApps.map((external_app_id) => ({ external_app_id })) }),
      run: async () => ({ meta: { changes: 1 } }),
    }) }) };
    return {
      env: { DB: db, AGC_CRED_ENC_KEY: "k" },
      req: { param: (n: string) => params[n] ?? "", query: (n: string) => params[n], json: async () => body },
      json: (b: unknown, status = 200) => new Response(JSON.stringify(b), { status }),
      get: () => undefined,
    } as never;
  }
  // Huawei keys each entry by the app's display name, not its package name.
  const appids = (key = "Raft Deck") => ({ ret: { code: 0 }, appids: [{ key, value: "agc-1" }] });

  it("reports missing AGC credentials instead of a generic failure", async () => {
    const { routes } = await load([], { credential: false });
    const res = await routes.handleListAgcTestGroups(ctx({ appId: "a" }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "no AGC credentials configured for this app" });
  });

  it("refuses when the main channel has no package name and nothing was uploaded", async () => {
    const { routes, calls } = await load([]);
    const res = await routes.handleListAgcTestGroups(ctx({ appId: "a" }, {}, null));
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("uses the AGC app of an earlier upload when the main channel has no package name", async () => {
    const { routes, calls } = await load([{ ret: { rtnCode: 0 }, testerInfo: [], pageInfo: { totalPage: 0 } }]);
    const res = await routes.handleListAgcTesters(ctx({ appId: "a", groupId: "g1" }, {}, null, ["agc-77"]));
    expect(res.status).toBe(200);
    expect(calls.map((c) => c.url.split("?")[0])).toEqual(["https://connect-api.cloud.huawei.com/api/publish/v2/test/group"]);
    expect(calls[0]?.init.headers).toMatchObject({ appId: "agc-77" });
  });

  it("validates group creation input before calling Huawei", async () => {
    const { routes, calls } = await load([]);
    expect((await routes.handleCreateAgcTestGroup(ctx({ appId: "a" }, { name: " " }))).status).toBe(400);
    expect((await routes.handleCreateAgcTestGroup(ctx({ appId: "a" }, { name: "x", type: "other" }))).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("refuses changes when earlier uploads went to several AGC apps and no package name is set", async () => {
    const { routes, calls } = await load([]);
    const res = await routes.handleCreateAgcTestGroup(ctx({ appId: "a" }, { name: "Deck" }, null, ["agc-new", "agc-old"]));
    expect(res.status).toBe(409);
    expect(calls).toEqual([]);
  });

  it("accepts the entry keyed by the package name among several", async () => {
    const { routes, calls } = await load([{ ret: { code: 0 }, appids: [{ key: "Other", value: "agc-2" }, { key: "build.raft.deck", value: "agc-1" }] }, { rtnCode: 0, groupId: "g9" }]);
    expect((await routes.handleCreateAgcTestGroup(ctx({ appId: "a" }, { name: "Deck" }))).status).toBe(201);
    expect(calls[1]?.init.headers).toMatchObject({ appId: "agc-1" });
  });

  it("does not change groups when Huawei returns several apps for the package", async () => {
    const { routes, calls } = await load([{ ret: { code: 0 }, appids: [{ key: "Raft Deck", value: "agc-1" }, { key: "Raft Deck Beta", value: "agc-2" }] }]);
    const res = await routes.handleCreateAgcTestGroup(ctx({ appId: "a" }, { name: "Deck" }));
    expect(res.status).toBe(409);
    expect(calls.some((c) => c.url.includes("/test-group"))).toBe(false);
  });

  it("creates an internal group and audits it", async () => {
    const { routes, calls } = await load([appids(), { rtnCode: 0, groupId: "g9" }]);
    const res = await routes.handleCreateAgcTestGroup(ctx({ appId: "a" }, { name: "Deck", type: "internal" }));
    expect(res.status).toBe(201);
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ groupName: "Deck", groupType: 1 });
    expect(audits).toEqual([{ app_id: "a", action: "agc_test_group.create", payload: { agc_app_id: "agc-1", group_id: "g9", group_name: "Deck", group_type: 1 } }]);
  });

  it("reports each tester, keeps partial success at 200 and never audits accounts", async () => {
    const { routes } = await load([appids(), { ret: { rtnCode: 0 } }, { ret: { rtnCode: 1, rtnDesc: "account not found" } }]);
    const res = await routes.handleAddAgcTesters(ctx({ appId: "a", groupId: "g1" }, { testers: ["a@example.com", "b@example.com"] }));
    expect(res.status).toBe(200);
    const body = await res.json() as { added: number; failed: number; results: Array<{ ok: boolean }> };
    expect(body).toMatchObject({ added: 1, failed: 1 });
    expect(body.results.map((r) => r.ok)).toEqual([true, false]);
    expect(JSON.stringify(audits)).not.toContain("example.com");
    expect(audits[0]).toMatchObject({ action: "agc_tester.add", payload: { added: 1, failed: 1 } });
  });

  it("answers 502 with per-account results when every addition fails", async () => {
    const { routes } = await load([appids(), { ret: { rtnCode: 1, rtnDesc: "account not found" } }]);
    const res = await routes.handleAddAgcTesters(ctx({ appId: "a", groupId: "g1" }, { testers: ["a@example.com"] }));
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ added: 0, failed: 1, results: [{ account: "a@example.com", ok: false }] });
    expect(audits).toEqual([]);
  });

  it("de-duplicates tester ids and enforces the 100-id limit", async () => {
    const { routes, calls } = await load([appids(), { ret: { rtnCode: 0 } }]);
    expect((await routes.handleRemoveAgcTesters(ctx({ appId: "a", groupId: "g1" }, { tester_ids: Array.from({ length: 101 }, (_, i) => `t${i}`) }))).status).toBe(400);
    const res = await routes.handleRemoveAgcTesters(ctx({ appId: "a", groupId: "g1" }, { tester_ids: ["41", 41, "42"] }));
    expect(await res.json()).toMatchObject({ removed: 2 });
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ deleteTesterIds: ["41", "42"], groupId: "g1" });
  });

  it("app-info: rejects bad or conflicting parameters before calling Huawei", async () => {
    const { routes, calls } = await load([]);
    for (const q of [{ release_type: "abc" }, { release_type: "2" }, { release_type: "6.0" }, { release_type: "6" }, { release_type: "1", version_id: "v" }, { submission_id: "s", release_type: "1" }, { submission_id: "s", version_id: "v" }]) {
      expect((await routes.handleGetAgcAppInfo(ctx({ appId: "a", ...q }))).status).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it("app-info: a submission reads its own test version; another app's submission is not found", async () => {
    const { routes, calls } = await load([{ ret: { code: 0 }, appInfo: { releaseState: 4 } }]);
    const db = (row: unknown) => ({ prepare: () => ({ bind: (...args: unknown[]) => ({ first: async () => (args[1] === "a" ? row : null) }) }) });
    const c = (appId: string) => ({ ...(ctx({ appId, submission_id: "s1" }) as object), env: { DB: db({ external_app_id: "agc-1", external_version_id: "ver-9" }), AGC_CRED_ENC_KEY: "k" } }) as never;
    expect((await routes.handleGetAgcAppInfo(c("other"))).status).toBe(404);
    const res = await routes.handleGetAgcAppInfo(c("a"));
    expect(await res.json()).toEqual({ agc_app_id: "agc-1", release_type: 6, version_id: "ver-9", app_info: { appInfo: { releaseState: 4 } } });
    expect(calls[0]?.url).toBe("https://connect-api.cloud.huawei.com/api/publish/v3/app-info?appId=agc-1&releaseType=6&versionId=ver-9");
  });

  it("app-info: Huawei failures surface through the AGC error path", async () => {
    const { routes } = await load([appids(), { ret: { code: 1, msg: "no permission" } }]);
    const res = await routes.handleGetAgcAppInfo(ctx({ appId: "a" }));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "no permission (HTTP 200, code 1)" });
  });

  it("rejects a group id that cannot be a Huawei id", async () => {
    const { routes, calls } = await load([]);
    expect((await routes.handleListAgcTesters(ctx({ appId: "a", groupId: "a/b" }))).status).toBe(400);
    expect(calls).toEqual([]);
  });
});

describe("AGC app info", () => {
  it("reads the v3 app-info lane and redacts secrets", async () => {
    const { getAgcAppInfo, redactAgcSecrets } = await import("../src/lib/agc_api");
    const f = mock({ ret: { code: 0 }, appInfo: { defaultLang: "zh-CN", testUserName: "reviewer", testUserPassword: "hunter2", deviceTypes: [] }, languages: [{ lang: "zh-CN" }] });
    const info = await getAgcAppInfo(auth, "app-1", 6, "ver-1", f as unknown as typeof fetch);
    expect(call(f)[0]).toBe("https://connect-api.cloud.huawei.com/api/publish/v3/app-info?appId=app-1&releaseType=6&versionId=ver-1");
    expect(info).toEqual({ appInfo: { defaultLang: "zh-CN", testUserName: "reviewer", testUserPassword: "[redacted]", deviceTypes: [] }, languages: [{ lang: "zh-CN" }] });
    expect(redactAgcSecrets({ a: [{ clientSecret: "x", accessToken: "", testPwd: "p", privateKey: "k", pwdRequired: false }] }))
      .toEqual({ a: [{ clientSecret: "[redacted]", accessToken: "", testPwd: "[redacted]", privateKey: "[redacted]", pwdRequired: false }] });
  });
});
