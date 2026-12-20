// Runs the worker against mocked upstream APIs: node --test
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const memCache = new Map();
globalThis.caches = {
  default: {
    match: async (req) => memCache.get(req.url)?.clone(),
    put: async (req, res) => void memCache.set(req.url, res),
  },
};

const DAY_MS = 24 * 60 * 60 * 1000;
const today = Math.floor(Date.now() / DAY_MS);
const dmy = (day) => new Date(day * DAY_MS).toISOString().slice(0, 10).split("-").reverse().join(".");
const ymd = (day) => new Date(day * DAY_MS).toISOString().slice(0, 10).replaceAll("-", "");

const calls = [];
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  calls.push({ url, headers: init.headers });
  const json = (body) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  if (url.startsWith("https://ws.geonorge.no/")) {
    if (new URL(url).searchParams.get("sok") === "Nowhere 1") return json({ adresser: [] });
    const kommunenummer = new URL(url).searchParams.get("kommunenummer") ?? "3201";
    return json({ adresser: [{ adressetekst: "Storgata 1A", adressenavn: "Storgata", nummer: 1, bokstav: "A", adressekode: 222, kommunenummer }] });
  }
  if (url.startsWith("https://www.oslo.kommune.no/")) {
    return json({
      result: [{
        HentePunkts: [{
          Id: 1,
          Tjenester: [
            // Past date: projected forward every other week.
            { Fraksjon: { Tekst: "Restavfall" }, TommeDato: dmy(today - 3), Hyppighet: { Faktor: 40000 } },
            // Future date: used as is, then weekly.
            { Fraksjon: { Tekst: "Papir" }, TommeDato: dmy(today + 2), Hyppighet: { Faktor: 10000 } },
          ],
        }],
      }],
    });
  }
  if (url.includes("norkart")) {
    if (init.headers?.Kommunenr === "9998") {
      return new Response("<html><body><h2>The request is blocked.</h2></body></html>", { status: 403 });
    }
    if (url.includes("fraksjoner")) return json([{ Id: 1, Navn: "Restavfall" }, { Id: 2, Navn: "Papir; papp" }, { Id: 3, Navn: "Matavfall" }]);
    return json([
      { FraksjonId: 1, Tommedatoer: ["2026-10-20T00:00:00", "2026-11-03T00:00:00"] },
      { FraksjonId: 2, Tommedatoer: ["2026-10-20T00:00:00"] },
      { FraksjonId: 3, Tommedatoer: ["2026-12-31T00:00:00"] },
    ]);
  }
  throw new Error("unexpected fetch " + url);
};

const worker = (await import("../src/index.js")).default;
const ctx = { waitUntil: () => {} };
const get = (qs, env = {}) => worker.fetch(new Request("https://x.workers.dev/feed?" + qs), env, ctx);

test("only /feed is handled", async () => {
  assert.equal((await worker.fetch(new Request("https://x.workers.dev/other"), {}, ctx)).status, 404);
});

test("municipality is required", async () => {
  assert.equal((await get("address=Storgata%201")).status, 400);
});

test("feed merges fractions per day", async () => {
  const r = await get("address=Storgata%201&municipality=3201");
  const ics = await r.text();
  assert.equal(r.status, 200, ics);
  assert.equal(r.headers.get("Content-Type"), "text/calendar; charset=utf-8");
  assert.ok(calls.some((c) => c.url.includes("tommekalender") && c.headers.Kommunenr === "3201"));
  assert.equal((ics.match(/BEGIN:VEVENT/g) || []).length, 3);
  assert.match(ics, /SUMMARY:🗑️ Papir\\; papp\\, Restavfall/);
  assert.match(ics, /DTSTART;VALUE=DATE:20261231\r\nDTEND;VALUE=DATE:20270101/);
  assert.match(ics, /TRIGGER:-PT5H/);
  assert.ok(ics.split("\r\n").every((l) => new TextEncoder().encode(l).length <= 75));
});

test("Oslo projects dates from the last known collection", async () => {
  const r = await get("address=Storgata%201A&municipality=0301");
  const ics = await r.text();
  assert.equal(r.status, 200, ics);
  const call = calls.find((c) => c.url.startsWith("https://www.oslo.kommune.no/"));
  assert.equal(new URL(call.url).searchParams.get("letter"), "A");
  assert.ok(!calls.some((c) => c.url.includes("norkart") && c.headers.Kommunenr === "0301"));

  const days = [...ics.matchAll(/DTSTART;VALUE=DATE:(\d{8})/g)].map((m) => m[1]);
  assert.ok(days.includes(ymd(today - 3)));
  // Every Restavfall day is a whole number of fortnights after the known one.
  const rest = [...ics.matchAll(/DTSTART;VALUE=DATE:(\d{8})[^]*?SUMMARY:🗑️ ([^\r]*)/g)]
    .filter((m) => m[2].includes("Restavfall"))
    .map((m) => Date.UTC(+m[1].slice(0, 4), +m[1].slice(4, 6) - 1, +m[1].slice(6, 8)) / DAY_MS);
  assert.ok(rest.length > 6);
  assert.ok(rest.every((d) => (d - (today - 3)) % 14 === 0));
  assert.ok(rest.some((d) => d >= today && d < today + 15));
  assert.ok(days.includes(ymd(today + 2)) && days.includes(ymd(today + 9)));
  assert.match(ics, /UID:\d{8}-0301-222-1A@/);
  // Projected days say so; the date from the API doesn't.
  const event = (day) => ics.split("BEGIN:VEVENT").find((e) => e.includes(`DTSTART;VALUE=DATE:${day}`));
  assert.doesNotMatch(event(ymd(today + 2)), /DESCRIPTION:Beregnet/);
  assert.match(event(ymd(today + 9)), /DESCRIPTION:Beregnet/);
});

test("errors follow Accept-Language", async () => {
  const req = (lang) =>
    worker.fetch(new Request("https://x.workers.dev/feed?address=Nowhere%201&municipality=3201", { headers: { "Accept-Language": lang } }), {}, ctx);
  const nb = await req("nb-NO,nb;q=0.9,en;q=0.8");
  assert.equal(nb.status, 404);
  assert.match(await nb.text(), /^Fant ingen adresse «Nowhere 1»/);
  assert.match(await (await req("en-GB,en;q=0.9,nb;q=0.8")).text(), /^No address found/);
});

test("FEED_KEY is enforced", async () => {
  assert.equal((await get("address=x&municipality=y", { FEED_KEY: "s" })).status, 403);
});

test("FEED_KEY accepts the right key", async () => {
  assert.equal((await get("address=Storgata%201&municipality=3201&key=s", { FEED_KEY: "s" })).status, 200);
  assert.equal((await get("address=Storgata%201&municipality=3201&key=ss", { FEED_KEY: "s" })).status, 403);
});

test("overlong parameters are rejected before any lookup", async () => {
  const before = calls.length;
  assert.equal((await get(`address=${"a".repeat(201)}&municipality=3201`)).status, 400);
  assert.equal(calls.length, before);
});

test("cache ignores extra parameters, case and spacing", async () => {
  memCache.clear();
  const put = [];
  const ctx2 = { waitUntil: (p) => put.push(p) };
  await worker.fetch(new Request("https://x.workers.dev/feed?address=Storgata%201&municipality=3201"), {}, ctx2);
  await Promise.all(put);
  const before = calls.length;
  const r = await worker.fetch(new Request("https://x.workers.dev/feed?municipality=3201&address=%20storgata%20%201&x=1"), {}, ctx2);
  assert.equal(r.status, 200);
  assert.equal(calls.length, before);
});

test("CSP hashes match the inline script and style", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const headers = await readFile(new URL("../public/_headers", import.meta.url), "utf8");
  for (const tag of ["script", "style"]) {
    const blocks = [...html.matchAll(new RegExp(`<${tag}>([^]*?)</${tag}>`, "g"))];
    assert.equal(blocks.length, 1, `expected one inline <${tag}>`);
    const hash = `'sha256-${createHash("sha256").update(blocks[0][1]).digest("base64")}'`;
    assert.ok(headers.includes(`${tag}-src ${hash}`), `update ${tag}-src in public/_headers to ${hash}`);
  }
});

test("only GET and HEAD are allowed", async () => {
  const r = await worker.fetch(new Request("https://x.workers.dev/feed?address=a&municipality=b", { method: "POST" }), {}, ctx);
  assert.equal(r.status, 405);
  assert.equal(r.headers.get("Allow"), "GET, HEAD");
});

test("cache misses are rate limited per IP, cache hits are not", async () => {
  memCache.clear();
  const keys = [];
  const env = { FEED_LIMITER: { limit: async ({ key }) => (keys.push(key), { success: keys.length <= 1 }) } };
  const put = [];
  const ctx2 = { waitUntil: (p) => put.push(p) };
  const req = (address) =>
    worker.fetch(new Request(`https://x.workers.dev/feed?address=${address}&municipality=3201`, { headers: { "CF-Connecting-IP": "203.0.113.7" } }), env, ctx2);
  assert.equal((await req("Storgata%201")).status, 200);
  await Promise.all(put);
  assert.equal((await req("Storgata%201")).status, 200, "cache hit skips the limiter");
  const limited = await req("Storgata%202");
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("Retry-After"), "60");
  assert.deepEqual(keys, ["203.0.113.7", "203.0.113.7"]);
});

test("upstream block reasons are passed on", async () => {
  const r = await get("address=Storgata%201&municipality=9998");
  assert.equal(r.status, 502);
  assert.equal(await r.text(), "Min Renovasjon tommekalender: HTTP 403 (The request is blocked.)");
});
