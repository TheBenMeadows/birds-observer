// Settling the open nonce: which of the transactions signed for it landed, what it cost,
// and whether a new transaction may be sent. No network of its own: the caller passes the
// bot's transaction count at head n and a receipt lookup.
//
// state.open = { nonce, txs: [{ hash, target, action, sid, bid, fee, missed }], usedAt? }
//
// Status:
//   "clear"   nothing in flight, or the last bundle missed and the nonce is still free
//   "waiting" the last bundle's target block has not come yet
//   "used"    the nonce is used but no receipt is visible yet: send nothing
//   "stuck"   the nonce has been used for STUCK_BLOCKS with no receipt for any of the txs
import { OBSERVATIONS } from "./constants.js";

export const STUCK_BLOCKS = 50;

/**
 * Updates `state` in place. Returns { status, changed, events }, where events are log
 * records for what happened. `receipt(hash)` resolves to a receipt or null (not found) and
 * throws on an RPC failure, which leaves state as it was.
 */
export async function settle(state, { n, count, receipt }) {
  const o = state.open;
  if (!o) return { status: "clear", changed: false, events: [] };
  const last = o.txs.at(-1);
  if (n < last.target) return { status: "waiting", changed: false, events: [] };

  if (count < o.nonce) {
    // A reorg removed an earlier transaction of this bot. These transactions can only land
    // after a new one fills the freed nonce, so they are dropped; the earlier spend stays
    // counted (the cap errs high).
    for (const t of o.txs) if (!t.missed) { t.missed = true; state.missed += 1; }
    state.open = null;
    return { status: "clear", changed: true, events: [{ event: "reorg", nonce: o.nonce, count, dropped: o.txs.length }] };
  }

  if (count === o.nonce) {
    const events = [];
    let changed = false;
    if (o.usedAt !== undefined) { delete o.usedAt; changed = true; }
    if (!last.missed) {
      last.missed = true;
      state.missed += 1;
      changed = true;
      events.push({ event: "missed", target: last.target, hash: last.hash });
    }
    return { status: "clear", changed, events };
  }

  // The count moved past the nonce: one transaction signed for it landed. Newest first,
  // since that is usually the one.
  let changed = false;
  if (o.usedAt === undefined) { o.usedAt = n; changed = true; }
  for (const t of [...o.txs].reverse()) {
    const r = await receipt(t.hash);
    if (!r) continue;
    const gas = r.gasUsed * r.effectiveGasPrice;
    // A redeem through a wallet that lost its 7702 code can succeed without observing;
    // only a log from the Observations contract counts.
    const ok = r.status === "success" && r.logs.some((l) => l.address.toLowerCase() === OBSERVATIONS.toLowerCase());
    state.spentWei = String(BigInt(state.spentWei) + gas + (ok ? BigInt(t.fee) : 0n));
    if (ok) state[t.action === "move" ? "moves" : "observed"] += 1;
    // Every other transaction signed for this nonce is now a miss.
    state.missed += o.txs.filter((x) => x !== t && !x.missed).length - (t.missed ? 1 : 0);
    state.open = null;
    return {
      status: "clear", changed: true,
      events: [{ event: ok ? "included" : "included-reverted", block: Number(r.blockNumber), target: t.target, hash: t.hash, action: t.action, sid: t.sid, bid: t.bid, gasWei: gas }],
    };
  }
  return { status: n > o.usedAt + STUCK_BLOCKS ? "stuck" : "used", changed, events: [] };
}
