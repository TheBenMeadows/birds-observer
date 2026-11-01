// Everything a decision needs, read at one block so the pieces agree.
import { createPublicClient, http, parseAbi } from "viem";
import { mainnet } from "viem/chains";
import { OBSERVATIONS, BIRDS } from "./constants.js";
import { key } from "./policy.js";

const MAX_SANCTUARIES = 10;
const birdsAbi = parseAbi([
  "function birdsDeparted() view returns (bool)",
  "function epochIndex() view returns (uint64)",
  "function epochTimestamp() view returns (uint64)",
  "function isSanctuaryEnabled(uint8) view returns (bool)",
  "function getSanctuaryState(uint8) view returns (bool occupied, uint8 birdId)",
  "function OBSERVER_MIGRATION_COOLDOWN() view returns (uint64)",
]);
const obsAbi = parseAbi([
  "function observationFee() view returns (uint256)",
  "function balanceOfBatch(address[] accounts, uint256[] ids) view returns (uint256[])",
]);

export const client = (rpc) => createPublicClient({ chain: mainnet, transport: http(rpc, { timeout: 8000, retryCount: 1 }) });

/** State at `blockNumber` for the wallet whose pairs count (`observer`). */
export async function survey(c, blockNumber, observer) {
  const sids = Array.from({ length: MAX_SANCTUARIES }, (_, i) => i + 1);
  const res = await c.multicall({
    blockNumber,
    allowFailure: false,
    contracts: [
      { address: BIRDS, abi: birdsAbi, functionName: "birdsDeparted" },
      { address: BIRDS, abi: birdsAbi, functionName: "epochIndex" },
      { address: BIRDS, abi: birdsAbi, functionName: "epochTimestamp" },
      { address: BIRDS, abi: birdsAbi, functionName: "OBSERVER_MIGRATION_COOLDOWN" },
      { address: OBSERVATIONS, abi: obsAbi, functionName: "observationFee" },
      ...sids.map((s) => ({ address: BIRDS, abi: birdsAbi, functionName: "isSanctuaryEnabled", args: [s] })),
      ...sids.map((s) => ({ address: BIRDS, abi: birdsAbi, functionName: "getSanctuaryState", args: [s] })),
    ],
  });
  const [departed, epochIndex, epochTimestamp, cooldown, fee] = res;
  const enabled = sids.filter((s, i) => res[5 + i]);
  const now = Object.fromEntries(enabled.map((s) => {
    const [occupied, bird] = res[5 + MAX_SANCTUARIES + s - 1];
    return [s, occupied ? Number(bird) : 0];
  }));
  // Holdings stand in for observations: this wallet never transfers its tokens.
  const ids = enabled.flatMap((s) => Array.from({ length: 100 }, (_, b) => BigInt((s - 1) * 100 + b + 1)));
  const bal = await c.readContract({ address: OBSERVATIONS, abi: obsAbi, functionName: "balanceOfBatch", args: [ids.map(() => observer), ids], blockNumber });
  const held = new Set();
  ids.forEach((id, i) => {
    if (bal[i] > 0n) held.add(key(Math.floor(Number(id - 1n) / 100) + 1, Number((id - 1n) % 100n) + 1));
  });
  return { departed, epochIndex, epochTimestamp, cooldown, fee, enabled, now, held, total: enabled.length * 100 };
}
