import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { THEME_KEY, chooseTheme, currentTheme, resolveTheme, subscribe } from "./theme.ts";

const html = await readFile(new URL("../../index.html", import.meta.url), "utf8");
const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];

/** The theme the script in index.html sets before the first paint. */
function firstPaint(localStorage, systemPrefersDark) {
  const dataset = {};
  runInNewContext(script, {
    localStorage,
    matchMedia: () => ({ matches: systemPrefersDark }),
    document: { documentElement: { dataset } },
  });
  return dataset.theme;
}

const stored = (choice) => ({ getItem: (key) => (key === THEME_KEY ? choice : null) });

for (const [choice, systemPrefersDark, expected] of [
  [null, false, "light"],
  [null, true, "dark"],
  ["dark", false, "dark"],
  ["light", true, "light"],
  ["unknown", true, "dark"],
]) {
  test(`choice ${choice} on a ${systemPrefersDark ? "dark" : "light"} system is ${expected}, from the first paint`, () => {
    assert.equal(resolveTheme(choice, systemPrefersDark), expected);
    assert.equal(firstPaint(stored(choice), systemPrefersDark), expected);
  });
}

test("the first paint follows the system when the browser refuses storage", () => {
  const refused = { getItem: () => { throw new Error("denied"); } };
  assert.equal(firstPaint(refused, true), "dark");
  assert.equal(firstPaint(refused, false), "light");
});

test("the page colour before app.css loads is the one app.css sets", async () => {
  const css = await readFile(new URL("../app.css", import.meta.url), "utf8");
  const [light, dark] = [...css.matchAll(/--bg: (#\w+);/g)].map((match) => match[1]);
  assert.match(html, new RegExp(`html \\{ background: ${light}; color-scheme: light; \\}`));
  assert.match(html, new RegExp(`html\\[data-theme="dark"\\] \\{ background: ${dark}; color-scheme: dark; \\}`));
});

/** Runs `body` in a fake browser on a light system. */
function inBrowser(localStorage, body) {
  const system = Object.assign(new EventTarget(), { matches: false });
  const window = Object.assign(new EventTarget(), { matchMedia: () => system });
  Object.defineProperty(globalThis, "localStorage", { value: localStorage, configurable: true });
  globalThis.window = window;
  try {
    body({ system, window });
  } finally {
    delete globalThis.window;
    delete globalThis.localStorage;
  }
}

test("a choice is stored, and lasts for this page when the browser refuses storage", () => {
  const refuse = () => { throw new Error("denied"); };
  inBrowser({ getItem: refuse, setItem: refuse }, () => {
    assert.equal(currentTheme(), "light");
    chooseTheme("dark");
    assert.equal(currentTheme(), "dark");
  });
  const values = new Map();
  inBrowser({ getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) }, () => {
    chooseTheme("light");
    assert.equal(values.get(THEME_KEY), "light");
    values.set(THEME_KEY, "dark");
    assert.equal(currentTheme(), "dark", "a stored choice replaces the unsaved one");
  });
});

test("the page hears of a choice here or in another tab and of a system change, until it unsubscribes", () => {
  inBrowser({ getItem: () => null, setItem: () => {} }, ({ system, window }) => {
    let calls = 0;
    const changeAll = () => {
      chooseTheme("dark");
      system.dispatchEvent(new Event("change"));
      window.dispatchEvent(new Event("storage"));
    };
    const unsubscribe = subscribe(() => { calls += 1; });
    changeAll();
    assert.equal(calls, 3);
    unsubscribe();
    changeAll();
    assert.equal(calls, 3);
  });
});
