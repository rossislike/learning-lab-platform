import test from "node:test";
import assert from "node:assert/strict";
import { createEndpointMemory } from "./endpointMemory.ts";

const HOUR = 3600_000;

function memoryStore(initial) {
  const data = new Map(initial ? [["llp.endpoints", initial]] : []);
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
    urls: () => JSON.parse(data.get("llp.endpoints") ?? "[]").map((entry) => entry.url),
  };
}

/** One page load: `cookies` are the hosts whose cookie works, shared by pages of the same browser. */
function page({ store = memoryStore(), storage = () => store, cookies = new Set(), up = () => true, now } = {}) {
  const calls = [];
  const retries = [];
  const logout = async (url) => {
    calls.push(url);
    if (!up(url)) return false;
    cookies.delete(url);
    return true;
  };
  const memory = createEndpointMemory({ storage, logout, now, schedule: (run) => retries.push(run) });
  const open = (...urls) => memory.whileOpening(urls, async () => urls.forEach((url) => cookies.add(url)));
  return { memory, open, calls, retries, cookies, store };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

function gate() {
  let open;
  const opened = new Promise((resolve) => (open = resolve));
  return { opened, open };
}

test("sign-out revokes every remembered host once, also after a reload", async () => {
  const first = page();
  await first.memory.setOwner("ada");
  await first.open("https://ws-a", "https://pv-a");
  await first.open("https://ws-a");
  assert.deepEqual(first.calls, []);
  const { calls, memory, cookies } = page({ store: first.store, cookies: first.cookies });
  await memory.setOwner(null);
  assert.deepEqual(calls.toSorted(), ["https://pv-a", "https://ws-a"]);
  assert.equal(cookies.size, 0);
  await memory.setOwner(null);
  assert.equal(calls.length, 2);
});

test("another account revokes the previous one's hosts and keeps its own", async () => {
  const { memory, open, calls, cookies } = page();
  await memory.setOwner("ada");
  await open("https://ws-a");
  await memory.setOwner("bob");
  await open("https://ws-b");
  await memory.setOwner("bob");
  assert.deepEqual(calls, ["https://ws-a"]);
  assert.deepEqual([...cookies], ["https://ws-b"]);
});

test("a stopped session's hosts are forgotten", async () => {
  const { memory, open, calls } = page();
  await memory.setOwner("ada");
  await open("https://ws-a", "https://ws-b");
  memory.forget(["https://ws-a"]);
  await memory.setOwner(null);
  assert.deepEqual(calls, ["https://ws-b"]);
});

test("signing out before the codes arrive stops the exchange", async () => {
  const { memory, cookies } = page();
  await memory.setOwner("ada");
  const codes = gate();
  const opening = memory.whileOpening(["https://ws-a"], async (isCurrent) => {
    await codes.opened;
    if (!isCurrent()) throw new Error("signed out");
    cookies.add("https://ws-a");
  });
  await memory.setOwner(null);
  codes.open();
  await assert.rejects(opening, /signed out/);
  assert.equal(cookies.size, 0);
  await assert.rejects(memory.whileOpening(["https://ws-a"], async () => assert.fail("opened")), /signed out/);
});

test("a cookie that arrives after the sign-out is revoked, by this page or by the next one", async () => {
  for (const pageSurvives of [true, false]) {
    const { memory, cookies, calls, store } = page();
    await memory.setOwner("ada");
    const exchange = gate();
    const opening = memory.whileOpening(["https://ws-a"], async () => {
      await exchange.opened;
      cookies.add("https://ws-a");
      if (!pageSurvives) await new Promise(() => {}); // the page is closed here
    });
    await memory.setOwner(null);
    assert.deepEqual(calls, ["https://ws-a"], "logged out before there was a cookie");
    exchange.open();
    if (pageSurvives) await opening;
    await settled();
    if (!pageSurvives) await page({ store, cookies }).memory.setOwner(null);
    assert.equal(cookies.size, 0);
    assert.equal(pageSurvives ? store.urls().length : 0, 0);
  }
});

test("a sign-out in another tab that overtakes the exchange does not lose the host", async () => {
  const tab = page();
  await tab.memory.setOwner("ada");
  const exchange = gate();
  const opening = tab.memory.whileOpening(["https://ws-a"], async () => {
    await exchange.opened;
    tab.cookies.add("https://ws-a");
  });
  await page({ store: tab.store, cookies: tab.cookies }).memory.setOwner(null);
  assert.deepEqual(tab.store.urls(), [], "the other tab forgot the host");
  exchange.open();
  await opening;
  await tab.memory.setOwner(null); // this tab hears of it last
  assert.equal(tab.cookies.size, 0);
});

test("an unconfirmed revocation stays remembered and is retried on the same page", async () => {
  let up = false;
  const { memory, open, calls, retries, cookies, store } = page({ up: () => up });
  await memory.setOwner("ada");
  await open("https://ws-a", "https://pv-a");
  await memory.setOwner(null);
  await memory.setOwner(null);
  assert.equal(retries.length, 1, "one retry at a time");
  assert.equal(store.urls().length, 2);
  up = true;
  retries.shift()();
  await settled();
  assert.equal(calls.length, 6);
  assert.equal(cookies.size, 0);
  assert.deepEqual(store.urls(), []);
  assert.equal(retries.length, 0);
});

test("hosts older than any session are dropped, also without accounts", async () => {
  let clock = 0;
  const { memory, open, calls, store } = page({ now: () => clock });
  await open("https://ws-a");
  clock = 25 * HOUR;
  await open("https://ws-b");
  assert.deepEqual(store.urls(), ["https://ws-b"]);
  clock = 50 * HOUR;
  await memory.setOwner(null);
  assert.deepEqual(calls, []);
});

test("corrupt storage is ignored; blocked or full storage falls back to this page's memory", async () => {
  for (const initial of ["{not json", '[1,null,{"url":2}]']) {
    const { memory, calls } = page({ store: memoryStore(initial) });
    await memory.setOwner(null);
    assert.deepEqual(calls, []);
  }
  const fail = (message) => () => {
    throw new Error(message);
  };
  for (const storage of [fail("SecurityError"), () => ({ ...memoryStore(), setItem: fail("full") })]) {
    const { memory, open, calls } = page({ storage });
    await memory.setOwner("ada");
    await open("https://ws-a");
    await memory.setOwner(null);
    assert.deepEqual(calls, ["https://ws-a"]);
  }
});

test("a page that nobody signed in on yet leaves the grants of other tabs alone", async () => {
  const tab = page();
  await tab.memory.setOwner("ada");
  await tab.open("https://ws-a");
  const reloaded = page({ store: tab.store, cookies: tab.cookies });
  await reloaded.memory.resume();
  assert.deepEqual(reloaded.calls, []);
  await reloaded.memory.setOwner("ada");
  assert.deepEqual(reloaded.calls, []);
  assert.deepEqual([...tab.cookies], ["https://ws-a"]);
});

test("a sign-out that could not be confirmed is finished by the next page, whoever signs in", async () => {
  for (const next of [undefined, "ada", "bob"]) {
    const first = page({ up: () => false });
    await first.memory.setOwner("ada");
    await first.open("https://ws-a");
    await first.memory.setOwner(null);
    assert.equal(first.cookies.size, 1, "the gateway was unreachable");
    const { memory, cookies, store } = page({ store: first.store, cookies: first.cookies });
    if (next) await memory.setOwner(next);
    else await memory.resume();
    assert.equal(cookies.size, 0);
    assert.deepEqual(store.urls(), []);
  }
});

test("a host opened again after the sign-out is not revoked by the leftover of the old grant", async () => {
  const first = page({ up: () => false });
  await first.memory.setOwner("ada");
  await first.open("https://ws-a");
  await first.memory.setOwner(null);
  const second = page({ store: first.store, cookies: first.cookies, up: () => false });
  await second.memory.setOwner("ada");
  await second.open("https://ws-a");
  const third = page({ store: first.store, cookies: first.cookies });
  await third.memory.resume();
  assert.deepEqual(third.calls, []);
});
