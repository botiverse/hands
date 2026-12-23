/**
 * File name of a module's symbol file in a Breakpad symbol tree
 * (`<debug name>/<debug id>/<file>`). The directory keeps the debug name as the
 * MODULE line gives it, but for a Windows PDB the file drops `.pdb`:
 * minidump-stackwalk looks up `electron.exe.pdb/<id>/electron.exe.sym`, not
 * `electron.exe.pdb.sym`.
 */
export function breakpadSymFileName(debugName: string): string {
  const base = debugName.toLowerCase().endsWith(".pdb") ? debugName.slice(0, -4) : debugName;
  return `${base}.sym`;
}
