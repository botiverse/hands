import { describe, expect, it } from "vitest";
import { formatAgcDeviceMaterials, parseAgcInfoAssignment, pickAgcInfoFields, formatAgcTester, formatSubmission, type AgcSubmission } from "./agc.js";

const base: AgcSubmission = {
  id: "sub-1", build_id: "b-1", state: "rejected", external_app_id: "a", external_version_id: "v",
  external_package_id: "p", error_message: null, provider_state: {}, created_at: 1, updated_at: 2,
};

describe("agc status output", () => {
  it("shows Huawei state, opinion and groups", () => {
    const out = formatSubmission({ ...base, provider_state: { release_state: 1, audit_opinion: "图标不合规", group_ids: ["g1"] } });
    expect(out).toContain("sub-1\trejected\tbuild b-1");
    expect(out).toContain("huawei releaseState: 1");
    expect(out).toContain("huawei opinion:     图标不合规");
    expect(out).toContain("groups:             g1");
  });
  it("surfaces errors and sync failures", () => {
    const out = formatSubmission({ ...base, state: "failed", error_message: "compile failed" }, "timeout");
    expect(out).toContain("error:              compile failed");
    expect(out).toContain("could not refresh from Huawei: timeout");
  });
});

describe("agc tester output", () => {
  it("shows id, account, nickname and installed version", () => {
    expect(formatAgcTester({ id: "41", hwAccount: "a@example.com", nickName: "A", versionName: "0.1.3", versionCode: 103 })).toBe("41\ta@example.com\tA\t0.1.3 (103)");
    expect(formatAgcTester({ id: "42" })).toBe("42\t-\t-\tnot installed");
  });
});

describe("formatAgcDeviceMaterials", () => {
  it("lists filled materials per device type", () => {
    expect(formatAgcDeviceMaterials({ lang: "zh-CN", deviceMaterials: [{ deviceType: 4, icon: "u", introPic: ["a", "b", "c"], introVideo: [], showType: 0 }] }))
      .toEqual(["  device type 4: icon, introPic×3, showType"]);
  });
  it("says when nothing is there or the readback failed", () => {
    expect(formatAgcDeviceMaterials({ lang: "zh-CN", deviceMaterials: [] })[0]).toMatch(/no icon or screenshots/);
    expect(formatAgcDeviceMaterials(null)[0]).toMatch(/could not read/);
  });
});

describe("listing info helpers", () => {
  it("copies identity and contact fields, not categories, empties or redacted values", () => {
    expect(pickAgcInfoFields({
      developerNameCn: "公司", developerWebsite: "https://raft.build/", customInfo: { email: "a@b.c" }, encrypted: 0,
      kindMainTag: 15000007, contentRate: "{}", aiTypes: [], privacyPolicy: "", testUserPassword: "[redacted]", appReviewName: "[redacted]",
    })).toEqual({ developerNameCn: "公司", developerWebsite: "https://raft.build/", customInfo: { email: "a@b.c" }, encrypted: 0 });
  });
  it("parses JSON values and keeps other text", () => {
    expect(parseAgcInfoAssignment("kindMainTag=15000007")).toEqual(["kindMainTag", 15000007]);
    expect(parseAgcInfoAssignment("kindSubTags=[15000005]")).toEqual(["kindSubTags", [15000005]]);
    expect(parseAgcInfoAssignment("developerWebsite=https://x.y/?a=b")).toEqual(["developerWebsite", "https://x.y/?a=b"]);
    expect(parseAgcInfoAssignment("registeredIdNumber=110101199003071234")).toEqual(["registeredIdNumber", "110101199003071234"]);
    expect(parseAgcInfoAssignment("developerNameEn=true")).toEqual(["developerNameEn", "true"]);
    expect(() => parseAgcInfoAssignment("kindMainTag=abc")).toThrow(/needs a JSON value/);
    expect(() => parseAgcInfoAssignment("nope")).toThrow(/field=value/);
  });
});
