import { describe, expect, it } from "vitest";
import { ticketOsLabel } from "./feedback";

describe("ticketOsLabel", () => {
  it("prefixes only the Android SDK's bare release", () => {
    expect(ticketOsLabel({ os_version: "15" })).toBe("Android 15");
    expect(ticketOsLabel({ os_version: "iOS 18.1" })).toBe("iOS 18.1");
    expect(ticketOsLabel({ os_version: "Mac OS X 14.5.0 23F79" })).toBe("Mac OS X 14.5.0 23F79");
  });

  it("falls back to the reported platform, never Android", () => {
    expect(ticketOsLabel({ os_version: null, metadata_json: JSON.stringify({ platform: "linux", crash_platform: "linux" }) })).toBe("linux");
    expect(ticketOsLabel({ os_version: null, metadata_json: "not json" })).toBe("?");
  });
});
