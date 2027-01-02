// Small text stays readable in both light themes (#105): WCAG AA asks for 4.5 to 1.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const css = readFileSync(join(import.meta.dir, "index.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

function colours(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  const block = css.slice(start, css.indexOf("}", start));
  return Object.fromEntries([...block.matchAll(/--([\w-]+): (#[0-9a-f]{6});/g)].map(([, name, hex]) => [name, hex]));
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const part = parseInt(hex.slice(i, i + 2), 16) / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (light + 0.05) / (dark + 0.05);
}

const light = colours(":root");
const warm = { ...light, ...colours(':root[data-theme="warm"]') };
const onPage = ["ink", "muted", "faint", "crit-ins", "crit-del", "crit-comment", "accent-doc", "warn"];
const pairs = [
  ...onPage.flatMap((text) => [[text, "panel"], [text, "bg"]]),
  ...[0, 1, 2, 3, 4, 5, 6, 7].map((n) => [`author-${n}`, "panel"]),
  ["muted", "line"],
  ["muted", "desk"],
  ["crit-ins", "crit-ins-bg"],
  ["crit-del", "crit-del-bg"],
  ["warn", "warn-bg"],
  ["ink", "crit-hl-bg-strong"],
  ["panel", "accent"],
  ["panel", "crit-ins"],
];

test.each([["Light", light, 4.5], ["Warm white", warm, 5.5]] as const)("%s", (_, theme, least) => {
  const low = pairs
    .map(([text, ground]) => ({ text, ground, ratio: contrast(theme[text], theme[ground]) }))
    .filter(({ ratio }) => !(ratio >= least));
  expect(low).toEqual([]);
});
