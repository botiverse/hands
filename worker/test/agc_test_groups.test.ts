/**
 * AGC App Testing group/member management: request shapes follow Huawei's
 * documented endpoints, provider failures in each response envelope surface as
 * errors, and tester input validation stays strict.
 */
import { describe, expect, it, vi } from "vitest";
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
  it("accepts strings and objects, trims and de-duplicates", () => {
    expect(parseAgcTesterInputs([" a@example.com ", { account: "86-1300", nickname: "B" }, "a@example.com"])).toEqual([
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
