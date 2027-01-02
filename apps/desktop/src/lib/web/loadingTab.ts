import mark from "../../../public/suneiro-mark.svg?raw";
import type { PendingTab } from "../platform";

const STYLE = `
  body { margin: 0; min-height: 100dvh; box-sizing: border-box; padding: 24px; display: grid; place-content: center; justify-items: center; gap: 12px; text-align: center; font: 15px/1.5 system-ui, sans-serif; }
  svg { width: 56px; height: 56px; }
  h1 { margin: 8px 0 0; font-size: 20px; line-height: 1.3; font-weight: 600; text-wrap: balance; }
  p { margin: 0; max-width: 42ch; }
  i { width: 20px; height: 20px; box-sizing: border-box; border: 2px solid; border-right-color: transparent; border-radius: 50%; animation: turn 0.9s linear infinite; }
  @keyframes turn { to { transform: rotate(1turn); } }
  @media (prefers-reduced-motion: reduce) { i { animation-duration: 4s; } }
`;

/**
 * Opens a tab while the click still counts, so that no browser blocks it, and shows our own page there until the address is known.
 * null: the browser opened none. The page that comes later can't reach this one (no opener), and the tab has none of this tab's storage.
 */
export function openLoadingTab(title: string, text: string): PendingTab | null {
  let tab: Window | null = null;
  try {
    tab = window.open("", "_blank");
    if (!tab) return null;
    tab.opener = null;
    // A tab opened by a page starts with a copy of its sessionStorage: the sign-in and the unsent drafts stay here.
    tab.sessionStorage.clear();
  } catch {
    try {
      tab?.close();
    } catch {}
    return null;
  }
  const opened = tab;
  let message: HTMLElement | undefined;
  try {
    const doc = opened.document;
    const look = getComputedStyle(document.documentElement);
    const add = (parent: Element, name: string, words = "") => {
      const el = doc.createElement(name);
      el.textContent = words;
      return parent.appendChild(el);
    };
    doc.title = title;
    doc.documentElement.lang = "en";
    add(doc.head, "meta").setAttribute("content", "no-referrer");
    doc.head.lastElementChild!.setAttribute("name", "referrer");
    const view = add(doc.head, "meta");
    view.setAttribute("name", "viewport");
    view.setAttribute("content", "width=device-width, initial-scale=1");
    add(doc.head, "style", STYLE);
    doc.body.style.background = look.getPropertyValue("--bg");
    doc.body.style.color = look.getPropertyValue("--fg");
    const logo = add(doc.body, "span");
    logo.setAttribute("aria-hidden", "true");
    logo.innerHTML = mark.replace(' color="#20374e"', "");
    add(doc.body, "h1", title);
    message = add(doc.body, "p", text);
    message.setAttribute("role", "status");
    add(doc.body, "i").setAttribute("aria-hidden", "true");
  } catch {
    // Without its words the tab still goes where it should.
  }
  let gone = false;
  return {
    say(words) {
      if (!gone && !opened.closed && message) message.textContent = words;
    },
    go(url) {
      if (gone || opened.closed) return false;
      try {
        opened.location.replace(url);
      } catch {
        return false;
      }
      return (gone = true);
    },
    close() {
      if (gone) return;
      gone = true;
      opened.close();
    },
  };
}
