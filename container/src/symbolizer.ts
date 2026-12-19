/** One address as llvm-symbolizer (GNU style) describes it. */
export interface SymbolizedAddress {
  /** Innermost function and its location, "fn (file:line)": the source line that was running. */
  resolved: string;
  /**
   * The function the code was compiled into. Differs from `resolved` when that
   * one was inlined: a small inline helper is then named for every caller.
   */
  function?: string;
}

/** A Kotlin/Native compiler-generated adapter, "kfun:a.B.$<bridge-DN>invoke(){}#internal". */
const KOTLIN_BRIDGE = /\$<bridge-/;

/**
 * llvm-symbolizer prints a function line and a location line per inlining
 * level, innermost first, so the last function is the enclosing one. When that
 * is a Kotlin bridge, the function it adapts, inlined just inside, names it.
 */
export function parseSymbolizerOutput(stdout: string): SymbolizedAddress {
  const lines = stdout.trim().split("\n").filter(Boolean);
  const functions = lines.filter((_, i) => i % 2 === 0).reverse();
  if (functions.length === 0) return { resolved: "??" };
  return {
    resolved: `${lines[0]}${lines[1] ? ` (${lines[1]})` : ""}`,
    function: functions.find((fn) => !KOTLIN_BRIDGE.test(fn)) ?? functions[0]!,
  };
}

/**
 * Split the output for several addresses (`--print-address` puts each address
 * on its own line before its functions), in the order they were asked for.
 * Null when the output does not line up with the addresses.
 */
export function splitSymbolizerOutput(stdout: string, addresses: string[]): SymbolizedAddress[] | null {
  const blocks: string[][] = [];
  for (const line of stdout.split("\n")) {
    if (line === addresses[blocks.length]) blocks.push([]);
    else if (line.trim()) {
      const block = blocks[blocks.length - 1];
      if (!block || /^0x[0-9a-f]+$/.test(line)) return null;
      block.push(line);
    }
  }
  if (blocks.length !== addresses.length) return null;
  return blocks.map((block) => parseSymbolizerOutput(block.join("\n")));
}
