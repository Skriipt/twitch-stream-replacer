import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { listing, player, pageJson, profileUrl, publicResponse, SECOND_VIDEO, VIDEO } from "../fixtures.js";
const STYLERZ = "UC6NBwF9A5P2ni8YRvVHgvsA";
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };
const originalFetch = globalThis.fetch;
const originalNow = Date.now;
afterEach(() => { globalThis.fetch = originalFetch; Date.now = originalNow; delete globalThis.chrome; });

async function worker() {
  const listeners = {};
  const tabs = new Map([[1, { url: "https://www.twitch.tv/creator" }], [2, { url: "https://www.twitch.tv/second" }]]);
  let rules = [];
  const local = {};
  const session = {};
  const storageArea = (values) => ({
    get: async (keys) => typeof keys === "string" ? { [keys]: values[keys] } : { ...keys, ...values },
    set: async (updates) => { Object.assign(values, updates); },
    remove: async (key) => { delete values[key]; },
  });
  globalThis.chrome = {
    storage: { local: storageArea(local), session: storageArea(session) },
    runtime: { id: "test-extension", onMessage: { addListener: (fn) => { listeners.message = fn; } } },
    tabs: { get: async (id) => tabs.get(id), sendMessage: async () => {},
      onUpdated: { addListener: (fn) => { listeners.updated = fn; } }, onRemoved: { addListener: (fn) => { listeners.removed = fn; } } },
    scripting: { executeScript: async ({ args }) => [{ frameId: 0, result: { state: "not-subscribed", twitchLogin: args[0] } }] },
    declarativeNetRequest: {
      getSessionRules: async () => rules,
      updateSessionRules: async ({ removeRuleIds, addRules }) => { rules = rules.filter((rule) => !removeRuleIds.includes(rule.id)).concat(addRules); },
    },
  };
  await import(`../../extension/background.js?test=${crypto.randomUUID()}`);
  const sender = (tabId = 1) => ({ id: "test-extension", frameId: 0, tab: { id: tabId }, url: tabs.get(tabId).url });
  const message = (fields, tabId = 1) => new Promise((resolve) => listeners.message(fields, sender(tabId), resolve));
  return { message, sender, listeners, tabs, local, session, rules: () => rules };
}

test("lookup is scoped to current tab login and profile-link set; force refresh bypasses cache", async () => {
  const app = await worker();
  let count = 0;
  globalThis.fetch = async (url) => {
    count += 1;
    return publicResponse(url, url.includes("/watch?") ? pageJson("ytInitialPlayerResponse", player()) : pageJson("ytInitialData", listing()));
  };
  const fields = { type: "LOOKUP", twitchLogin: "creator", youtubeLinks: [profileUrl] };
  assert.equal((await app.message({ ...fields, youtubeLinks: [] })).result.state, "unlinked");
  const replies = await Promise.all([app.message(fields), app.message(fields)]);
  assert.ok(replies.every((reply) => reply.result.videoId === VIDEO));
  await app.message(fields);
  assert.equal(count, 2);
  await app.message({ ...fields, force: true });
  assert.equal(count, 4);
  const mismatch = await app.message({ ...fields, twitchLogin: "other" });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error, /geändert/);
  assert.equal(count, 4);
});
test("a forced refresh supersedes cached live results, even if verification fails", async () => {
  const app = await worker();
  const fields = { type: "LOOKUP", twitchLogin: "creator", youtubeLinks: [profileUrl] };
  globalThis.fetch = async (url) => publicResponse(url, url.includes("/watch?") ? pageJson("ytInitialPlayerResponse", player()) : pageJson("ytInitialData", listing()));
  assert.equal((await app.message(fields)).result.state, "live");
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error("offline"); };
  const replies = await Promise.all([app.message({ ...fields, force: true }), app.message(fields)]);
  assert.equal(requests, 1, "concurrent lookups share the refresh");
  assert.ok(replies.every((reply) => !reply.ok), "no caller gets the superseded stream");
  globalThis.fetch = async (url) => publicResponse(url, pageJson("ytInitialData", listing(undefined, [])));
  assert.equal((await app.message(fields)).result.state, "offline");
});
test("ignores foreign senders and iframes", async () => {
  const app = await worker();
  for (const overrides of [{ id: "foreign" }, { frameId: 1 }, { url: "https://evil.test/creator" }]) {
    let called = false;
    assert.equal(app.listeners.message({ type: "LOOKUP" }, { ...app.sender(), ...overrides }, () => { called = true; }), undefined);
    assert.equal(called, false);
  }
});
test("suspension rechecks the top-level subscription even after a confirmed negative", async () => {
  const app = await worker();
  const request = { type: "SUBSCRIPTION", twitchLogin: "creator" };
  let state = "not-subscribed";
  let injection;
  chrome.scripting.executeScript = async (options) => {
    injection = options;
    return [{ frameId: 0, result: { state, twitchLogin: options.args[0] } }];
  };
  const reply = await app.message(request);
  assert.equal(reply.result.state, "not-subscribed");
  assert.equal(typeof reply.result.checkedAt, "number");
  assert.equal(injection.world, "MAIN");
  assert.deepEqual(injection.target, { tabId: 1, frameIds: [0] });
  for (const blocked of ["subscribed", "unknown", undefined, "unexpected"]) {
    state = blocked;
    injection = null;
    assert.equal((await app.message({ ...request, type: "SUSPEND" })).ok, false);
    assert.ok(injection, "each attempt must read the current player data");
    assert.equal(app.rules().length, 0, `no rule for ${state}`);
  }
});

test("failed, missing or mismatched script results cannot suspend playback", async () => {
  const app = await worker();
  for (const inject of [async () => { throw new Error("injection failed"); }, async () => [],
    async () => [{ frameId: 0, result: { state: "not-subscribed", twitchLogin: "second" } }]]) {
    chrome.scripting.executeScript = inject;
    assert.equal((await app.message({ type: "SUBSCRIPTION", twitchLogin: "creator" })).result.state, "unknown");
    assert.equal((await app.message({ type: "SUSPEND", twitchLogin: "creator" })).ok, false);
    assert.equal(app.rules().length, 0);
  }
});

test("navigation during detection cannot suspend the next channel", async () => {
  const app = await worker();
  chrome.scripting.executeScript = async () => {
    app.tabs.set(1, app.tabs.get(2));
    return [{ frameId: 0, result: { state: "not-subscribed", twitchLogin: "creator" } }];
  };
  const reply = await app.message({ type: "SUSPEND", twitchLogin: "creator" });
  assert.match(reply.error, /geändert/);
  assert.equal(app.rules().length, 0);
});

test("serializes per-tab video rules and resumes only the relevant tab even if detection fails", async () => {
  const app = await worker();
  const replies = await Promise.all([
    app.message({ type: "SUSPEND", twitchLogin: "creator" }),
    app.message({ type: "SUSPEND", twitchLogin: "second" }, 2),
  ]);
  assert.ok(replies.every((reply) => reply.ok));
  assert.equal(app.rules().length, 2);
  assert.notEqual(app.rules()[0].id, app.rules()[1].id);
  chrome.scripting.executeScript = async () => { throw new Error("injection failed"); };
  assert.equal((await app.message({ type: "RESUME" })).ok, true);
  assert.deepEqual(app.rules().map((rule) => rule.condition.tabIds), [[2]]);
  app.tabs.set(1, { url: "https://www.twitch.tv/elsewhere" });
  assert.match((await app.message({ type: "SUSPEND", twitchLogin: "creator" })).error, /geändert/);
});
test("tab reload clears suspension even on the same channel", async () => {
  const app = await worker();
  await app.message({ type: "SUSPEND", twitchLogin: "creator" });
  assert.equal(app.rules().length, 1);
  app.listeners.updated(1, { status: "loading" });
  await settle();
  assert.equal(app.rules().length, 0);
});

test("automatic suspension requires opt-in and respects per-tab Twitch overrides", async () => {
  const app = await worker();
  const automatic = { type: "SUSPEND", twitchLogin: "creator", automatic: true };
  assert.equal((await app.message(automatic)).result.state, "cancelled");
  assert.equal(app.rules().length, 0);
  Object.assign(app.local, { autoSwitchToYouTube: true, autoSwitchRevision: "first" });
  assert.equal((await app.message(automatic)).result.state, "suspended");
  await app.message({ type: "RESUME", twitchLogin: "creator", keepTwitch: true });
  assert.equal(app.rules().length, 0);
  assert.equal((await app.message(automatic)).result.state, "cancelled");
  assert.equal((await app.message({ ...automatic, twitchLogin: "second" }, 2)).result.state, "suspended");
  app.tabs.set(1, app.tabs.get(2));
  assert.equal((await app.message({ ...automatic, twitchLogin: "second" })).result.state, "suspended");
  await app.message({ type: "RESUME", twitchLogin: "second", keepTwitch: true });
  app.tabs.set(1, { url: "https://www.twitch.tv/creator" });
  assert.equal((await app.message({ type: "LOOKUP", twitchLogin: "creator" })).result.autoSwitchSuppressed, true);
  assert.equal((await app.message(automatic)).result.state, "cancelled", "other channels in this tab retain their overrides");
  app.tabs.set(2, app.tabs.get(1));
  assert.equal((await app.message(automatic, 2)).result.state, "suspended", "the other tab remains independent");
  app.local.autoSwitchRevision = "second";
  assert.equal((await app.message(automatic)).result.state, "suspended");
  app.local.autoSwitchToYouTube = false;
  await app.message({ type: "RESUME" });
  assert.equal((await app.message(automatic)).result.state, "cancelled");
  assert.equal((await app.message({ ...automatic, automatic: false })).result.state, "suspended", "manual playback still works");
  const returning = app.message({ type: "RESUME", twitchLogin: "creator", keepTwitch: true });
  await Promise.all([returning, app.listeners.removed(1)]);
  assert.equal(app.session["twitchOverride:1"], undefined);
  assert.deepEqual(app.rules().map((rule) => rule.condition.tabIds), [[2]]);
});

test("opening a configured channel prewarms the lookup before the page asks", async () => {
  const app = await worker();
  app.tabs.set(3, { url: "https://www.twitch.tv/stylerz" });
  let count = 0;
  globalThis.fetch = async (url) => {
    count += 1;
    return publicResponse(url, url.includes("/watch?") ? pageJson("ytInitialPlayerResponse", player(STYLERZ)) : pageJson("ytInitialData", listing(STYLERZ)));
  };
  app.listeners.updated(3, { status: "loading" }, app.tabs.get(3));
  await settle();
  assert.equal(count, 2);
  // Profile links found by the page must not miss the prewarmed result.
  const reply = await app.message({ type: "LOOKUP", twitchLogin: "stylerz", youtubeLinks: ["https://www.youtube.com/@STYLERZlive/streams"] }, 3);
  assert.equal(reply.result.state, "live");
  assert.equal(count, 2);
  app.listeners.updated(3, { url: "https://www.twitch.tv/directory" }, app.tabs.get(3));
  await settle();
  assert.equal(count, 2, "non-channel routes are never prewarmed");
});

test("profile links are remembered so the next visit prewarms an unconfigured channel", async () => {
  const app = await worker();
  let count = 0;
  globalThis.fetch = async (url) => {
    count += 1;
    return publicResponse(url, url.includes("/watch?") ? pageJson("ytInitialPlayerResponse", player()) : pageJson("ytInitialData", listing()));
  };
  app.listeners.updated(1, { status: "loading" }, app.tabs.get(1));
  await settle();
  assert.equal(count, 0, "nothing is known about this channel yet");
  await app.message({ type: "LOOKUP", twitchLogin: "creator", youtubeLinks: [profileUrl] });
  assert.equal(count, 2);
  await settle();
  assert.deepEqual(app.local.knownProfileLinks, { creator: [profileUrl] });
  const now = Date.now();
  Date.now = () => now + 100_000;
  app.listeners.updated(1, { url: "https://www.twitch.tv/creator" }, app.tabs.get(1));
  await settle();
  assert.equal(count, 4);
});

test("remembered profile links are capped", async () => {
  const app = await worker();
  globalThis.fetch = async (url) => publicResponse(url, url.includes("/watch?") ? pageJson("ytInitialPlayerResponse", player()) : pageJson("ytInitialData", listing()));
  for (let i = 0; i < 30; i++) {
    app.tabs.set(1, { url: `https://www.twitch.tv/creator${i}` });
    await app.message({ type: "LOOKUP", twitchLogin: `creator${i}`, youtubeLinks: [profileUrl] });
    await settle();
  }
  const logins = Object.keys(app.local.knownProfileLinks);
  assert.equal(logins.length, 25);
  assert.equal(logins.at(-1), "creator29");
  assert.equal(logins.includes("creator0"), false);
});

test("opening any Twitch page looks up favorites once per interval and skips channels without known links", async () => {
  const app = await worker();
  Object.assign(app.local, {
    favorites: ["stylerz", "creator", "nolinks", "Bad Login!", 7],
    knownProfileLinks: { creator: [profileUrl] },
  });
  const fetched = [];
  globalThis.fetch = async (url) => {
    fetched.push(url);
    const stylerz = url.includes("STYLERZlive") || url.includes(SECOND_VIDEO);
    return publicResponse(url, url.includes("/watch?")
      ? pageJson("ytInitialPlayerResponse", stylerz ? player(STYLERZ, SECOND_VIDEO) : player())
      : pageJson("ytInitialData", stylerz ? listing(STYLERZ, [SECOND_VIDEO]) : listing()));
  };
  app.tabs.set(4, { url: "https://www.twitch.tv/" });
  app.listeners.updated(4, { url: "https://www.twitch.tv/" }, app.tabs.get(4));
  await settle();
  assert.equal(fetched.length, 4, "two lookups of two requests each; nothing for the other entries");
  app.listeners.updated(4, { url: "https://www.twitch.tv/directory/following" }, app.tabs.get(4));
  await settle();
  assert.equal(fetched.length, 4, "no repeat within the interval");
  // The channel opened later finds the favorite's result in the cache.
  app.tabs.set(5, { url: "https://www.twitch.tv/stylerz" });
  const reply = await app.message({ type: "LOOKUP", twitchLogin: "stylerz", youtubeLinks: [] }, 5);
  assert.equal(reply.error, undefined);
  assert.equal(reply.result.state, "live");
  assert.equal(fetched.length, 4);
});

test("a live result stays valid for 90 seconds, a negative one for 30", async () => {
  const app = await worker();
  let live = true;
  let count = 0;
  globalThis.fetch = async (url) => {
    count += 1;
    return publicResponse(url, url.includes("/watch?") ? pageJson("ytInitialPlayerResponse", player()) : pageJson("ytInitialData", listing(undefined, live ? [VIDEO] : [])));
  };
  const fields = { type: "LOOKUP", twitchLogin: "creator", youtubeLinks: [profileUrl] };
  const now = Date.now();
  await app.message(fields);
  const after = count;
  Date.now = () => now + 80_000;
  await app.message(fields);
  assert.equal(count, after, "live result reused after 80s");
  Date.now = () => now + 100_000;
  live = false;
  assert.equal((await app.message(fields)).result.state, "offline");
  const offline = count;
  Date.now = () => now + 120_000;
  await app.message(fields);
  assert.equal(count, offline, "offline result reused after 20s");
  Date.now = () => now + 140_000;
  await app.message(fields);
  assert.ok(count > offline, "offline result refetched after 40s");
});
