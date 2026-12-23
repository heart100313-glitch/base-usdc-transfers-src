/**
 * Offline tests for base-usdc-transfers (no network; fetch injected per test).
 * Run: node --test worker/base-usdc-transfers/test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { CONFIG, isValidAddress, parseLimit, decimalsFor, summarizeTransfers, fetchHandler } from "./index.js";

function req(path, method = "GET") {
  return new Request("https://base-usdc-transfers.example" + path, { method });
}

test("isValidAddress accepts 0x + 40 hex", () => {
  assert.equal(isValidAddress("0x" + "ab".repeat(20)), true);
  assert.equal(isValidAddress("0x0000000000000000000000000000000000000000"), true);
  assert.equal(isValidAddress("0xdeadbeef"), false);
  assert.equal(isValidAddress("0x" + "z".repeat(40)), false);
  assert.equal(isValidAddress(null), false);
});

test("parseLimit caps at 50, rejects non-integer", () => {
  assert.equal(parseLimit(null), CONFIG.defaultLimit);
  assert.equal(parseLimit(""), CONFIG.defaultLimit);
  assert.equal(parseLimit("5"), 5);
  assert.equal(parseLimit("999"), CONFIG.maxLimit);
  assert.equal(parseLimit("-1"), null);
  assert.equal(parseLimit("2.5"), null);
});

test("decimalsFor: USDC=6, others null (no guessing)", () => {
  assert.equal(decimalsFor("USDC"), 6);
  assert.equal(decimalsFor("usdc"), 6);
  assert.equal(decimalsFor("DAI"), null);
  assert.equal(decimalsFor(null), null);
});

test("summarizeTransfers converts USDC to 6-dec units, passes others raw", () => {
  const items = [
    {
      block_number: 123,
      timestamp: "2026-12-01T00:00:00Z",
      token: { symbol: "USDC" },
      total: { value: "1500000" },
      from: { hash: "0xa" },
      to: { hash: "0xb" },
      direction: "outgoing",
    },
    {
      block_number: 124,
      timestamp: "2026-12-02T00:00:00Z",
      token: { symbol: "DAI" },
      total: { value: "999" },
      from: { hash: "0xc" },
      to: { hash: "0xd" },
      direction: "incoming",
    },
  ];
  const out = summarizeTransfers(items);
  assert.equal(out.length, 2);
  assert.equal(out[0].value, "1"); // 1500000 / 1e6
  assert.equal(out[0].decimals, 6);
  assert.equal(out[1].value, "999"); // raw
  assert.equal(out[1].decimals, null);
  assert.deepEqual(summarizeTransfers(undefined), []);
});

test("GET /version returns service + version", async () => {
  const res = await fetchHandler(req("/version"), {}, {});
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.version, CONFIG.version);
  assert.equal(body.service, "base-usdc-transfers");
});

test("GET /transfers without/invalid address -> 400, never hits upstream", async () => {
  const res1 = await fetchHandler(req("/transfers"), {}, {});
  assert.equal(res1.status, 400);
  assert.equal((await res1.json()).error, "missing address");
  const res2 = await fetchHandler(req("/transfers?address=0x123"), {}, {});
  assert.equal(res2.status, 400);
  assert.equal((await res2.json()).error, "invalid address");
});

test("GET /transfers proxies blockscout with UA and compact JSON", async () => {
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, ua: opts.headers["user-agent"] });
    return new Response(JSON.stringify([
      {
        block_number: 1,
        timestamp: "2026-12-01T00:00:00Z",
        token: { symbol: "USDC" },
        total: { value: "2500000" },
        from: { hash: "0xf" },
        to: { hash: "0xt" },
        direction: "incoming",
      },
    ]), { status: 200 });
  };
  const saved = globalThis.fetch;
  globalThis.fetch = fakeFetch;
  try {
    const res = await fetchHandler(req("/transfers?address=0x" + "1".repeat(40) + "&limit=7"), {}, {});
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.count, 1);
    assert.equal(body.transfers[0].value, "2");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].ua, CONFIG.userAgent);
    assert.match(calls[0].url, /base\.blockscout\.com\/api\/v2\/addresses\/0x1{40}\/token-transfers\?items_count=7$/);
  } finally {
    globalThis.fetch = saved;
  }
});

test("upstream 404 -> honest empty result, not an error", async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = async () => new Response("", { status: 404 });
  try {
    const res = await fetchHandler(req("/transfers?address=0x" + "2".repeat(40)), {}, {});
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.transfers.length, 0);
  } finally {
    globalThis.fetch = saved;
  }
});

test("upstream 429 -> 502 upstream-error, never ok:true", async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = async () => new Response("rate limited", { status: 429 });
  try {
    const res = await fetchHandler(req("/transfers?address=0x" + "3".repeat(40)), {}, {});
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error, "upstream-error");
  } finally {
    globalThis.fetch = saved;
  }
});

test("non-GET -> 405; unknown route -> 404 with routes list", async () => {
  const res = await fetchHandler(req("/version", "POST"), {}, {});
  assert.equal(res.status, 405);
  const res2 = await fetchHandler(req("/nope"), {}, {});
  assert.equal(res2.status, 404);
  assert.ok((await res2.json()).routes.includes("/transfers"));
});