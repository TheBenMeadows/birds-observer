// node --test test/
import test from "node:test";
import assert from "node:assert/strict";
import { decide, key } from "../src/policy.js";

const held = (...pairs) => new Set(pairs.map(([s, b]) => key(s, b)));
const base = { total: 500, movesLeft: 5 };

test("observes a needed pair when the next layout still holds one", () => {
  const r = decide({ ...base, now: { 1: 10, 2: 20 }, next: { 1: 11, 2: 21 }, held: held([2, 20]) });
  assert.deepEqual([r.action, r.sid, r.bid], ["observe", 1, 10]);
});

test("waits when taking the only needed pair would leave a dead next layout", () => {
  const r = decide({ ...base, now: { 1: 10, 2: 20 }, next: { 1: 11, 2: 21 }, held: held([2, 20], [1, 11], [2, 21]) });
  assert.equal(r.action, "wait");
});

test("the pair being taken does not count as help in the next layout", () => {
  // next puts the same bird back in sanctuary 1; after taking it, that is no longer needed
  const r = decide({ ...base, now: { 1: 10 }, next: { 1: 10 }, held: new Set() });
  assert.equal(r.action, "wait");
});

test("may take a different needed pair than the first one", () => {
  // taking 1:10 leaves nothing (next has 1:10 only); taking 2:20 leaves 1:10 needed
  const r = decide({ ...base, now: { 1: 10, 2: 20 }, next: { 1: 10, 2: 22 }, held: held([2, 22]) });
  assert.deepEqual([r.action, r.sid, r.bid], ["observe", 2, 20]);
});

test("takes the last pair even with nothing after it", () => {
  const r = decide({ ...base, total: 2, now: { 1: 10 }, next: { 1: 11 }, held: held([1, 11]) });
  assert.deepEqual([r.action, r.sid], ["observe", 1]);
});

test("pays one duplicate to move only into a layout that helps", () => {
  const h = held([1, 10], [2, 20]);
  assert.equal(decide({ ...base, now: { 1: 10, 2: 20 }, next: { 1: 11, 2: 20 }, held: h }).action, "move");
  assert.equal(decide({ ...base, now: { 1: 10, 2: 20 }, next: { 1: 10, 2: 20 }, held: h }).action, "wait");
});

test("never moves once moves are used up", () => {
  const r = decide({ ...base, movesLeft: 0, now: { 1: 10 }, next: { 1: 11 }, held: held([1, 10]) });
  assert.equal(r.action, "wait");
});

test("never observes a held pair or an empty sanctuary", () => {
  const r = decide({ ...base, movesLeft: 0, now: { 1: 10, 2: 0 }, next: { 1: 11, 2: 12 }, held: held([1, 10]) });
  assert.equal(r.action, "wait");
});

test("stops when the set is complete", () => {
  assert.equal(decide({ ...base, total: 1, now: { 1: 10 }, next: { 1: 11 }, held: held([1, 10]) }).action, "done");
});
