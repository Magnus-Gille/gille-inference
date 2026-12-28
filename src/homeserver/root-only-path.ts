import { lstatSync } from "node:fs";
import { dirname } from "node:path";

/** No one but root or the owning account may change a file that an attestation or a pin vouches for. */
export function writableByOthers(mode: number): boolean {
  return (mode & 0o022) !== 0;
}

/** Every component of `path` (itself included) is a root-owned non-symlink that only root can change. */
export function rootOnlyPathProblem(path: string, ownerUid = 0): string | null {
  for (let p = path; p !== "/"; p = dirname(p)) {
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return `${p} is missing`;
    }
    if (st.isSymbolicLink()) return `${p} is a symlink`;
    if (st.uid !== ownerUid) return `${p} is not root-owned`;
    if (writableByOthers(st.mode)) return `${p} is group- or world-writable`;
  }
  return null;
}
