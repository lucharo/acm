import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import { groupThreads, scanTokens } from "../lib/criticmarkup";
import { isComment } from "../lib/types";
import { CriticMarkup } from "./criticMarkupParser";
import { imageRangeAt, imageThread } from "./imageComment";
import { documentPreviewExtension } from "./previewMode";

let registeredDom = false;
beforeAll(() => {
  if (typeof globalThis.document === "undefined") {
    GlobalRegistrator.register();
    registeredDom = true;
  }
});
afterAll(() => {
  if (registeredDom) GlobalRegistrator.unregister();
});

function mount(doc: string): EditorView {
  return new EditorView({
    parent: document.body.appendChild(document.createElement("div")),
    state: EditorState.create({
      doc,
      extensions: [
        markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
        documentPreviewExtension(true),
      ],
    }),
  });
}

describe("clicking an image", () => {
  test("finds its whole source from any part of it, and nothing from the text beside it", () => {
    const view = mount("Before ![A map](map.png) and ![b](b.png)");
    const [first, second] = view.dom.querySelectorAll(".cm-md-image");
    const source = (el: Element | null) => {
      const range = imageRangeAt(view, el);
      return range && view.state.sliceDoc(range.from, range.to);
    };
    expect(source(first.querySelector("img"))).toBe("![A map](map.png)");
    expect(source(second)).toBe("![b](b.png)");
    expect(source(view.dom.querySelector(".cm-line"))).toBeNull();
    view.destroy();
  });

  test("reaches the app, so a click there can select it or open its thread", () => {
    const view = mount("![A map](map.png)");
    let clicks = 0;
    view.dom.parentElement!.addEventListener("click", () => (clicks += 1));
    const image = view.dom.querySelector("img")!;
    image.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(clicks).toBe(1);
    view.destroy();
  });

  test("knows the thread on an image, alone or in a longer highlight or written after it, and no other", () => {
    const image = "![A map](map.png)";
    const body = (text: string) => {
      const tokens = scanTokens(text);
      const from = text.indexOf(image);
      return imageThread({ from, to: from + image.length }, text, tokens, groupThreads(tokens.filter(isComment), text))?.comments[0].body ?? null;
    };
    expect(body(`{==${image}==}{>>@Sam: bigger<<}`)).toBe("bigger");
    expect(body(`{==${image}==} {>>@Sam: spaced<<}`)).toBe("spaced");
    expect(body(`{==See ${image} here==}{>>@Sam: move it<<}`)).toBe("move it");
    expect(body(`${image}{>>@Sam: here<<}`)).toBe("here");
    expect(body(`${image} {==text==}{>>@Sam: not this<<}`)).toBeNull();
    expect(body(`{==${image}==}`)).toBeNull();
  });

  test("its comments' dots share one box with the image, and no other text joins it", () => {
    const image = "![A map](map.png)";
    const box = (doc: string) => {
      const view = mount(doc);
      const boxes = [...view.dom.querySelectorAll(".cm-crit-image-box")].map((el) => ({
        images: el.querySelectorAll(".cm-md-image").length,
        dots: [...el.querySelectorAll<HTMLElement>(".cm-crit-comment-anchor")].map((d) => d.style.getPropertyValue("--dots-after")),
        text: el.textContent!.replace("✎", ""),
      }));
      view.destroy();
      return boxes;
    };
    expect(box(`a {==${image}==}{>>@Sam: one<<}{>>@Sam: two<<} b`)).toEqual([{ images: 1, dots: ["1", "0"], text: "" }]);
    expect(box(`{==${image}==} {>>@Sam: one<<}`)).toEqual([{ images: 1, dots: ["0"], text: " " }]);
    expect(box(`${image}{>>@Sam: one<<}b`)).toEqual([{ images: 1, dots: ["0"], text: "" }]);
    expect(box(`{==[${image}](https://x.com)==}{>>@Sam: one<<}`)).toEqual([{ images: 1, dots: ["0"], text: "" }]);
    expect(box(`{==**${image}**==}{>>@Sam: one<<}`)).toEqual([{ images: 1, dots: ["0"], text: "" }]);
    expect(box(`{==[${image} more](https://x.com)==}{>>@Sam: one<<}`)).toEqual([]);
    expect(box(`{==![A map][map]==}{>>@Sam: one<<}\n\n[map]: map.png`)).toEqual([]);
    expect(box(`${image} {==b==}{>>@Sam: one<<}`)).toEqual([]);
    expect(box(`{==See ${image}==}{>>@Sam: one<<}`)).toEqual([]);
    expect(box(`{==${image}==}{>>@Sam: SUGGEST: ![b](b.png)<<}`)).toEqual([]);
  });
});
