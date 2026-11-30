import { describe, expect, test } from "bun:test";
import { isolateBrowserStateForUser, parseAcmSession } from "./session";

describe("parseAcmSession", () => {
  test("accepts a document session", () => {
    expect(parseAcmSession({ mode: "document", path: "/tmp/essay.md" })).toEqual({
      mode: "document",
      path: "/tmp/essay.md",
    });
  });

  test("carries the proxy identity of an acm serve session", () => {
    expect(
      parseAcmSession({ mode: "document", path: "/d.md", identity: { author: "ada", email: "ada@example.org" } }),
    ).toEqual({ mode: "document", path: "/d.md", identity: { author: "ada", email: "ada@example.org" } });
  });

  test("rejects a malformed identity", () => {
    expect(() => parseAcmSession({ mode: "document", path: "/d.md", identity: { author: 1 } })).toThrow(
      "incompatible session",
    );
  });

  test("accepts a launcher session with recent documents", () => {
    expect(
      parseAcmSession({
        mode: "launcher",
        cwd: "/tmp",
        recent: [{ path: "/tmp/essay.md", name: "essay.md", openedAt: "2026-08-06T12:00:00.000Z" }],
      }),
    ).toEqual({
      mode: "launcher",
      cwd: "/tmp",
      recent: [{ path: "/tmp/essay.md", name: "essay.md", openedAt: "2026-08-06T12:00:00.000Z" }],
    });
  });

  test("rejects malformed launcher data", () => {
    expect(() => parseAcmSession({ mode: "launcher", cwd: "/tmp", recent: [{ path: 1 }] })).toThrow(
      "incompatible session",
    );
  });
});

function memoryStorage(initial: Record<string, string>) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

describe("isolateBrowserStateForUser", () => {
  test("drops another signed-in person's ACM cache and keeps other sites' keys", () => {
    const storage = memoryStorage({
      "acm-proxy-user": "ada@example.org",
      "acm-settings": "{}",
      "acm-seen:%2Fd.md": "[]",
      "acm-decision-outbox": "[]",
      "other-app": "x",
    });
    expect(isolateBrowserStateForUser(storage, "bob@example.org")).toBe(true);
    expect([...storage.data.keys()].sort()).toEqual(["acm-proxy-user", "other-app"]);
    expect(storage.getItem("acm-proxy-user")).toBe("bob@example.org");
  });

  test("the same person keeps their cache", () => {
    const storage = memoryStorage({ "acm-proxy-user": "ada@example.org", "acm-settings": "{}" });
    expect(isolateBrowserStateForUser(storage, "ada@example.org")).toBe(false);
    expect(storage.getItem("acm-settings")).toBe("{}");
  });
});
