// Block-targeted bundles (eth_sendBundle). A bundle that is not included in its
// target block is dropped by the builder, so a miss costs nothing; a transaction
// that would revert is never included because the bundle lists no reverting hashes.
// The block target is a relay policy, not part of the transaction: a relay that kept the
// signed transaction could still publish it later, until the bot's nonce moves past it.
//
// The request signature is personal_sign over the hex text of keccak256(body), the form
// relay.flashbots.net verifies (signing the raw 32 bytes instead is refused with 403).
import { keccak256, toHex } from "viem";

export const DEFAULT_RELAYS = ["https://relay.flashbots.net", "https://rpc.buildernet.org", "https://rpc.titanbuilder.xyz", "https://rpc.beaverbuild.org"];

/**
 * Sends one signed transaction as a bundle for `targetBlock` to every relay.
 * `auth` is any viem account; builders use it only to identify the sender.
 * Returns one result per relay: { relay, ok, result | error }.
 */
export async function sendBundle({ relays, auth, signedTx, targetBlock, timeoutMs = 4000 }) {
  const body = JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "eth_sendBundle",
    params: [{ txs: [signedTx], blockNumber: toHex(targetBlock) }],
  });
  const signature = await auth.signMessage({ message: keccak256(toHex(body)) });
  const headers = { "content-type": "application/json", "x-flashbots-signature": `${auth.address}:${signature}` };
  return Promise.all(relays.map(async (relay) => {
    try {
      const r = await fetch(relay, { method: "POST", headers, body, signal: AbortSignal.timeout(timeoutMs) });
      const j = await r.json().catch(() => ({ error: { message: `HTTP ${r.status}` } }));
      return j.error ? { relay, ok: false, error: j.error.message || JSON.stringify(j.error) } : { relay, ok: true, result: j.result };
    } catch (e) {
      return { relay, ok: false, error: e.message };
    }
  }));
}
