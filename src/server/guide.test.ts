import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readGuide, writeGuide } from "./guide";

test("a file and a link to it have one guide (#96)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acm-guide-"));
  const doc = join(dir, "doc.md");
  const link = join(dir, "other", "link.md");
  writeFileSync(doc, "The mill.\n");
  mkdirSync(join(dir, "other"));
  symlinkSync(doc, link);
  const guide = { author: "claude", time: "2027-01-01T10:00:00.000Z", steps: [{ targets: [], group: null, ask: "Say which" }] };

  await writeGuide(doc, guide);
  expect(await readGuide(link)).toEqual(guide);
  await writeGuide(link, null);
  expect(await readGuide(doc)).toBeNull();
});
