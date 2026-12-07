import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const require = createRequire(import.meta.url);
const H = require("../hands-local.js");

const task = { id: "t1", start_url: "https://example.com/", domains: ["example.com"] };

function makeDeps(steps, calls = [], over = {}) {
  const queue = [...steps];
  const state = { badge: [], closed: [], banners: [] };
  const deps = {
    baseUrl: "https://api.test",
    running: new Map(),
    newAbort: () => new AbortController(),
    setBadge: (t) => state.badge.push(t),
    openTab: async () => 7,
    closeTab: async (id) => state.closed.push(id),
    getTab: async () => ({ url: "https://example.com/page" }),
    settle: async () => {},
    navigate: async () => {},
    executeScript: async (tabId, func, args) => {
      if (func.name === "pageBanner") state.banners.push(args[2]);
      if (func.name === "pageAction") return [{ result: { ok: true } }];
      if (func.name === "pageObserve") return [{ result: { url: "https://example.com/page", title: "t", text: "hi" } }];
      return [{ result: undefined }];
    },
    fetch: async (url, init = {}) => {
      calls.push({ url, init });
      if (url.endsWith("/local/next")) {
        const step = queue.shift();
        return { ok: true, json: async () => ({ step: step || { op: "close" } }) };
      }
      return { ok: true, json: async () => ({}) };
    },
    ...over,
  };
  return { deps, state };
}

test("chrome and firefox modules are identical", () => {
  assert.equal(
    readFileSync(new URL("../hands-local.js", import.meta.url), "utf8"),
    readFileSync(new URL("../../firefox-extension/hands-local.js", import.meta.url), "utf8"),
  );
});

test("read task: only alterlab hands endpoints are called and no session data is sent", async () => {
  const calls = [];
  const { deps, state } = makeDeps(
    [{ op: "act", step_id: "s1", actions: [{ type: "scroll_into_view", selector: "#a" }] }, { op: "observe", step_id: "s2" }],
    calls,
  );
  await H.runTask(deps, task);
  assert.ok(calls.length >= 3);
  for (const c of calls) {
    assert.ok(c.url.startsWith("https://api.test/api/v1/hands/tasks/t1/local/"), c.url);
    const body = String(c.init.body || "").toLowerCase();
    assert.ok(!/cookie|storage_state|localstorage|set-cookie/.test(body), body);
  }
  assert.deepEqual(state.badge, ["AI", ""]);
  assert.deepEqual(state.closed, [7]);
  assert.equal(deps.running.size, 0);
});

test("banner with stop is shown while running and wired to the stop message", async () => {
  const { deps, state } = makeDeps([{ op: "act", step_id: "s1", actions: [{ type: "wait", milliseconds: 1 }] }]);
  await H.runTask(deps, task);
  assert.ok(state.banners.includes(true));
  assert.equal(H.STOP_MESSAGE, "alterlab-hands-local-stop");
  const src = readFileSync(new URL("../hands-local.js", import.meta.url), "utf8");
  assert.match(src, /sendMessage\(\{ type: stopMessage, taskId \}\)/);
});

test("navigate outside the task domain set is refused", async () => {
  const { deps } = makeDeps([]);
  const ctx = { task, tabId: 7, stopped: false };
  const out = await H.runAction(deps, ctx, { type: "navigate", url: "https://evil.test/" });
  assert.equal(out.error, "domain_not_allowed");
});

test("vault-backed actions are unsupported locally", async () => {
  const { deps } = makeDeps([]);
  const out = await H.runAction(deps, { task, tabId: 7 }, { type: "fill_secret", selector: "#p", secret: "X" });
  assert.equal(out.error, "unsupported_in_local_mode");
});

test("stop aborts the in-flight poll instantly, closes the tab and tells the API", async () => {
  const calls = [];
  let aborted = false;
  const { deps, state } = makeDeps([], calls, {
    newAbort: () => {
      const ac = new AbortController();
      ac.signal.addEventListener("abort", () => (aborted = true));
      return ac;
    },
  });
  const origFetch = deps.fetch;
  deps.fetch = (url, init = {}) => {
    if (url.endsWith("/local/next")) {
      calls.push({ url, init });
      return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    return origFetch(url, init);
  };
  const run = H.runTask(deps, task);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await H.stopTask(deps, "t1"), true);
  await run;
  assert.ok(aborted);
  assert.deepEqual(state.closed, [7]);
  assert.ok(calls.some((c) => c.url.endsWith("/local/stop") && c.init.method === "POST"));
  assert.equal(deps.running.size, 0);
});

test("discover reports runTask failure and sends key header", async () => {
  const calls = [];
  const errors = [];
  const { deps } = makeDeps([], calls, {
    headers: async () => ({ "X-API-Key": "k123" }),
    onError: (t, err) => errors.push(err.message),
    openTab: async () => {
      throw new Error("Cannot access contents of the page");
    },
  });
  const origFetch = deps.fetch;
  deps.fetch = async (url, init = {}) => {
    if (url.endsWith("/local/tasks")) {
      calls.push({ url, init });
      return { ok: true, json: async () => [task] };
    }
    return origFetch(url, init);
  };
  await H.discover(deps);
  await new Promise((r) => setTimeout(r, 20));
  const fail = calls.find((c) => c.url.endsWith("/tasks/t1/local/fail"));
  assert.ok(fail, "failure must be reported");
  assert.deepEqual(JSON.parse(fail.init.body), { failure_reason: "local_run_error" });
  assert.deepEqual(errors, ["Cannot access contents of the page"]);
  assert.ok(calls.length >= 2);
  for (const c of calls) assert.equal(c.init.headers["X-API-Key"], "k123", c.url);
  assert.equal(deps.running.size, 0);
});

test("unpermitted site: denial fails the task fast and never opens a tab", async () => {
  const calls = [];
  let opened = false;
  let asked = null;
  const { deps } = makeDeps([], calls, {
    hasPermission: async () => false,
    requestPermission: async (t, origins) => {
      asked = origins;
      return "denied";
    },
    openTab: async () => {
      opened = true;
      return 7;
    },
  });
  const started = Date.now();
  await H.runTask(deps, task);
  assert.ok(Date.now() - started < 5000);
  assert.equal(opened, false);
  assert.ok(asked.includes("https://example.com/*") && asked.includes("https://*.example.com/*"));
  const fail = calls.find((c) => c.url.endsWith("/local/fail"));
  assert.deepEqual(JSON.parse(fail.init.body), { failure_reason: "local_permission_denied" });
  assert.equal(deps.running.size, 0);
});

test("unpermitted site: no answer reports permission_required; granted runs the task", async () => {
  const calls = [];
  const { deps } = makeDeps([], calls, { hasPermission: async () => false, requestPermission: async () => "timeout" });
  await H.runTask(deps, task);
  const fail = calls.find((c) => c.url.endsWith("/local/fail"));
  assert.deepEqual(JSON.parse(fail.init.body), { failure_reason: "permission_required" });

  const calls2 = [];
  const { deps: d2, state } = makeDeps([], calls2, { hasPermission: async () => false, requestPermission: async () => "granted" });
  await H.runTask(d2, task);
  assert.ok(!calls2.some((c) => c.url.endsWith("/local/fail")));
  assert.deepEqual(state.closed, [7]);
});

test("discover reports 401 as signed out and runs nothing", async () => {
  let signedOut = 0;
  const { deps } = makeDeps([], [], { fetch: async () => ({ ok: false, status: 401 }), onUnauthorized: () => signedOut++ });
  assert.deepEqual(await H.discover(deps), []);
  assert.equal(signedOut, 1);
});

test("bodiless requests carry no Content-Type", async () => {
  const calls = [];
  const { deps } = makeDeps([], calls, {
    headers: async () => ({ "X-API-Key": "k" }),
    fetch: async (url, init = {}) => { calls.push({ url, init }); return { ok: true, json: async () => [] }; },
  });
  await H.discover(deps);
  assert.equal(calls[0].init.headers["Content-Type"], undefined);
  assert.equal(calls[0].init.headers["X-API-Key"], "k");
  await H.stopTask(Object.assign(deps, { running: new Map([["t1", { task, tabId: 1 }]]) }), "t1");
  const post = calls.find((c) => c.url.endsWith("/local/stop"));
  assert.equal(post.init.headers["Content-Type"], undefined);
});
