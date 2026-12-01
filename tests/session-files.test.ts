import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { host } from "../hooks/lib/config";
import { loadSessionFiles } from "../hooks/lib/transcript";
import { fakeEngine } from "./helpers";

const homeWith = (files: Record<string, string>) => {
  const home = mkdtempSync(join(tmpdir(), "claudetower-"));
  const dir = join(
    home,
    "Library/Application Support/Claude/claude-code-sessions/account/org",
  );
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(dir, name), text);
  return home;
};

const sessionFile = (id: string) =>
  JSON.stringify({ sessionId: id, cliSessionId: `cli-${id}`, cwd: "/repo" });

describe("reading the Desktop session files", () => {
  it("skips files it cannot parse instead of failing the whole board", async () => {
    Object.assign(host, {
      home: homeWith({
        "local_a.json": sessionFile("a"),
        "local_b.json.tmp": "",
        "local_c.json": '{"sessionId": "c", "cwd"',
      }),
      instance: "Claude",
    });
    const files = await loadSessionFiles(fakeEngine().$, Date.now());
    assert.deepEqual(
      files.map((file) => file.sessionId),
      ["a"],
    );
  });
});
