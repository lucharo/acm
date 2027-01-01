import { expect, test } from "bun:test";
import { when } from "./when";

test("says when something was written the way a person would", () => {
  const now = new Date(2026, 11, 30, 9, 30); // Wednesday
  const said = (...date: [number, number, number, number?, number?, number?]) => when(new Date(...date).toISOString(), now);

  expect([
    said(2026, 11, 30, 9, 29, 30),
    said(2026, 11, 30, 9, 18),
    said(2026, 11, 30, 0, 5),
    said(2026, 11, 29, 23, 59),
    said(2026, 11, 25, 12),
    said(2026, 11, 23, 12),
    said(2025, 0, 2, 12),
  ]).toEqual(["Just now", "12 min ago", "9 h ago", "Yesterday", "Friday", "23 Dec", "2 Jan 2025"]);
});

test("a file dated ahead of the clock was written just now", () => {
  expect(when(new Date(2027, 0, 1).toISOString(), new Date(2026, 11, 30))).toBe("Just now");
});
