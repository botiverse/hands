/**
 * AppGallery store-listing draft writes: store text per language and icon /
 * screenshots per language and device type. Validation happens before any
 * Huawei call; writes go to the v3 Publishing endpoints and answer with AGC's
 * readback of that language.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { updateAgcFileInfo, updateAgcLanguageInfo } from "../src/lib/agc_api";
import { pngSize } from "../src/routes/agc_listing";

const auth = { accessToken: "token-1" };

function png(width: number, height: number, extra = 0) {
  const bytes = new Uint8Array(33 + extra);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

describe("AGC listing library", () => {
  it("sends only the given language fields", async () => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ ret: { code: 0 } })));
    await updateAgcLanguageInfo(auth, "app 1", { lang: "zh-CN", appName: "Raft Deck", appDesc: undefined, briefInfo: "brief" }, f as unknown as typeof fetch);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://connect-api.cloud.huawei.com/api/publish/v3/app-language-info?appId=app+1");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(String(init.body))).toEqual({ lang: "zh-CN", appName: "Raft Deck", briefInfo: "brief" });
  });

  it("surfaces a Publishing API rejection", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ ret: { code: 204144660, msg: "file invalid" } })));
    await expect(updateAgcFileInfo(auth, "app-1", { appIconList: [] }, f as unknown as typeof fetch)).rejects.toThrow(/file invalid.*code 204144660/);
  });

  it("reads PNG dimensions and ignores other formats", () => {
    expect(pngSize(png(1024, 1024))).toEqual({ width: 1024, height: 1024 });
    expect(pngSize(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBeNull();
  });
});

describe("AGC listing routes", () => {
  const audits: Array<{ action: string; payload: unknown }> = [];
  afterEach(() => { vi.unstubAllGlobals(); vi.doUnmock("../src/lib/agc_credentials"); vi.doUnmock("../src/lib/permissions"); audits.length = 0; });

  async function load(bodies: unknown[], opts: { status?: (url: string) => number } = {}) {
    vi.resetModules();
    vi.doMock("../src/lib/agc_credentials", async (orig) => ({
      ...(await orig<typeof import("../src/lib/agc_credentials")>()),
      getAgcCredentials: async () => ({ type: "api_client", client_id: "c", client_secret: "s" }),
      agcCredentialKind: () => "api_client",
    }));
    vi.doMock("../src/lib/permissions", () => ({ insertAuditLog: async (_db: unknown, _c: unknown, entry: { action: string; payload: unknown }) => { audits.push(entry); } }));
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/oauth2/")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }));
      calls.push({ url, init: init ?? {} });
      return new Response(JSON.stringify(bodies.shift() ?? {}), { status: opts.status?.(url) ?? 200 });
    }));
    return { routes: await import("../src/routes/agc_listing"), calls };
  }
  const submissions: Record<string, { external_app_id: string; external_version_id: string | null }> = {
    "a/sub-1": { external_app_id: "agc-9", external_version_id: "v-6" },
    "a/sub-uploading": { external_app_id: "agc-9", external_version_id: null },
  };
  function ctx(params: Record<string, string>, body: unknown = {}, raw?: Request) {
    const db = { prepare: (sql: string) => ({ bind: (...args: unknown[]) => ({
      first: async () => (sql.includes("FROM channels") ? { bundle_id: "build.raft.deck" } : sql.includes("FROM market_submissions") ? submissions[`${String(args[1])}/${String(args[0])}`] ?? null : null),
      all: async () => ({ results: [] }),
      run: async () => ({ meta: { changes: 1 } }),
    }) }) };
    return {
      env: { DB: db, AGC_CRED_ENC_KEY: "k" },
      req: { param: (n: string) => params[n] ?? "", query: (n: string) => params[n], json: async () => body, header: (n: string) => raw?.headers.get(n) ?? undefined, raw },
      json: (b: unknown, status = 200) => new Response(JSON.stringify(b), { status }),
      get: () => undefined,
    } as never;
  }
  async function multipart(request: unknown, files: Array<{ name: string; bytes: Uint8Array }>, headers: Record<string, string> = {}) {
    const form = new FormData();
    form.append("request", typeof request === "string" ? request : JSON.stringify(request));
    for (const file of files) form.append("file", new Blob([file.bytes]), file.name);
    const encoded = new Request("https://hands.test/x", { method: "POST", body: form });
    const body = await encoded.arrayBuffer();
    return new Request("https://hands.test/x", {
      method: "POST", body,
      headers: { "content-type": encoded.headers.get("content-type")!, "content-length": String(body.byteLength), ...headers },
    });
  }
  const appids = { ret: { code: 0 }, appids: [{ key: "Raft Deck", value: "agc-1" }] };
  const readback = (lang: string, extra: Record<string, unknown> = {}) => ({ ret: { code: 0 }, appInfo: {}, languages: [{ lang, appName: "Raft Deck", ...extra }, { lang: "xx-XX" }] });

  it("language: rejects bad input before calling Huawei", async () => {
    const { routes, calls } = await load([]);
    const bad: Array<[Record<string, string>, unknown]> = [
      [{ appId: "a", lang: "chinese" }, { name: "x" }],
      [{ appId: "a", lang: "zh-CN" }, {}],
      [{ appId: "a", lang: "zh-CN" }, { brief: "x".repeat(81) }],
      [{ appId: "a", lang: "zh-CN" }, { name: " " }],
      [{ appId: "a", lang: "zh-CN" }, { title: "x" }],
      [{ appId: "a", lang: "zh-CN" }, { description: "same", brief: "same " }],
      [{ appId: "a", lang: "zh-CN" }, ["name"]],
    ];
    for (const [params, body] of bad) expect((await routes.handleUpdateAgcListingLanguage(ctx(params, body))).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("language: maps fields, audits field names only and returns the readback", async () => {
    const { routes, calls } = await load([appids, { ret: { code: 0 } }, readback("en-US", { briefInfo: "Brief" })]);
    const res = await routes.handleUpdateAgcListingLanguage(ctx({ appId: "a", lang: "en-US" }, { name: "Raft Deck", description: "Long text", brief: "Brief", new_features: "New" }));
    expect(res.status).toBe(200);
    expect(calls[1]?.url).toBe("https://connect-api.cloud.huawei.com/api/publish/v3/app-language-info?appId=agc-1");
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ lang: "en-US", appName: "Raft Deck", appDesc: "Long text", briefInfo: "Brief", newFeatures: "New" });
    expect(calls[2]?.url).toContain("/api/publish/v3/app-info?appId=agc-1&releaseType=1");
    expect(await res.json()).toMatchObject({ agc_app_id: "agc-1", updated: ["name", "description", "brief", "new_features"], language: { lang: "en-US", briefInfo: "Brief" } });
    expect(audits).toEqual([{ app_id: "a", action: "agc_listing.language", payload: { agc_app_id: "agc-1", release_type: 1, version_id: null, lang: "en-US", fields: ["name", "description", "brief", "new_features"] } }]);
  });

  it("language: a Huawei rejection is a 502 with Huawei's message and no audit", async () => {
    const { routes } = await load([appids, { ret: { code: 204144647, msg: "brief info too long" } }]);
    const res = await routes.handleUpdateAgcListingLanguage(ctx({ appId: "a", lang: "zh-CN" }, { brief: "x" }));
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toMatch(/brief info too long/);
    expect(audits).toEqual([]);
  });

  it("language: a failed readback still reports the successful write", async () => {
    const { routes } = await load([appids, { ret: { code: 0 } }, { ret: { code: 1, msg: "busy" } }]);
    const res = await routes.handleUpdateAgcListingLanguage(ctx({ appId: "a", lang: "zh-CN" }, { name: "Raft Deck" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ updated: ["name"], language: null });
  });

  it("images: rejects bad requests before calling Huawei", async () => {
    const { routes, calls } = await load([]);
    const icon = { name: "icon.png", bytes: png(1024, 1024) };
    const cases: Request[] = await Promise.all([
      multipart("{not json", [icon]),
      multipart({ lang: "zh-CN", kind: "banner" }, [icon]),
      multipart({ lang: "zh", kind: "icon", device_type: 0 }, [icon]),
      multipart({ lang: "zh-CN", kind: "screenshots", show_type: 2 }, [icon]),
      multipart({ lang: "zh-CN", kind: "icon" }, [icon, icon]),
      multipart({ lang: "zh-CN", kind: "screenshots" }, []),
      multipart({ lang: "zh-CN", kind: "screenshots" }, Array.from({ length: 11 }, () => icon)),
      multipart({ lang: "zh-CN", kind: "icon" }, [{ name: "icon.gif", bytes: new TextEncoder().encode("GIF89a........") }]),
      multipart({ lang: "zh-CN", kind: "icon" }, [{ name: "icon.png", bytes: png(512, 512) }]),
      Promise.resolve(new Request("https://hands.test/x", { method: "POST", body: "{}", headers: { "content-type": "application/json" } })),
    ]);
    for (const raw of cases) expect((await routes.handleUploadAgcListingImages(ctx({ appId: "a" }, {}, raw))).status).toBe(400);
    const tooBig = await multipart({ lang: "zh-CN", kind: "icon" }, [{ name: "big.png", bytes: png(10, 10, 5 * 1024 * 1024) }]);
    expect((await routes.handleUploadAgcListingImages(ctx({ appId: "a" }, {}, tooBig))).status).toBe(413);
    const declaredTooBig = await multipart({ lang: "zh-CN", kind: "icon" }, [icon], { "content-length": String(routes.AGC_IMAGES_REQUEST_MAX_BYTES + 1) });
    expect((await routes.handleUploadAgcListingImages(ctx({ appId: "a" }, {}, declaredTooBig))).status).toBe(413);
    const form = new FormData();
    form.append("request", JSON.stringify({ lang: "zh-CN", kind: "icon" }));
    const unsized = new Request("https://hands.test/x", { method: "POST", body: form });
    expect(unsized.headers.get("content-length")).toBeNull();
    expect((await routes.handleUploadAgcListingImages(ctx({ appId: "a" }, {}, unsized))).status).toBe(411);
    expect(calls).toEqual([]);
  });

  it("images: uploads each screenshot, sets them in order and returns the readback", async () => {
    const upload = (n: number) => ({ ret: { code: 0 }, urlInfo: { objectId: `obj-${n}`, url: `https://obs.test/put-${n}`, method: "PUT", headers: { "x-obs": "1" } } });
    const { routes, calls } = await load([
      appids, upload(1), {}, upload(2), {}, { ret: { code: 0 } },
      readback("zh-CN", { deviceMaterials: [{ deviceType: 4, introPic: ["u1", "u2"], showType: 1 }] }),
    ]);
    const raw = await multipart({ lang: "zh-CN", kind: "screenshots", device_type: 19, show_type: 1 }, [
      { name: "a.png", bytes: png(1920, 1080) },
      { name: "b.jpg", bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]) },
    ]);
    const res = await routes.handleUploadAgcListingImages(ctx({ appId: "a" }, {}, raw));
    expect(res.status).toBe(200);
    expect(calls[1]?.url).toMatch(/\/api\/publish\/v2\/upload-url\/for-obs\?appId=agc-1&fileName=screenshot-zh-CN-19-1\.png&sha256=[0-9a-f]{64}&contentLength=33$/);
    expect(calls[2]).toMatchObject({ url: "https://obs.test/put-1", init: { method: "PUT", headers: { "x-obs": "1" } } });
    expect(calls[3]?.url).toContain("fileName=screenshot-zh-CN-19-2.jpg");
    expect(calls[5]?.url).toBe("https://connect-api.cloud.huawei.com/api/publish/v3/app-file-info?appId=agc-1");
    expect(JSON.parse(String(calls[5]?.init.body))).toEqual({ screenShotList: [{ lang: "zh-CN", fileInfoList: [{ deviceType: 19, objectIdList: ["obj-1", "obj-2"], showType: 1 }] }] });
    expect(await res.json()).toMatchObject({
      images: [{ file: "a.png", width: 1920, height: 1080, object_id: "obj-1" }, { file: "b.jpg", object_id: "obj-2" }],
      language: { lang: "zh-CN", deviceMaterials: [{ deviceType: 4 }] },
    });
    expect(audits).toEqual([{ app_id: "a", action: "agc_listing.images", payload: { agc_app_id: "agc-1", release_type: 1, version_id: null, lang: "zh-CN", kind: "screenshots", device_type: 19, show_type: 1, count: 2 } }]);
  });

  it("images: an icon goes to appIconList without showType, phone by default", async () => {
    const { routes, calls } = await load([appids, { ret: { code: 0 }, urlInfo: { objectId: "obj-i", url: "https://obs.test/i", method: "PUT" } }, {}, { ret: { code: 0 } }, readback("en-US")]);
    const res = await routes.handleUploadAgcListingImages(ctx({ appId: "a" }, {}, await multipart({ lang: "en-US", kind: "icon" }, [{ name: "icon.png", bytes: png(1024, 1024) }])));
    expect(res.status).toBe(200);
    expect(JSON.parse(String(calls[3]?.init.body))).toEqual({ appIconList: [{ lang: "en-US", fileInfoList: [{ deviceType: 4, objectIdList: ["obj-i"] }] }] });
  });

  it("images: a failed OBS upload stops before the file info is changed", async () => {
    const { routes, calls } = await load([appids, { ret: { code: 0 }, urlInfo: { objectId: "obj-i", url: "https://obs.test/i", method: "PUT" } }, {}], { status: (url) => (new URL(url).host === "obs.test" ? 500 : 200) });
    const res = await routes.handleUploadAgcListingImages(ctx({ appId: "a" }, {}, await multipart({ lang: "en-US", kind: "icon" }, [{ name: "icon.png", bytes: png(1024, 1024) }])));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "AGC image upload failed" });
    expect(calls.some((c) => c.url.includes("app-file-info"))).toBe(false);
    expect(audits).toEqual([]);
  });

  it("images: a rejected file info update is a 502 and not audited", async () => {
    const { routes } = await load([appids, { ret: { code: 0 }, urlInfo: { objectId: "obj-i", url: "https://obs.test/i", method: "PUT" } }, {}, { ret: { code: 204144660, msg: "icon size invalid" } }]);
    const res = await routes.handleUploadAgcListingImages(ctx({ appId: "a" }, {}, await multipart({ lang: "en-US", kind: "icon" }, [{ name: "icon.png", bytes: png(1024, 1024) }])));
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toMatch(/icon size invalid/);
    expect(audits).toEqual([]);
  });

  it("submission: writes the invitation-test version and reads that version back", async () => {
    const { routes, calls } = await load([{ ret: { code: 0 } }, readback("zh-CN")]);
    const res = await routes.handleUpdateAgcListingLanguage(ctx({ appId: "a", lang: "zh-CN", submission_id: "sub-1" }, { name: "Raft Deck" }));
    expect(res.status).toBe(200);
    expect(calls.map((c) => c.url)).toEqual([
      "https://connect-api.cloud.huawei.com/api/publish/v3/app-language-info?appId=agc-9&releaseType=6&versionId=v-6",
      "https://connect-api.cloud.huawei.com/api/publish/v3/app-info?appId=agc-9&releaseType=6&versionId=v-6",
    ]);
    expect(await res.json()).toMatchObject({ agc_app_id: "agc-9", release_type: 6, version_id: "v-6" });
    expect(audits[0]?.payload).toMatchObject({ release_type: 6, version_id: "v-6" });
  });

  it("submission: images go to the test version's file info", async () => {
    const { routes, calls } = await load([{ ret: { code: 0 }, urlInfo: { objectId: "obj-i", url: "https://obs.test/i", method: "PUT" } }, {}, { ret: { code: 0 } }, readback("en-US")]);
    const res = await routes.handleUploadAgcListingImages(ctx({ appId: "a", submission_id: "sub-1" }, {}, await multipart({ lang: "en-US", kind: "icon" }, [{ name: "icon.png", bytes: png(1024, 1024) }])));
    expect(res.status).toBe(200);
    expect(calls[2]?.url).toBe("https://connect-api.cloud.huawei.com/api/publish/v3/app-file-info?appId=agc-9&releaseType=6&versionId=v-6");
  });

  it("submission: another app's or an unknown submission is a 404 before any Huawei call", async () => {
    const { routes, calls } = await load([]);
    const other = await routes.handleUpdateAgcListingLanguage(ctx({ appId: "b", lang: "zh-CN", submission_id: "sub-1" }, { name: "x" }));
    expect(other.status).toBe(404);
    expect(await other.json()).toEqual({ error: "submission not found or has no AGC test version" });
    const noVersion = await routes.handleUpdateAgcListingLanguage(ctx({ appId: "a", lang: "zh-CN", submission_id: "sub-uploading" }, { name: "x" }));
    expect(noVersion.status).toBe(404);
    const images = await routes.handleUploadAgcListingImages(ctx({ appId: "b", submission_id: "sub-1" }, {}, await multipart({ lang: "en-US", kind: "icon" }, [{ name: "icon.png", bytes: png(1024, 1024) }])));
    expect(images.status).toBe(404);
    expect(calls).toEqual([]);
  });
});
