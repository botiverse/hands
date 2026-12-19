import assert from "node:assert/strict";
import test from "node:test";
import { parseSymbolizerOutput, splitSymbolizerOutput } from "./symbolizer.js";

test("names the innermost function and the one it was inlined into", () => {
  assert.deepEqual(
    parseSymbolizerOutput(
      "kfun:androidx.compose.ui.util#trace(){}\n/src/Trace.kt:30\n" +
        "kfun:a.Scene#render(){}\n/src/Scene.kt:12\n" +
        "kfun:a.Scene#measureAndLayout(){}\n/src/Scene.kt:160\n",
    ),
    {
      resolved: "kfun:androidx.compose.ui.util#trace(){} (/src/Trace.kt:30)",
      function: "kfun:a.Scene#measureAndLayout(){}",
    },
  );
});

test("names a Kotlin bridge by the function it adapts", () => {
  const bridge = "kfun:a.B.B$sync$1.$<bridge-DNN>invoke(platform.Foundation.NSTimer?){}#internal";
  assert.equal(
    parseSymbolizerOutput(`kfun:a.B.B$sync$1.invoke#internal\n/src/B.kt:34\n${bridge}\n/src/B.kt:30\n`).function,
    "kfun:a.B.B$sync$1.invoke#internal",
  );
  assert.equal(parseSymbolizerOutput(`${bridge}\n/src/B.kt:30\n`).function, bridge);
});

test("handles a function that is not inlined, and empty output", () => {
  assert.deepEqual(parseSymbolizerOutput("main\n/src/App.swift:0\n"), { resolved: "main (/src/App.swift:0)", function: "main" });
  assert.deepEqual(parseSymbolizerOutput("\n"), { resolved: "??" });
});

test("splits the output of several addresses, repeated ones included", () => {
  const stdout = "0x10\nmain\n/src/App.swift:0\n0x20\ninlined\n/a.kt:1\nouter\n/a.kt:2\n0x20\ninlined\n/a.kt:1\nouter\n/a.kt:2\n";
  assert.deepEqual(splitSymbolizerOutput(stdout, ["0x10", "0x20", "0x20"]), [
    { resolved: "main (/src/App.swift:0)", function: "main" },
    { resolved: "inlined (/a.kt:1)", function: "outer" },
    { resolved: "inlined (/a.kt:1)", function: "outer" },
  ]);
  assert.equal(splitSymbolizerOutput(stdout, ["0x10", "0x20"]), null);
  assert.equal(splitSymbolizerOutput("main\n", ["0x10"]), null);
});
