// Sequences from the review of the settling logic: each says what the ledger must show.
import { test } from "node:test";
import assert from "node:assert/strict";
import { settle, STUCK_BLOCKS } from "../src/settle.js";
import { OBSERVATIONS } from "../src/constants.js";

const FEE = "441540000000000";
const tx = (hash, target, missed = false) => ({ hash, target, action: "observe", sid: 1, bid: 7, fee: FEE, missed });
const fresh = (open) => ({ open, spentWei: "0", observed: 0, moves: 0, missed: open ? open.txs.filter((t) => t.missed).length : 0, sent: 0 });
const ok = (block) => ({ status: "success", gasUsed: 100n, effectiveGasPrice: 10n, blockNumber: BigInt(block), logs: [{ address: OBSERVATIONS }] });
const receipts = (map) => async (h) => map[h] ?? null;

test("target not reached: waiting, nothing changes", async () => {
  const s = fresh({ nonce: 5, txs: [tx("a", 100)] });
  const r = await settle(s, { n: 99, count: 5, receipt: receipts({}) });
  assert.equal(r.status, "waiting");
  assert.equal(s.missed, 0);
});

test("count unchanged at the target block: missed, nonce stays open, may send", async () => {
  const s = fresh({ nonce: 5, txs: [tx("a", 100)] });
  const r = await settle(s, { n: 100, count: 5, receipt: receipts({}) });
  assert.equal(r.status, "clear");
  assert.equal(s.missed, 1);
  assert.equal(s.open.nonce, 5);
  await settle(s, { n: 101, count: 5, receipt: receipts({}) });
  assert.equal(s.missed, 1, "a miss is counted once");
});

test("landed in its target block: counted with fee and gas, settled in that block", async () => {
  const s = fresh({ nonce: 5, txs: [tx("a", 100)] });
  const r = await settle(s, { n: 100, count: 6, receipt: receipts({ a: ok(100) }) });
  assert.equal(r.status, "clear");
  assert.equal(s.open, null);
  assert.equal(s.observed, 1);
  assert.equal(s.spentWei, String(1000n + BigInt(FEE)));
  assert.equal(s.missed, 0);
});

test("count moved but no receipt yet: send nothing, even if the last tx was marked missed", async () => {
  const s = fresh({ nonce: 5, txs: [tx("a", 100, true)] });
  const r = await settle(s, { n: 102, count: 6, receipt: receipts({}) });
  assert.equal(r.status, "used");
  assert.notEqual(s.open, null);
});

test("receipt lag: the stuck limit counts from when the count first moved, not from the target", async () => {
  const s = fresh({ nonce: 5, txs: [tx("a", 100, true)] });
  assert.equal((await settle(s, { n: 200, count: 6, receipt: receipts({}) })).status, "used");
  assert.equal((await settle(s, { n: 200 + STUCK_BLOCKS, count: 6, receipt: receipts({}) })).status, "used");
  assert.equal((await settle(s, { n: 201 + STUCK_BLOCKS, count: 6, receipt: receipts({}) })).status, "stuck");
});

test("late release of an older tx: it is counted, and every other tx for the nonce is a miss", async () => {
  // a missed (100), b missed (101), c sent for 102; a lands late in 102.
  const s = fresh({ nonce: 5, txs: [tx("a", 100, true), tx("b", 101, true), tx("c", 102)] });
  await settle(s, { n: 102, count: 6, receipt: receipts({ a: ok(102) }) });
  assert.equal(s.observed, 1);
  assert.equal(s.missed, 2, "b and c missed; a landed");
  assert.equal(s.open, null);
});

test("a reverted inclusion costs gas but no fee and is not an observation", async () => {
  const s = fresh({ nonce: 5, txs: [tx("a", 100)] });
  await settle(s, { n: 100, count: 6, receipt: receipts({ a: { ...ok(100), status: "reverted" } }) });
  assert.equal(s.observed, 0);
  assert.equal(s.spentWei, "1000");
});

test("success without an Observations log is not an observation and pays no fee", async () => {
  const s = fresh({ nonce: 5, txs: [tx("a", 100)] });
  await settle(s, { n: 100, count: 6, receipt: receipts({ a: { ...ok(100), logs: [] } }) });
  assert.equal(s.observed, 0);
  assert.equal(s.spentWei, "1000");
});

test("count below the nonce (reorg): open txs dropped as missed, nonce freed", async () => {
  const s = fresh({ nonce: 6, txs: [tx("b", 101)] });
  const r = await settle(s, { n: 101, count: 5, receipt: receipts({}) });
  assert.equal(r.status, "clear");
  assert.equal(s.open, null);
  assert.equal(s.missed, 1);
});

test("an RPC failure on a receipt leaves state as it was", async () => {
  const s = fresh({ nonce: 5, txs: [tx("a", 100)] });
  const before = JSON.stringify(s);
  await assert.rejects(settle(s, { n: 100, count: 6, receipt: async () => { throw new Error("timeout"); } }));
  const after = JSON.parse(JSON.stringify(s)); delete after.open.usedAt;
  assert.equal(JSON.stringify(after), before);
});
