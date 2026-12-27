import assert from "node:assert/strict";
import test from "node:test";
import { Window } from "happy-dom";

// DOMPurify looks for the browser when it is loaded.
globalThis.window = new Window({ url: "http://localhost/" });
globalThis.document = window.document;
const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { default: DOMPurify } = await import("dompurify");
const { Markdown } = await import("../components/Markdown.tsx");

// This reads the list of allowed tags that DOMPurify made for the chat's own call. The cleaned
// HTML can't be tested here: happy-dom's node iterator skips nodes when DOMPurify removes one.
function allowedInChat(text) {
  let allowed;
  DOMPurify.addHook("uponSanitizeElement", (_node, data) => void (allowed = { ...data.allowedTags }));
  try {
    renderToStaticMarkup(createElement(Markdown, { text }));
  } finally {
    DOMPurify.removeAllHooks();
  }
  return allowed;
}

test("the chat allows what Markdown makes, and no tag that only looks like one of SVG's", () => {
  const allowed = allowedInChat("Fill in <part>the title</part> first.");
  for (const tag of ["a", "p", "pre", "code", "span", "ul", "li", "table", "td", "input", "h1", "del", "blockquote"]) assert.ok(allowed[tag], tag);
  // Up to 3.4.17 DOMPurify took these for SVG tags, and what an agent wrote in them vanished.
  for (const tag of ["part", "exportparts", "inputmode", "enterkeyhint"]) assert.ok(!allowed[tag], tag);
});
