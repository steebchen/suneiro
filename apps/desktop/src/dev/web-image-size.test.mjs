import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: the cloud takes 1 MiB of images in one message, 8 of them, and 32 in one task, and only what is a PNG, JPEG,
// GIF or WebP image. The app says so when an image is attached, not with a message that can never be sent. The fake
// cloud has the real limits.
const app = await webApp({ width: 390, height: 844 });
const { s, act, actions, api, fake, settle, until, text, $, button, click, doc, win } = app;
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 390, 390]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

globalThis.FileReader = class {
  async readAsDataURL(blob) {
    this.result = `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString("base64")}`;
    this.onload();
  }
};

const TOO_LARGE = "Images can be 1 MB together in one message, so this one wasn't attached. Attach a smaller one.";
const TOO_MANY = "A message can have at most 8 images, so this one wasn't attached.";
const NO_IMAGE = "This file isn't a PNG, JPEG, GIF or WebP image, so it wasn't attached.";
const TASK_FULL = "This task can take at most 32 images. Start a new task to send more.";
/** About images that are in the message already. */
const NO_ROOM = "Images can be 1 MB together in one message. Remove images until they fit.";
const OVER_COUNT = "A message can have at most 8 images. Remove images until they fit.";

const MIB = 1_048_576;
const HEADS = {
  "image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  "image/jpeg": [0xff, 0xd8, 0xff, 0xe0],
  "image/gif": [...Buffer.from("GIF89a")],
  "image/webp": [...Buffer.from("RIFF\0\0\0\0WEBP")],
};
const bytes = (size, head = HEADS["image/png"]) => {
  const all = Buffer.alloc(size, 7);
  all.set(head.slice(0, size));
  return all;
};
const file = (size, { type = "image/png", head = HEADS[type], name = "screen.png" } = {}) => new File([bytes(size, head)], name, { type });

const sessionId = () => app.sessionOf(s().selectedWorkspace);
const view = () => s().views[sessionId()];
const attached = () => s().attachments[sessionId()] ?? [];
const composer = () => $("[data-composer]");
const thumbs = () => [...composer().parentElement.querySelectorAll('[title="Open image"]')];
const toast = () => s().toast?.text ?? null;
const problem = () => text($("main [data-send-problem]"));
const chat = () => $("main section") ?? $("main");
const type = (value) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(composer(), value);
    composer().dispatchEvent(new win.Event("input", { bubbles: true }));
  });
const enter = () => act(async () => void composer().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
const calls = [];
const { attachBlob } = actions;
actions.attachBlob = (...args) => (calls.push(attachBlob(...args)), calls.at(-1));
/** Every one of them is attached or refused. */
const looked = async (files) => {
  await until("every file looked at", () => calls.length === files.length);
  await act(() => Promise.all(calls));
  await settle();
};
const paste = async (...files) => {
  calls.length = 0;
  const event = new win.Event("paste", { bubbles: true, cancelable: true });
  event.clipboardData = { files };
  await act(async () => void composer().dispatchEvent(event));
  await looked(files);
};
/** The file button, with these files picked in the browser's own dialog. */
const pick = async (...files) => {
  calls.length = 0;
  const open = win.HTMLInputElement.prototype.click;
  win.HTMLInputElement.prototype.click = function () {
    Object.defineProperty(this, "files", { value: files });
    this.dispatchEvent(new win.Event("change"));
  };
  try {
    await click($('[title^="Attach images"]'));
    await looked(files);
  } finally {
    win.HTMLInputElement.prototype.click = open;
  }
};
/**
 * What a drag over the page carries: files from the desktop, or text, or the types a browser lists for a link (`types`).
 * A browser starts with "copy" for `effectAllowed: "all"`.
 */
const dragEvent = (name, { files = [], text, types } = {}) => {
  const event = new win.Event(name, { bubbles: true, cancelable: true });
  const listed = types ?? [...(files.length ? ["Files"] : []), ...(text ? ["text/plain"] : [])];
  event.dataTransfer = { files, types: listed, getData: (type) => (listed.includes(type) ? (text ?? "") : ""), dropEffect: "copy", effectAllowed: "all" };
  return event;
};
const LINK = "https://example.com/page";
/** Dragged from another window or tab, with the types each browser lists for it. Safari and Firefox open a link let go on the page in place of the app; Firefox also a text that is an address. */
const FOREIGN = [
  ["a link from Safari", { types: ["text/uri-list", "text/plain"], text: LINK }],
  ["a link from Firefox", { types: ["text/x-moz-url", "text/plain"], text: LINK }],
  ["an address as plain text", { types: ["text/plain"], text: LINK }],
  ["plain text", { types: ["text/plain"], text: "Hi" }],
  ["HTML", { types: ["text/html", "text/plain"], text: "<b>Hi</b>" }],
];
/** The pointer the last drag showed: "none" says that nothing can be dropped there. */
let pointer = null;
/** Drags this over `target` and lets go. Whether the page stopped the browser: a file it doesn't stop, the browser opens in place of the app. */
const dropOn = async (target, data) => {
  const [over, dropped] = [dragEvent("dragover", data), dragEvent("drop", data)];
  await act(async () => {
    target.dispatchEvent(over);
    target.dispatchEvent(dropped);
  });
  pointer = over.dataTransfer.dropEffect;
  return { over: over.defaultPrevented, drop: dropped.defaultPrevented };
};
/** These files dropped on the text box. */
const drop = async (...files) => {
  calls.length = 0;
  assert.deepEqual(await dropOn(composer(), { files }), { over: true, drop: true }, "the browser doesn't open them in place of the app");
  assert.notEqual(pointer, "none", "the text box takes them");
  await looked(files);
};
/** What the cloud got since: every request that writes. */
const writes = (p) => p.requests.filter((r) => r.method === "POST" && r.path.startsWith("/v1/tasks")).map((r) => r.path.replace(/^\/v1\/tasks(\/[^/]+)?/, (_, id) => (id ? "" : "/tasks")).slice(1));
const last = (p) => [...p.tasks.values()].at(-1);
let runs = 1200;
const run = async (options, body) => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, ...options });
  try {
    // `cut`: the line breaks before a message gets through.
    await app.open(p.endpoint, async (url, init) => {
      if (p.cut && init?.method === "POST" && /\/messages$/.test(new URL(String(url)).pathname)) throw new TypeError("Failed to fetch");
      return p.fetch(url, init);
    });
    await body(p);
  } finally {
    await app.close();
  }
};
const images = () => until("images", () => view()?.capabilities?.images && $('[title^="Attach images"]:not(:disabled)'));
/** A chat that takes images: a new one, or one whose first turn is over. */
const chatIn = async (p, started) => {
  await app.newChat(started ? "Start" : undefined);
  if (started) await until("idle", () => view().state === "idle" && !view().outgoing);
  await images();
  p.requests.length = 0;
};
const sent = (p, count = 1) => until("sent", () => p.requests.filter((r) => r.method === "POST" && /^\/v1\/tasks(\/[^/]+\/messages)?$/.test(r.path)).length === count && !view().outgoing);

// ---- When it is attached ----

const UNFIT = [
  ["1 MiB and 1 byte", [file(MIB + 1)], 0, TOO_LARGE],
  ["2 MB", [file(2_000_000)], 0, TOO_LARGE],
  ["two of 0.6 MB", [file(600_000), file(600_000)], 1, TOO_LARGE],
  ["a ninth image", Array.from({ length: 9 }, () => file(1000)), 8, TOO_MANY],

  ["text in a .png", [file(1000, { head: [...Buffer.from("Hello")] })], 0, NO_IMAGE],
  ["an empty .png", [file(0)], 0, NO_IMAGE],
];
for (const started of [false, true])
  for (const [how, attach] of [["pasted", paste], ["picked", pick], ["dropped", drop]])
    for (const [what, files, fit, sentence] of UNFIT)
      test(`${what}, ${how} in a ${started ? "started" : "new"} task: not attached, said at once, and nothing is sent`, () =>
        run({}, async (p) => {
          await chatIn(p, started);
          await type("Look at this");
          await attach(...files);
          assert.equal(toast(), sentence);
          assert.equal(attached().length, fit);
          assert.equal(thumbs().length, fit);
          assert.equal(composer().value, "Look at this");
          assert.deepEqual(writes(p), []);
          // What fits goes out with the text.
          await enter();
          await sent(p);
          assert.equal(problem(), null);
          assert.deepEqual(writes(p), started ? [...Array(fit).fill("attachments"), "messages"] : ["tasks"]);
          assert.equal(last(p).attachments?.length ?? 0, fit);
        }));

test("a file that is no image by its type, chosen in the file dialog all the same", () =>
  run({}, async (p) => {
    await chatIn(p, false);
    await pick(new File([bytes(2_000_000, [1])], "notes.txt", { type: "text/plain" }), file(1000));
    assert.equal(toast(), NO_IMAGE);
    assert.equal(attached().length, 1, "the image beside it is attached");
  }));

// Pictures saved from a website often end in .png and are a JPEG or WebP: what they are is in their first bytes.
for (const started of [false, true])
  for (const [how, attach] of [["pasted", paste], ["picked", pick], ["dropped", drop]])
  test(`a JPEG and a WebP named .png, ${how} in a ${started ? "started" : "new"} task: attached as what they are, and the cloud takes them`, () =>
    run({}, async (p) => {
      await chatIn(p, started);
      await attach(file(1000, { head: HEADS["image/jpeg"] }), file(1000, { head: HEADS["image/webp"] }));
      assert.deepEqual([toast(), attached().length], [null, 2]);
      await enter();
      await sent(p);
      assert.equal(problem(), null);
      assert.deepEqual(last(p).attachments.map((a) => a.mimeType), ["image/jpeg", "image/webp"]);
    }));

test("a PNG without a type, as a drop can bring it: attached as a PNG", () =>
  run({}, async (p) => {
  await chatIn(p, false);
  await drop(file(1000, { type: "", name: "screen" }));
  assert.deepEqual([toast(), attached().length], [null, 1]);
  await enter();
  await sent(p);
  assert.deepEqual(last(p).attachments.map((a) => a.mimeType), ["image/png"]);
  }));

// ---- Dropped ----

test("several files dropped at once, the last no image: the images are attached, the other one is named, the text stays", () =>
  run({}, async (p) => {
  await chatIn(p, false);
  await type("Look");
  await drop(file(1000), file(1000, { type: "image/gif" }), new File(["Hello"], "notes.txt", { type: "text/plain" }));
  assert.equal(toast(), NO_IMAGE);
  assert.equal(attached().length, 2);
  assert.equal(thumbs().length, 2);
  assert.equal(composer().value, "Look");
  assert.deepEqual(writes(p), []);
  }));

test("text, an address, a link or HTML dropped in the text box: the browser puts it in, as before, and nothing is attached", () =>
  run({}, async (p) => {
  await chatIn(p, false);
  calls.length = 0;
  assert.deepEqual(await dropOn(composer(), { text: "Hello" }), { over: false, drop: false });
  for (const [kind, data] of FOREIGN) {
    assert.deepEqual(await dropOn(composer(), data), { over: false, drop: false }, `${kind}: left to the browser, which puts it in`);
    assert.equal(pointer, "copy", `${kind}: the browser's own pointer`);
  }
  await settle(10);
  assert.deepEqual([calls.length, attached().length, toast()], [0, 0, null]);
  }));

test("a file dropped anywhere beside the text box, or while no chat is open: the browser never opens it; nothing attached, nothing said, the images and text stay", () =>
  run({}, async (p) => {
  const stopped = { over: true, drop: true };
  const beside = async (where, target) => {
    assert.deepEqual(await dropOn(target, { files: [file(1000)] }), stopped, `${where}: the browser doesn't open it in place of the app`);
    assert.equal(pointer, "none", `${where}: the pointer says that nothing can be dropped there`);
    for (const [kind, data] of FOREIGN) {
      assert.deepEqual(await dropOn(target, data), stopped, `${where}: ${kind} isn't left to the browser either`);
      assert.equal(pointer, "none", `${where}: ${kind}, the pointer says that nothing can be dropped there`);
    }
  };
  assert.equal(composer(), null, "no chat is open");
  await beside("no chat open", doc.body);
  await chatIn(p, false);
  await paste(file(1000));
  await type("Hello");
  const ws = s().selectedWorkspace;
  calls.length = 0;
  await beside("beside the text box", $("main"));
  await beside("on the sidebar", $("aside"));
  await act(async () => actions.openHome());
  await until("Home", () => s().page === "home" && !composer());
  await beside("on Home", $("main"));
  await act(async () => actions.openAccount());
  await until("Account", () => s().page === "account");
  await beside("on Account", $("main"));
  await act(async () => actions.selectWorkspace(ws));
  await until("the chat again", () => composer());
  await settle(10);
  assert.deepEqual([calls.length, attached().length, toast(), composer().value], [0, 1, null, "Hello"]);
  assert.deepEqual(writes(p), []);
  }));

test("a link, text or HTML from another window on the chat box's buttons, on an attached picture or on a word of the page: the browser never opens it; nothing attached, the images and text stay", () =>
  run({}, async (p) => {
  await chatIn(p, false);
  await paste(file(1000));
  await type("Hello");
  calls.length = 0;
  const buttons = [...composer().parentElement.querySelectorAll("button")];
  assert.ok(buttons.length >= 2, "the box's buttons");
  const word = [...$("main").querySelectorAll("*")].flatMap((el) => [...el.childNodes]).find((n) => n.nodeType === 3 && n.textContent.trim() && !n.parentElement.closest("textarea"));
  assert.ok(word, "a word of the page");
  const places = [
    ["on an attached picture", thumbs()[0]],
    ["on a word of the page (a text node)", word],
    ...buttons.map((b) => [`on the box's button "${b.title || text(b)}"`, b]),
  ];
  for (const [kind, data] of FOREIGN)
    for (const [place, target] of places) {
      assert.deepEqual(await dropOn(target, data), { over: true, drop: true }, `${kind} ${place}: the browser doesn't open it in place of the app`);
      assert.equal(pointer, "none", `${kind} ${place}: the pointer says that nothing can be dropped there`);
    }
  await settle(10);
  assert.deepEqual([calls.length, attached().length, toast(), composer().value], [0, 1, null, "Hello"]);
  assert.deepEqual(writes(p), []);
  }));

test("fields outside the chat box: one that takes text gets a dropped link or text from the browser; a read-only or disabled one, a checkbox or a button input takes none, so the page stops it; a file is stopped on all of them", () =>
  run({}, async () => {
  const fields = doc.createElement("div");
  fields.innerHTML = [
    '<input data-k="a text field">', '<input type="search" data-k="a search field">', '<input type="url" data-k="an address field">', '<textarea data-k="a text area"></textarea>',
    '<div contenteditable="true" data-k="an editable block"><p><b>bold</b> words</p></div>',
    '<input readonly data-k="a read-only field">', '<input disabled data-k="a disabled field">', '<textarea readonly data-k="a read-only text area"></textarea>', '<textarea disabled data-k="a disabled text area"></textarea>',
    '<input type="checkbox" data-k="a checkbox">', '<input type="button" value="Go" data-k="a button input">', '<div contenteditable="false" data-k="a block that is not editable">words</div>',
  ].join("");
  doc.body.appendChild(fields);
  try {
    const at = (k) => fields.querySelector(`[data-k="${k}"]`);
    const bold = at("an editable block").querySelector("b");
    const takes = [...["a text field", "a search field", "an address field", "a text area"].map((k) => [k, at(k)]), ["a child inside an editable block", bold], ["a word in an editable block (a text node)", bold.firstChild]];
    const refuses = ["a read-only field", "a disabled field", "a read-only text area", "a disabled text area", "a checkbox", "a button input", "a block that is not editable"].map((k) => [k, at(k)]);
    for (const [kind, data] of FOREIGN) {
      for (const [place, target] of takes) {
        assert.deepEqual(await dropOn(target, data), { over: false, drop: false }, `${kind} on ${place}: left to the browser, which puts it in`);
        assert.equal(pointer, "copy", `${kind} on ${place}: the browser's own pointer`);
      }
      for (const [place, target] of refuses) {
        assert.deepEqual(await dropOn(target, data), { over: true, drop: true }, `${kind} on ${place}: the browser doesn't open it in place of the app`);
        assert.equal(pointer, "none", `${kind} on ${place}: nothing can be dropped there`);
      }
    }
    for (const [place, target] of [...takes, ...refuses]) {
      assert.deepEqual(await dropOn(target, { files: [file(1000)] }), { over: true, drop: true }, `a file on ${place}: stopped as before`);
      assert.equal(pointer, "none", `a file on ${place}: nothing can be dropped there`);
    }
  } finally {
    fields.remove();
  }
  }));

test("drags inside the app: words from the chat go into the text box as before; a place that takes a drag itself keeps its own pointer", () =>
  run({}, async (p) => {
  await chatIn(p, false);
  // Words selected in the chat and dragged into the text box: the browser lists them as text and HTML.
  const words = { types: ["text/plain", "text/html"], text: "Hello" };
  assert.deepEqual(await dropOn(composer(), words), { over: false, drop: false });
  assert.equal(pointer, "copy");
  // The app has no such place today (no `draggable`, `onDragStart` or `setData`; reordering uses the pointer); one that comes keeps working.
  const place = doc.createElement("div");
  place.addEventListener("dragover", (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
  });
  place.addEventListener("drop", (e) => e.preventDefault());
  doc.body.appendChild(place);
  try {
    for (const [kind, data] of [["words", words], ["a link", FOREIGN[0][1]], ["a file", { files: [file(1000)] }]]) {
      assert.deepEqual(await dropOn(place, data), { over: true, drop: true }, `${kind}: taken by the place`);
      assert.equal(pointer, "move", `${kind}: the place's own pointer`);
    }
  } finally {
    place.remove();
  }
  }));

// ---- Firefox: let go on a greyed-out control ----

// Firefox gives the page no real drag event whose target is a disabled control or lies inside one, a disabled fieldset
// included (nsGenericHTMLElement.cpp:2139-2201, HTMLButtonElement.cpp:209-214, EventDispatcher.cpp:1268-1290): no
// listener of the page runs, and the browser opens what was let go in place of the app. Events made by a script are
// exempt, so these tests play Firefox's part: the element the pointer hits (passing through what has
// `pointer-events: none`, by the page's own rules from styles.css), and no event for the page when that element is or
// lies in a disabled control.
// The selectors of the page's rules that let the pointer through. Looked up with `querySelectorAll`: happy-dom's `matches` and
// computed style keep their first answer when an attribute of an ancestor changes later.
const THROUGH = [...readFileSync(new URL("../styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^}]*)\}/g)]
  .filter(([, , body]) => /pointer-events:\s*none/.test(body))
  .map(([, selector]) => selector.trim());
const SEND = 'button[title="Send (Enter)"]';
/** `pointer-events` is inherited: nothing inside an element the pointer passes through stops it either. */
const passesThrough = (el) => {
  const all = new Set(THROUGH.flatMap((selector) => [...doc.querySelectorAll(selector)]));
  for (let e = el; e?.nodeType === 1; e = e.parentElement) if (all.has(e)) return true;
  return false;
};
/** What the pointer hits over `el`: `el`, or what lies below it if the pointer passes through (in this app its parent, the box around the button). */
const hit = (el) => {
  let e = el.nodeType === 1 ? el : el.parentElement;
  while (e && passesThrough(e)) e = e.parentElement;
  return e;
};
const drag = (name, data, related) => {
  const event = dragEvent(name, data);
  if (related !== undefined) Object.defineProperty(event, "relatedTarget", { value: related });
  return event;
};
/** Dragged in Firefox from another window, across the chat, and let go over `el`. Whether the page stopped the browser: if the page gets no event, it opens what was let go. */
const firefoxDrop = async (el, data) => {
  await act(async () => void chat().dispatchEvent(drag("dragenter", data, null)));
  const at = hit(el);
  if (at.closest(":disabled")) return { over: false, drop: false };
  return dropOn(at, data);
};

test("Firefox: a link, text or file let go on the greyed-out Send button of an empty box, or on its icon: the browser never opens it; a picture is attached", () =>
  run({}, async (p) => {
  await chatIn(p, false);
  const send = $(SEND);
  assert.ok(send?.disabled, "Send is grey in an empty box");
  for (const [where, el] of [["on Send", send], ["on Send's icon", send.firstElementChild]]) {
    for (const [kind, data] of FOREIGN) {
      assert.deepEqual(await firefoxDrop(el, data), { over: true, drop: true }, `${kind} ${where}: the browser doesn't open it in place of the app`);
      assert.equal(pointer, "none", `${kind} ${where}: nothing can be dropped there`);
    }
    calls.length = 0;
    assert.deepEqual(await firefoxDrop(el, { files: [file(1000)] }), { over: true, drop: true }, `a picture ${where}: the browser doesn't open it`);
    await looked([1]);
  }
  assert.equal(attached().length, 2, "the box took both pictures as if dropped on it");
  assert.equal(toast(), null);
  assert.deepEqual(writes(p), [], "nothing sent");
  }));

test("Firefox: a disabled field, a disabled fieldset and a button in it: a dropped link, text or file is stopped there too", () =>
  run({}, async (p) => {
  await chatIn(p, false);
  const box = doc.createElement("div");
  box.innerHTML = '<input disabled data-k="a disabled field"><textarea disabled data-k="a disabled text area"></textarea><fieldset disabled data-k="a disabled fieldset"><button data-k="a button in it">Go</button><span data-k="words in it">words</span></fieldset>';
  $("main").appendChild(box);
  try {
    for (const el of box.querySelectorAll("[data-k]")) {
      const place = el.dataset.k;
      for (const [kind, data] of [...FOREIGN, ["a file", { files: [file(1000)] }]]) {
        assert.deepEqual(await firefoxDrop(el, data), { over: true, drop: true }, `${kind} on ${place}: the browser doesn't open it in place of the app`);
        assert.equal(pointer, "none", `${kind} on ${place}: nothing can be dropped there`);
      }
    }
  } finally {
    box.remove();
  }
  }));

test("greyed-out controls let the pointer through only while something is dragged over the page: through nested elements until the drag is let go, ends, leaves the window, is cancelled, the tab is left or the mouse moves again; their hover text stays otherwise, and a click on them does nothing", () =>
  run({}, async (p) => {
  await chatIn(p, false);
  const send = $(SEND);
  const icon = send.firstElementChild;
  const link = FOREIGN[0][1];
  const grey = (why) => {
    assert.equal(passesThrough(send), false, `${why}: Send takes the pointer again, so its hover text shows`);
    assert.equal(send.title, "Send (Enter)");
  };
  const through = (why) => assert.deepEqual([passesThrough(send), passesThrough(icon), hit(send) === send.parentElement], [true, true, true], `${why}: the drag passes through Send to the box`);
  const fire = (target, event) => act(async () => void target.dispatchEvent(event));
  grey("before any drag");
  // Into the window over the chat, then over the box, the text box and back: the browser enters the new element before it leaves the old one.
  await fire(chat(), drag("dragenter", link, null));
  through("entered");
  await fire(composer(), drag("dragenter", link, chat()));
  await fire(chat(), drag("dragleave", link, composer()));
  through("from the chat into the text box");
  await fire(chat(), drag("dragenter", link, composer()));
  await fire(composer(), drag("dragleave", link, chat()));
  through("back into the chat");
  await fire(chat(), drag("dragover", link));
  through("over the chat");
  const ends = [
    ["let go", () => fire(chat(), drag("drop", link))],
    ["a drag that started on the page ended", () => fire(chat(), drag("dragend", link))],
    ["left the window, or cancelled with Escape (the browser leaves the element under the pointer, with nothing to go to)", () => fire(chat(), drag("dragleave", link, null))],
    ["the tab was left", async () => {
      Object.defineProperty(doc, "visibilityState", { configurable: true, get: () => "hidden" });
      try { await fire(doc, new win.Event("visibilitychange")); } finally { delete doc.visibilityState; }
    }],
    ["the window lost focus", () => fire(win, new win.Event("blur"))],
    ["the mouse moved again (no browser sends that during a drag)", () => fire(chat(), new win.Event("pointermove", { bubbles: true }))],
    ["the mouse moved again, older browser", () => fire(chat(), new win.MouseEvent("mousemove", { bubbles: true }))],
  ];
  for (const [why, end] of ends) {
    // Only a dragover reached the page (the drag came in straight over something that ate its dragenter).
    await fire(chat(), drag("dragover", link));
    through(`before "${why}"`);
    await end();
    grey(why);
  }
  await click(send);
  await settle(10);
  assert.deepEqual([send.disabled, writes(p)], [true, []], "a click on the greyed-out Send does nothing");
  }));

test("files dropped on a chat that takes no images: said once, nothing attached, the browser stopped", () =>
  run({ agents: [{ family: "claude", available: true, models: ["claude-cheap"], images: false }] }, async (p) => {
  await app.newChat();
  await until("no images", () => view()?.capabilities?.images === false && composer());
  calls.length = 0;
  assert.deepEqual(await dropOn(composer(), { files: [file(1000), file(1000)] }), { over: true, drop: true });
  await settle(10);
  assert.equal(toast(), "Images are not supported by this cloud task.");
  assert.deepEqual([calls.length, attached().length], [0, 0]);
  assert.deepEqual(writes(p), []);
  }));

for (const started of [false, true])
  test(`exactly 1 MiB, alone and in 8 images, in a ${started ? "started" : "new"} task: the cloud takes it`, () =>
    run({}, async (p) => {
      await chatIn(p, started);
      await paste(file(MIB));
      await enter();
      await sent(p);
      assert.deepEqual([toast(), problem()], [null, null]);
      assert.deepEqual(last(p).attachments.map((a) => a.size), [MIB]);
      await until("idle", () => view().state === "idle");
      await images();
      await paste(...Array.from({ length: 8 }, () => file(MIB / 8)));
      await enter();
      await sent(p, 2);
      assert.deepEqual([toast(), problem()], [null, null]);
      assert.equal(last(p).attachments.length, 9);
    }));

test("all four kinds of images, and the room of one that is removed again", () =>
  run({}, async (p) => {
    await chatIn(p, false);
    await paste(...Object.keys(HEADS).map((type) => file(250_000, { type })));
    assert.deepEqual([toast(), attached().length], [null, 4]);
    await paste(file(100_000));
    assert.deepEqual([toast(), attached().length], [TOO_LARGE, 4]);
    await click(composer().parentElement.querySelector('[title="Remove"]'));
    await paste(file(100_000));
    assert.equal(attached().length, 4);
    await enter();
    await sent(p);
    assert.equal(last(p).attachments.length, 4);
  }));

test("by keyboard: the sentence is announced, and the focus is in the text box", () =>
  run({}, async (p) => {
    await chatIn(p, false);
    $('[title^="Attach images"]').focus();
    await pick(file(2_000_000));
    assert.equal(text($('[role="alert"]')), TOO_LARGE);
    assert.equal(doc.activeElement, composer());
  }));

// ---- 32 in one task ----

test("a task that has 32 images takes no more, and says so before anything is sent", () =>
  run({}, async (p) => {
    await chatIn(p, true);
    last(p).attachments = Array.from({ length: 31 }, (_, i) => ({ id: `old-${i}`, size: 1 }));
    // A turn later the app has the task's new state.
    await app.send("Go on");
    await until("idle", () => view().state === "idle" && !view().outgoing);
    p.requests.length = 0;
    await type("And these");
    await paste(file(1000), file(1000));
    assert.deepEqual([toast(), attached().length], [TASK_FULL, 1]);
    await enter();
    await sent(p);
    assert.equal(last(p).attachments.length, 32);
    await until("idle", () => view().state === "idle" && !view().outgoing);
    await act(async () => app.useStore.setState({ toast: null }));
    await paste(file(1000));
    assert.deepEqual([toast(), attached().length], [TASK_FULL, 0], "its own uploads count, too");
  }));

test("a message without a clear answer stays one when the task has no room for its image a second time", () =>
  run({}, async (p) => {
    await chatIn(p, true);
    last(p).attachments = Array.from({ length: 31 }, (_, i) => ({ id: `old-${i}`, size: 1 }));
    await app.send("Go on");
    await until("idle", () => view().state === "idle" && !view().outgoing);
    p.cut = true;
    await type("And this");
    await paste(file(1000));
    await enter();
    await until("unconfirmed", problem);
    assert.match(problem(), /^Not confirmed\./);
    // The app counts its first upload. It can't say from that whether the cloud has the message.
    await click(button("Try again", chat()));
    await until("answered", () => problem());
    assert.match(problem(), /^Not confirmed\./);
    assert.equal(last(p).attachments.length, 32, "nothing went up again");
  }));

test("a task whose images the app doesn't know of: the cloud's refusal stays what it was, with a new task as the way out", () =>
  run({}, async (p) => {
    await chatIn(p, true);
    last(p).attachments = Array.from({ length: 32 }, (_, i) => ({ id: `old-${i}`, size: 1 }));
    await type("And this");
    await paste(file(1000));
    assert.equal(attached().length, 1);
    await enter();
    await until("refused", problem);
    assert.match(problem(), /^Not sent\. This task can't take more images\. Remove them, or start a new task\./);
    assert.ok(button("Start a new task", chat()));
    assert.equal(button("Try again", chat()), undefined);
  }));

// ---- Images that are in a message already ----

test("a refused message put back beside another image: marked, not sent, and it goes out once one is removed", () =>
  run({}, async (p) => {
    await chatIn(p, true);
    p.capacity.refuse = { status: 429, code: "concurrency_limit", message: "internal", details: {} };
    await type("First");
    await paste(file(600_000));
    await enter();
    await until("refused", problem);
    await type("Second");
    await paste(file(600_000));
    assert.equal(attached().length, 1, "each of them fits alone");
    p.capacity.refuse = undefined;
    await click(button("Edit", chat()));
    p.requests.length = 0;
    assert.equal(composer().value, "First\n\nSecond");
    assert.equal(attached().length, 2, "nothing is dropped");
    assert.equal(text($("[data-image-problem]")), NO_ROOM);
    assert.equal($("[data-image-problem]").getAttribute("role"), "alert");
    // Which one, and how to be rid of it, without a mouse.
    const marked = doc.querySelectorAll("[data-over]");
    assert.equal(marked.length, 1);
    const remove = marked[0].querySelector('[title="Remove"]');
    assert.doesNotMatch(remove.className, /(^| )hidden( |$)/);
    assert.equal($('[title="Send (Enter)"]').disabled, true);
    await enter();
    await settle(30);
    assert.deepEqual(writes(p), []);
    assert.equal(composer().value, "First\n\nSecond");
    await click(remove);
    assert.equal($("[data-image-problem]"), null);
    await enter();
    await sent(p);
    assert.deepEqual(writes(p), ["attachments", "messages"]);
  }));

test("more than 8 images after a message was put back", () =>
  run({}, async (p) => {
    await chatIn(p, true);
    await paste(...Array.from({ length: 6 }, () => file(1000)));
    const six = attached();
    await act(async () => actions.setAttachments(sessionId(), []));
    await paste(...Array.from({ length: 4 }, () => file(1000)));
    await act(async () => actions.setAttachments(sessionId(), [...six, ...attached()]));
    assert.equal(text($("[data-image-problem]")), OVER_COUNT);
    assert.equal(doc.querySelectorAll("[data-over]").length, 2);
    assert.equal($('[title="Send (Enter)"]').disabled, true);
  }));

for (const started of [false, true])
  test(`a message with too much in it that is sent all the same, in a ${started ? "started" : "new"} task: refused before the first upload, with text and images`, () =>
    run({}, async (p) => {
      await chatIn(p, started);
      const stored = [];
      for (let i = 0; i < 2; i++) stored.push(await api.saveAttachment("image/png", bytes(600_000).toString("base64")));
      await act(() => actions.send(sessionId(), "Both", stored));
      assert.match(problem(), new RegExp(`^Not sent\\. ${NO_ROOM}`));
      assert.equal(button("Try again", chat()), undefined, "it could never be sent like this");
      assert.deepEqual(writes(p), []);
      await click(button("Edit", chat()));
      assert.equal(composer().value, "Both");
      assert.deepEqual(attached(), stored);
      assert.equal(text($("[data-image-problem]")), NO_ROOM);
    }));

// ---- What the cloud says ----

for (const started of [false, true])
  test(`a refusal because of the images is never said as one that another try can change, in a ${started ? "started" : "new"} task`, () =>
    run({}, async (p) => {
      await chatIn(p, started);
      // Without images they are about the text, as before.
      const TEXT = { validation_error: "Suneiro Cloud didn't take this message. Try again.", body_too_large: "This message is too long. Shorten it, then send it." };
      for (const code of ["validation_error", "body_too_large", "attachment_too_large"])
        for (const image of code in TEXT ? [true, false] : [true]) {
          p.capacity.refuse = { status: 400, code, message: "internal" };
          await type("Look");
          if (image) await paste(file(1000));
          await enter();
          await until("refused", problem);
          assert.ok(problem().startsWith(`Not sent. ${image ? "An image is too large. Remove it, or attach a smaller one." : TEXT[code]}`), `${code}: ${problem()}`);
          assert.equal(!button("Try again", chat()), image, code);
          await click(button("Edit", chat()));
          assert.deepEqual([composer().value, attached().length], ["Look", image ? 1 : 0]);
          await act(async () => actions.setAttachments(sessionId(), []));
        }
    }));

test("the fake cloud refuses what the real one does", async () => {
  const p = fake.fakePhantom({});
  const post = async (path, body) => {
    const response = await p.fetch(`${p.endpoint}/v1/tasks${path}`, { method: "POST", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify(body) });
    const answer = await response.json();
    return response.ok ? answer : `${response.status} ${answer.error.code}`;
  };
  const image = (size, head) => ({ name: "image-1.png", mimeType: "image/png", data: bytes(size, head).toString("base64") });
  const create = (...attachments) => post("", { source: { repositoryId: fake.FAKE_REPO.id, revision: fake.REVISION }, agent: { family: "claude" }, prompt: "Look", attachments });
  assert.equal(await create(image(MIB + 3)), "400 validation_error");
  assert.equal(await create(image(2_000_000)), "413 body_too_large");
  assert.equal(await create(image(600_000), image(600_000)), "413 attachment_too_large");
  assert.equal(await create(image(100, HEADS["image/jpeg"])), "400 invalid_image");
  const { task } = await create(image(MIB));
  const upload = (...args) => post(`/${task.id}/attachments`, image(...args));
  assert.equal(await upload(MIB + 1_000), "400 validation_error");
  assert.equal(await upload(2_000_000), "413 body_too_large");
  const ids = [];
  for (let i = 0; i < 31; i++) ids.push((await upload(600_000)).attachment.id);
  assert.equal(await upload(100), "429 attachment_limit");
  const message = (attachmentIds) => post(`/${task.id}/messages`, { prompt: "Look", attachmentIds });
  assert.equal(await message(ids.slice(0, 9)), "400 invalid_attachments");
  assert.equal(await message(ids.slice(0, 2)), "413 attachment_too_large");
});
