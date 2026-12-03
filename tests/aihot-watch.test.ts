// Failure modes: a poll without compression gets 406 from AIHOT and the script calls it an empty day; a 304 or a
// transport failure is turned into zero events and so looks like "nothing new"; a changed ETag is ignored and every
// poll re-sends the same items; an item's id is rebuilt from a URL that later changes, so one story is counted twice;
// title, summary or reason from AIHOT overflow the receipt limits or leak into subject, which must stay a safe token;
// the next page is followed past the cap and burns the 150 requests/hour budget; a 429 is retried at once instead
// of leaving Retry-After to the next cron tick; the CLI prints the fence wrong so the hub parses nothing; a retry
// of today's round finds the items it offered this morning already marked as sent, so a turn that failed on the
// model side comes back "nothing to do" and the day's news is never sent; or yesterday's offers are offered again.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collect, type Item, type Page } from "../examples/recipes/aihot-watch/collect.ts";

const item = (over: Partial<Item> = {}): Item => ({
  id: "bj8dya5hdcv3wsj0hpwysh9xe",
  title: "Addy Osmani：你的雄心才是 AI Agent 的真正瓶颈",
  summary: "作者用工厂换电动机的历史类比指出瓶颈已从构建转向转向验证。",
  source: { name: "X：Addy Osmani (@addyosmani)" },
  links: {
    aihot: "https://aihot.news/items/bj8dya5hdcv3wsj0hpwysh9xe",
    original: "https://x.com/addyosmani/status/2128026328871952420",
  },
  category: "opinion",
  selected: true,
  reason: "作者用工厂换电动机的历史类比。",
  ...over,
});

const page = (items: Item[], over: Partial<Page> = {}): Page => ({
  items,
  page: { count: items.length, hasMore: false, nextCursor: null },
  ...over,
});

type Call = { url: URL; headers: Record<string, string> };

// A fake AIHOT that records each request and answers from a script, so the test never touches the real site.
function fakeAihot(script: (call: Call, index: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const call = { url: new URL(input), headers: init?.headers as Record<string, string> };
    calls.push(call);
    return script(call, calls.length - 1);
  }) as typeof fetch;
  return { calls, fetcher };
}

test("collect sends compression and the documented user agent, or AIHOT answers 406", async () => {
  const { calls, fetcher } = fakeAihot(() => Response.json(page([])));
  await collect({ fetcher });
  assert.match(calls[0].headers["accept-encoding"], /gzip/);
  assert.equal(calls[0].headers["user-agent"], "aihot-api/2.0.0");
});

test("collect turns one page of items into events keyed by AIHOT's own id", async () => {
  const { fetcher } = fakeAihot(() => Response.json(page([item(), item({ id: "second", selected: false })])));
  const result = await collect({ fetcher });
  assert.deepEqual(
    result.events.map((e) => [e.id, e.type, e.subject, e.link]),
    [
      ["bj8dya5hdcv3wsj0hpwysh9xe", "aihot.item", "aihot", "https://aihot.news/items/bj8dya5hdcv3wsj0hpwysh9xe"],
      ["second", "aihot.item", "aihot", "https://aihot.news/items/bj8dya5hdcv3wsj0hpwysh9xe"],
    ],
  );
  assert.equal(result.events[0].summary, item().title);
  assert.match(result.events[0].detail ?? "", /^来源：X：Addy Osmani/);
  assert.equal(result.etag, null);
});

test("collect keeps the ETag and skips a 304 without parsing a body", async () => {
  const first = page([item()]);
  const { calls, fetcher } = fakeAihot((_c, i) =>
    i === 0
      ? new Response(JSON.stringify(first), { headers: { etag: 'W/"v1-items-abc"' } })
      : new Response(null, { status: 304 }),
  );
  const opened = await collect({ fetcher });
  assert.equal(opened.etag, 'W/"v1-items-abc"');
  assert.equal(opened.events.length, 1);
  const again = await collect({ fetcher, etag: opened.etag });
  assert.equal(calls[1].headers["if-none-match"], 'W/"v1-items-abc"');
  assert.deepEqual(again, { etag: 'W/"v1-items-abc"', events: [], unchanged: true, fetched: 0 });
});

test("collect follows nextCursor only as far as the cap and stops at the first id it already has", async () => {
  const { calls, fetcher } = fakeAihot((call) => {
    const n = Number(call.url.searchParams.get("cursor") ? 1 : 0);
    return Response.json(page([item({ id: `n${n}` })], { page: { count: 1, hasMore: true, nextCursor: `c${n + 1}` } }));
  });
  const fresh = await collect({ fetcher, pages: 2 });
  assert.equal(calls.length, 2);
  assert.equal(fresh.events.length, 2);
  assert.equal(fresh.fetched, 2);

  const { fetcher: again } = fakeAihot((call) => {
    const n = Number(call.url.searchParams.get("cursor") ? 1 : 0);
    const items = [item({ id: n === 0 ? "fresh" : "bj8dya5hdcv3wsj0hpwysh9xe" })];
    return Response.json(page(items, { page: { count: 1, hasMore: true, nextCursor: `c${n + 1}` } }));
  });
  // Page 0 holds a fresh item, page 1 starts with an id we already have: that page is the last one read.
  const overlap = await collect({ fetcher: again, known: new Set(["bj8dya5hdcv3wsj0hpwysh9xe"]), pages: 5 });
  assert.deepEqual(
    overlap.events.map((event) => event.id),
    ["fresh"],
  );
  assert.equal(overlap.fetched, 2);
  assert.equal(overlap.stoppedAtKnown, true);
});

test("collect fits third-party text into receipt limits and never puts it in subject", async () => {
  const { fetcher } = fakeAihot(() =>
    Response.json(
      page([
        item({
          title: `标`.repeat(500),
          summary: `摘`.repeat(300),
          reason: `理`.repeat(5000),
          source: { name: "../../etc/passwd; rm -rf /".repeat(10) },
        }),
      ]),
    ),
  );
  const [event] = (await collect({ fetcher })).events;
  assert.equal(event.id, item().id);
  assert.equal(event.subject, "aihot");
  assert.equal([...event.summary!].length, 200);
  assert.ok([...event.detail!].length <= 4000);
  assert.doesNotMatch(event.summary!, /passwd/);
});

test("collect drops items with no id or no link and never emits a malformed event", async () => {
  const { fetcher } = fakeAihot(() =>
    Response.json(
      page([item({ id: "" }), item({ links: { aihot: "", original: "" } }), item({ id: "ok", title: "" })]),
    ),
  );
  const result = await collect({ fetcher });
  assert.deepEqual(
    result.events.map((e) => e.id),
    ["ok"],
  );
  assert.equal(result.skipped, 2);
});

test("a 429 is reported with Retry-After and leaves events empty; nothing is retried inside one poll", async () => {
  const { calls, fetcher } = fakeAihot(
    () => new Response("slow down", { status: 429, headers: { "retry-after": "30" } }),
  );
  const result = await collect({ fetcher });
  assert.equal(calls.length, 1);
  assert.deepEqual(result, {
    etag: null,
    events: [],
    unchanged: false,
    fetched: 0,
    error: "AIHOT 限流，30 秒后再试",
    retryAfter: 30,
  });
});

test("a transport failure is an error, never a quiet empty poll", async () => {
  const fetcher = (async () => {
    throw new TypeError("network");
  }) as typeof fetch;
  const result = await collect({ fetcher });
  assert.equal(result.events.length, 0);
  assert.match(result.error ?? "", /network/);
  assert.equal(result.unchanged, false);
});

test("a non-JSON 200 is an error rather than an empty page", async () => {
  const { fetcher } = fakeAihot(() => new Response("<html>login</html>", { status: 200 }));
  const result = await collect({ fetcher });
  assert.match(result.error ?? "", /JSON/);
});

test("the CLI prints the receipt fence with events and exits 0 on a successful poll", async () => {
  const scratch = join(import.meta.dirname, "..", "examples", "recipes", "aihot-watch");
  const out = spawnSync(
    process.execPath,
    [join(scratch, "collect.ts"), "--self-test", join(scratch, "fixtures", "one-page.json")],
    { encoding: "utf8", env: { ...process.env, AGENT_AUTOLOOP_CONTEXT: "" } },
  );
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /```agent-autoloop\n\{"events":\[/);
  assert.match(out.stdout, /```$/m);
});

test("the CLI exits non-zero and prints the cause when AIHOT is unreachable", async () => {
  const scratch = join(import.meta.dirname, "..", "examples", "recipes", "aihot-watch");
  const stateDir = join(import.meta.dirname, "..", ".tmp-aihot-test");
  const out = spawnSync(
    process.execPath,
    [join(scratch, "collect.ts"), "--base-url", "http://127.0.0.1:9/", "--state-dir", stateDir],
    {
      encoding: "utf8",
    },
  );
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /AIHOT/);
});

const RECIPE = join(import.meta.dirname, "..", "examples", "recipes", "aihot-watch");
const execFileAsync = promisify(execFile);

// A local stand-in for AIHOT: serves one page and honours If-None-Match, so the CLI runs for real without the network.
async function fakeAihotSite(body: string) {
  const state = { etag: 'W/"v1-items-a"' };
  const server = createServer((request, response) => {
    if (request.headers["if-none-match"] === state.etag) {
      response.writeHead(304);
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json", etag: state.etag });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    change: () => {
      state.etag = `W/"v1-items-${Math.random()}"`;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// Async, so the stand-in site in this process can answer while the CLI runs.
async function runCli(site: string, dir: string) {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [join(RECIPE, "collect.ts"), "--base-url", site, "--state-dir", dir],
      { cwd: dir, encoding: "utf8" },
    );
    return { status: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code: number; stdout: string; stderr: string };
    return { status: failed.code, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}
const offered = (stdout: string) =>
  [...stdout.matchAll(/"id":"([^"]+)","type":"aihot\.item"/g)].map((match) => match[1]);

test("the CLI offers today's new items on every run of that day, and counts them as sent only from the next day", async () => {
  const site = await fakeAihotSite(JSON.stringify(page([item(), item({ id: "second" })])));
  const dir = mkdtempSync(join(tmpdir(), "aihot-cli-"));
  try {
    const statePath = join(dir, "aihot-state.json");
    const first = await runCli(site.url, dir);
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(offered(first.stdout), [item().id, "second"]);
    const today = JSON.parse(readFileSync(statePath, "utf8"));
    assert.deepEqual(today.known, []);
    assert.deepEqual(today.pending.ids, [item().id, "second"]);

    // Same day, content changed: the hub re-dispatched today's round after a failure, and the same items must come back.
    site.change();
    const retry = await runCli(site.url, dir);
    assert.deepEqual(offered(retry.stdout), [item().id, "second"]);
    assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")).known, []);

    // Next day: yesterday's offers are history now, so only what is new gets offered.
    site.change();
    const yesterday = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(
      new Date(Date.now() - 86_400_000),
    );
    writeFileSync(
      statePath,
      JSON.stringify({
        ...JSON.parse(readFileSync(statePath, "utf8")),
        pending: { date: yesterday, ids: [item().id, "second"] },
      }),
    );
    const nextDay = await runCli(site.url, dir);
    assert.deepEqual(offered(nextDay.stdout), []);
    const tomorrow = JSON.parse(readFileSync(statePath, "utf8"));
    assert.deepEqual([...tomorrow.known].sort(), ["second", item().id].sort());
    assert.equal(tomorrow.pending, undefined);
  } finally {
    await site.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failing poll leaves the state file alone, so a retry offers the same items", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(429, { "retry-after": "30" });
    response.end("slow down");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const dir = mkdtempSync(join(tmpdir(), "aihot-cli-"));
  try {
    const out = await runCli(`http://127.0.0.1:${port}`, dir);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /限流/);
    assert.equal(existsSync(join(dir, "aihot-state.json")), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
