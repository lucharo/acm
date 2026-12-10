// The comment composer and its blue anchor mark once the person clicks back into
// the document: an empty box closes (taking the mark with it), a box with text stays.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { closesOnDocumentPointer, useComposer } from "./useComposer";

describe("closesOnDocumentPointer", () => {
  test("an empty or whitespace-only draft closes the composer, so its highlight goes too", () => {
    expect([closesOnDocumentPointer(""), closesOnDocumentPointer("  \n")]).toEqual([true, true]);
  });

  test("a draft with text keeps the composer and the span it will attach to", () => {
    expect(closesOnDocumentPointer("half a comment")).toBe(false);
  });
});

describe("composer opening reveals the anchored start", () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const STUBBED = ["IS_REACT_ACT_ENVIRONMENT", "IS_REACT_NATIVE_TEST_ENVIRONMENT"];
  const saved = new Map<string, unknown>();
  let renderer: ReactTestRenderer | undefined;

  beforeAll(() => {
    for (const key of STUBBED) saved.set(key, globals[key]);
    globals.IS_REACT_ACT_ENVIRONMENT = true;
    globals.IS_REACT_NATIVE_TEST_ENVIRONMENT = true;
  });

  afterAll(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
  });

  test("openComposer reveals the resolved anchor start so a multi-line selection cannot place the composer off-screen", () => {
    const doc = "Line 1\nLine 2\nLine 3\nLine 4";
    const fakeView = {
      state: {
        doc: { toString: () => doc },
        selection: { main: { from: 0, to: doc.length, empty: false } },
      },
    };
    const revealed: number[] = [];
    let api: ReturnType<typeof useComposer> | null = null;

    function Harness() {
      api = useComposer(
        { current: fakeView as never },
        "alice",
        () => {},
        () => {},
        () => {},
        (_view, pos) => revealed.push(pos),
      );
      return null;
    }

    act(() => {
      renderer = create(createElement(Harness));
    });
    act(() => {
      api!.openComposer();
    });

    expect(revealed).toEqual([0]);
  });
});
