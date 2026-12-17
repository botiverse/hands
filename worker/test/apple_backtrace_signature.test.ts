import { describe, expect, it } from "vitest";
import { crashSignature } from "../src/routes/feedback";

const sig = (exc: string, frame: string) => crashSignature({ crash_exception_class: exc, crash_top_frame: frame });

describe("crashSignature for Apple backtrace lines", () => {
  it("groups one NSException across launches: frame index and ASLR address dropped", () => {
    const a = sig("UIViewControllerHierarchyInconsistency", "8   iosApp.debug.dylib                  0x00000001251dc714 $s6iosApp23RaftIosTabBarControllerC012syncVerticalF7Hosting33_3D46CB53E18879993302DD0749B93AAFLL8animatedySb_tF + 5152");
    const b = sig("UIViewControllerHierarchyInconsistency", "8   iosApp.debug.dylib                  0x000000012495c714 $s6iosApp23RaftIosTabBarControllerC012syncVerticalF7Hosting33_3D46CB53E18879993302DD0749B93AAFLL8animatedySb_tF + 5152");
    expect(a).toBe("UIViewControllerHierarchyInconsistency@iosApp.debug.dylib $s6iosApp23RaftIosTabBarControllerC012syncVerticalF7Hosting33_3D46CB53E18879993302DD0749B93AAFLL8animatedySb_tF");
    expect(b).toBe(a);
  });

  it("keeps the image-relative offset of an unnamed frame, ignoring call depth", () => {
    const a = sig("NSInvalidArgumentException", "22  iosApp                              0x0000000102dbf5bc iosApp + 177596");
    const b = sig("NSInvalidArgumentException", "24  iosApp                              0x00000001046735bc iosApp + 177596");
    expect(a).toBe("NSInvalidArgumentException@iosApp + 177596");
    expect(b).toBe(a);
    expect(sig("NSInvalidArgumentException", "24  iosApp  0x00000001046735bc iosApp + 177600")).not.toBe(a);
  });

  it("names a system frame by image and function", () => {
    expect(sig("NSInternalInconsistencyException", "1   libobjc.A.dylib                     0x000000018009c094 objc_exception_throw + 72"))
      .toBe("NSInternalInconsistencyException@libobjc.A.dylib objc_exception_throw");
  });

  it("leaves other frames as before", () => {
    expect(sig("java.lang.IllegalStateException", "a.b.C.m(File.kt:42)")).toBe("java.lang.IllegalStateException@a.b.C.m");
    expect(sig("SIGSEGV", "")).toBe("SIGSEGV@");
  });
});
