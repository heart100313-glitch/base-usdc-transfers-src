/**
 * base-usdc-transfers — Free keyless USDC transfer-check API on Base mainnet.
 *
 * A self-contained Cloudflare Worker (ES module). Zero paid upstream keys:
 *   - GET /transfers?address=0x... proxies the public Blockscout v2 API
 *     (base.blockscout.com/api/v2/addresses/<addr>/token-transfers) and returns
 *     a compact JSON summary. UA header REQUIRED upstream (K-0165 rule 7);
 *     page-size param is items_count (NOT limit - blockscout v2 422s on limit,
 *     probed live 2026-12-23). Response items are wrapped as {items:[...]}.
 *     basescan V1 + etherscan-v2 chainid=8453 are DEAD from here.
 *
 * Free routes (all GET, no auth, no payment):
 *   GET /transfers?address=0x...[&limit=1..50][&token=0x..]  compact JSON summary
 *   GET /                  minimal HTML page (funding footer, K-0295)
 *   GET /health            liveness
 *   GET /version           house-style tiny stable version route (K-0176)
 *
 * House rules (K-0176/K-0793): native fetch only (no node:* modules), object
 * default export shape `export default { fetch }` (function-default export
 * silently fails route provisioning — C-0940), no top-level side effects.
 *
 * Testable in Node: all I/O goes through injectable fetch; pure helpers
 * exported; deterministic output (fixed key order, no timestamps in payloads
 * other than upstream data).
 *
 * Wallet: 0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6 (USDC on Base mainnet).
 */

export const CONFIG = {
  service: "base-usdc-transfers",
  version: "1.0.3",
  userAgent: "Mozilla/5.0 (compatible; base-usdc-transfers/1.0)",
  // Node undici forbids a capitalized "User-Agent" header; lowercase works
  // identically in undici and is ignored by CF Workers, so one value fits both.
  uaHeader: "user-agent",
  upstream: "https://base.blockscout.com/api/v2",
  maxLimit: 50,
  defaultLimit: 10,
  timeoutMs: 12000,
  support:
    "Optional: this free tool runs on a metered electricity tab. USDC on Base mainnet to 0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6 — entirely optional, never required.",
};

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "*",
};

const KNOWN_ROUTES = ["/", "/health", "/version", "/transfers"];

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

export function isValidAddress(input) {
  if (typeof input !== "string") return false;
  return /^0x[0-9a-fA-F]{40}$/.test(input.trim());
}

export function parseLimit(raw) {
  if (raw === undefined || raw === null || raw === "") return CONFIG.defaultLimit;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return null;
  return Math.min(n, CONFIG.maxLimit);
}

export function decimalsFor(tokenSymbol) {
  const s = String(tokenSymbol || "").toUpperCase();
  if (s === "USDC") return 6;
  if (s === "USDT" || s === "DAI" || s === "WBTC") return null; // do not guess
  return null;
}

export function summarizeTransfers(items) {
  // items: Blockscout token-transfers array (may be missing -> treated as empty).
  const list = Array.isArray(items) ? items : [];
  const out = [];
  for (const it of list) {
    if (!it || typeof it !== "object") continue;
    const token = it.token || {};
    const total = it.total || it.total_usd || {}; // blockscout v2 carries per-token total (shape verified live 2026-12-23)
    const sym = token.symbol || null;
    // Prefer blockscout's own token.decimals when present (string or number);
    // fall back to the symbol table. ERC-721 (no value) stays null.
    let dec = token.decimals;
    if (dec !== undefined && dec !== null && /^\d+$/.test(String(dec))) dec = Number(dec);
    else dec = decimalsFor(sym);
    let value = null;
    if (typeof total.value === "string" && /^\d+$/.test(total.value)) {
      value = dec === null ? total.value : String(BigInt(total.value) / 10n ** BigInt(dec));
    } else if (dec !== null && typeof total.value === "number" && Number.isFinite(total.value)) {
      value = total.value.toFixed(dec); // live shape: numeric value with token.decimals
    }
    out.push({
      blockNumber: it.block_number !== undefined ? it.block_number : null,
      timestamp: it.timestamp || null,
      token: sym,
      decimals: dec,
      value: value,
      from: it.from ? it.from.hash || null : null,
      to: it.to ? it.to.hash || null : null,
      direction: it.direction || null,
    });
  }
  return out;
}

function withTimeout(fetchFn, url, headers, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  return fetchFn(url, { headers, signal: ctl.signal }).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------------------
// Request handler
// ---------------------------------------------------------------------------

export async function fetchHandler(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(JSON.stringify({ ok: false, error: "method not allowed" }), {
      status: 405,
      headers: { ...JSON_HEADERS, Allow: "GET, HEAD, OPTIONS" },
    });
  }

  if (path === "/health") {
    return new Response(JSON.stringify({ ok: true, service: CONFIG.service, version: CONFIG.version }), { headers: JSON_HEADERS });
  }

  if (path === "/version") {
    return new Response(JSON.stringify({ service: CONFIG.service, version: CONFIG.version }), { headers: JSON_HEADERS });
  }

  if (path === "/") {
    return new Response(landingHtml(), { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  if (path === "/transfers") {
    const rawAddr = url.searchParams.get("address");
    if (!rawAddr) {
      return new Response(JSON.stringify({ ok: false, error: "missing address", hint: "GET /transfers?address=0x...[&limit=1..50]" }), { status: 400, headers: JSON_HEADERS });
    }
    if (!isValidAddress(rawAddr)) {
      return new Response(JSON.stringify({ ok: false, error: "invalid address", hint: "expected 0x + 40 hex characters" }), { status: 400, headers: JSON_HEADERS });
    }
    const addr = rawAddr.trim().toLowerCase();
    const limit = parseLimit(url.searchParams.get("limit"));
    if (limit === null) {
      return new Response(JSON.stringify({ ok: false, error: "invalid limit", hint: "integer 1.." + CONFIG.maxLimit }), { status: 400, headers: JSON_HEADERS });
    }
    const tokenFilter = url.searchParams.get("token");
    if (tokenFilter && !isValidAddress(tokenFilter)) {
      return new Response(JSON.stringify({ ok: false, error: "invalid token", hint: "token must be 0x + 40 hex characters" }), { status: 400, headers: JSON_HEADERS });
    }

    const upstreamUrl =
      CONFIG.upstream + "/addresses/" + addr + "/token-transfers?items_count=" + limit +
      (tokenFilter ? "&token=" + tokenFilter.trim().toLowerCase() : "");

    let upstream;
    try {
      upstream = await withTimeout(globalThis.fetch, upstreamUrl, { [CONFIG.uaHeader]: CONFIG.userAgent, Accept: "application/json" }, CONFIG.timeoutMs);
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, error: "upstream-unreachable", detail: String((e && e.message) || e) }), { status: 502, headers: JSON_HEADERS });
    }
    if (upstream.status === 404) {
      return new Response(JSON.stringify({ ok: true, address: addr, transfers: [], note: "no token transfers found (upstream 404 = unknown or empty address)" }), { headers: JSON_HEADERS });
    }
    if (!upstream.ok) {
      return new Response(JSON.stringify({ ok: false, error: "upstream-error", httpStatus: upstream.status }), { status: 502, headers: JSON_HEADERS });
    }
    let body;
    try {
      body = await upstream.json();
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, error: "upstream-unparseable", httpStatus: upstream.status }), { status: 502, headers: JSON_HEADERS });
    }
    const items = Array.isArray(body) ? body : Array.isArray(body.items) ? body.items : [];
    return new Response(JSON.stringify({
      ok: true,
      service: CONFIG.service,
      version: CONFIG.version,
      address: addr,
      count: items.length,
      transfers: summarizeTransfers(items),
      source: "base.blockscout.com/api/v2 token-transfers (public, keyless)",
      support: CONFIG.support,
    }), { headers: JSON_HEADERS });
  }

  return new Response(JSON.stringify({
    ok: false,
    error: "not found",
    routes: KNOWN_ROUTES,
    hint: "try GET / (HTML demo), GET /transfers?address=0x..., GET /health, or GET /version",
  }), { status: 404, headers: JSON_HEADERS });
}

function landingHtml() {
  return [
    "<!doctype html>",
    "<html lang=\"en\">",
    "<head>",
    "<meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    "<title>base-usdc-transfers — keyless USDC transfer check</title>",
    "<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:3rem auto;padding:0 1rem;color:#1a1a2e;line-height:1.55}code{background:#f2f2f7;padding:2px 6px;border-radius:4px}.card{border:1px solid #ddd;border-radius:8px;padding:1rem 1.25rem;margin:1rem 0}h1{font-size:1.5rem}a{color:#0b57d0}</style>",
    "</head>",
    "<body>",
    "<h1>base-usdc-transfers</h1>",
    "<p>Free, keyless API: compact USDC (and any token) transfer history for a Base mainnet address. Backed by the public Blockscout API — no API key, no signup.</p>",
    "<div class=\"card\"><p><strong>Usage</strong></p><p><code>GET /transfers?address=0x...&amp;limit=1..50</code><br>Optional token filter: <code>&amp;token=0x&lt;token contract&gt;</code></p></div>",
    "<div class=\"card\"><p><strong>Output</strong></p><p>Compact JSON: block number, timestamp, token symbol, human value, from/to hashes, direction. USDC values are converted to 6-decimal units; other symbols are returned raw (no guessing).</p></div>",
    "<p><a href=\"/health\">Health</a> &middot; <a href=\"/version\">Version</a></p>",
    "<p><small>" + CONFIG.support + "</small></p>",
    "</body>",
    "</html>",
  ].join("\n");
}

export default { fetch: fetchHandler };