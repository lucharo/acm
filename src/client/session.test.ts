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
      "other-app": "x",
    });
    expect(isolateBrowserStateForUser(storage, "bob@example.org")).toBe(true);
    expect([...storage.data.keys()].sort()).toEqual(["acm-proxy-user", "other-app"]);
    expect(storage.getItem("acm-proxy-user")).toBe("bob@example.org");
  });

  test("parks another person's pending decisions and gives them back when they sign in again", () => {
    const storage = memoryStorage({
      "acm-proxy-user": "ada@example.org",
      "acm-decision-outbox:%2Fd.md": "[ada-pending]",
      "acm-decision-outbox:%2Fd.md:quarantine": "[ada-quarantined]",
      "acm-settings": "{}",
    });
    isolateBrowserStateForUser(storage, "bob@example.org");
    expect(storage.getItem("acm-decision-outbox:%2Fd.md")).toBeNull();
    expect(storage.getItem("acm-settings")).toBeNull();
    storage.setItem("acm-decision-outbox:%2Fd.md", "[bob-pending]");
    isolateBrowserStateForUser(storage, "ada@example.org");
    expect(storage.getItem("acm-decision-outbox:%2Fd.md")).toBe("[ada-pending]");
    expect(storage.getItem("acm-decision-outbox:%2Fd.md:quarantine")).toBe("[ada-quarantined]");
    isolateBrowserStateForUser(storage, "bob@example.org");
    expect(storage.getItem("acm-decision-outbox:%2Fd.md")).toBe("[bob-pending]");
  });

  test("parks another person's unposted words, out of sight, and gives them back", () => {
    const storage = memoryStorage({ "acm-proxy-user": "ada@example.org", "acm-unposted:%2Fd.md": "[ada-words]" });
    isolateBrowserStateForUser(storage, "bob@example.org");
    expect(storage.getItem("acm-unposted:%2Fd.md")).toBeNull();
    isolateBrowserStateForUser(storage, "ada@example.org");
    expect(storage.getItem("acm-unposted:%2Fd.md")).toBe("[ada-words]");
  });

  test("words that fill most of the storage are parked and given back too", () => {
    const words = "w".repeat(600);
    const storage = memoryStorage({ "acm-proxy-user": "ada@example.org", "acm-settings": "s".repeat(200), "acm-unposted:%2Fd.md": words });
    const put = storage.setItem.bind(storage);
    storage.setItem = (key, value) => {
      let used = key.length + value.length;
      for (let i = 0; i < storage.length; i += 1) used += storage.key(i)!.length + storage.getItem(storage.key(i)!)!.length;
      if (used > 900) throw new DOMException("full", "QuotaExceededError");
      put(key, value);
    };
    isolateBrowserStateForUser(storage, "bob@example.org");
    expect(storage.getItem("acm-unposted:%2Fd.md")).toBeNull();
    isolateBrowserStateForUser(storage, "ada@example.org");
    expect(storage.getItem("acm-unposted:%2Fd.md")).toBe(words);
  });

  test("the same person keeps their cache", () => {
    const storage = memoryStorage({ "acm-proxy-user": "ada@example.org", "acm-settings": "{}" });
    expect(isolateBrowserStateForUser(storage, "ada@example.org")).toBe(false);
    expect(storage.getItem("acm-settings")).toBe("{}");
  });
});
