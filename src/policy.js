// What to do in the next block, given who is in each sanctuary now, who will be there
// after an observation lands in the next block, and which pairs are already held.
// Pure: no network, no clock.
//
//   observe  take a needed pair now, but only if the layout it leaves behind still
//            holds another needed pair (the last pair needs nothing after it), so the
//            chain of observations never stalls and no fee buys a duplicate.
//   move     nothing needed is in front of you: pay one duplicate to reshuffle, but only
//            into a layout that holds a needed pair, and only while moves are allowed.
//   wait     neither applies this block; the next block brings a different forecast.

export const key = (sid, bid) => `${sid}:${bid}`;

/**
 * @param {object} p
 * @param {Record<number, number>} p.now   sanctuary id -> bird in it now (0 = empty), enabled sanctuaries only
 * @param {Record<number, number>} p.next  sanctuary id -> bird after an observation in the next block
 * @param {Set<string>} p.held             "sid:bid" pairs already held
 * @param {number} p.total                 pairs in a full set (100 x enabled sanctuaries)
 * @param {number} p.movesLeft             duplicate moves still allowed
 */
export function decide({ now, next, held, total, movesLeft }) {
  const need = total - held.size;
  if (need <= 0) return { action: "done", why: "full set held" };
  const sids = Object.keys(now).map(Number).sort((a, b) => a - b);
  const needed = (sid, bid) => bid > 0 && !held.has(key(sid, bid));
  const nextHelps = (taken) => sids.some((s) => needed(s, next[s]) && key(s, next[s]) !== taken);

  const fresh = sids.filter((s) => needed(s, now[s]));
  if (fresh.length) {
    const sid = fresh.find((s) => need === 1 || nextHelps(key(s, now[s])));
    if (sid !== undefined) return { action: "observe", sid, bid: now[sid], why: need === 1 ? "last pair" : "needed pair, next layout still has one" };
    return { action: "wait", why: "needed pair here, but the next layout would leave nothing needed" };
  }
  if (movesLeft > 0 && nextHelps(null)) {
    const sid = sids.find((s) => now[s] > 0);
    if (sid !== undefined) return { action: "move", sid, bid: now[sid], why: "nothing needed here; a duplicate moves the birds into a layout that has one" };
  }
  return { action: "wait", why: movesLeft > 0 ? "nothing needed here or next" : "nothing needed here; moves used up" };
}
