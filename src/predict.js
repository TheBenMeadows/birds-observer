// Predicts the sanctuary layout an observation will produce.
// Every observation migrates the world: BirdsNFT sets
//   epochSeed = keccak256(blockhash(N - 1) ++ observer ++ uint64(epochIndex + 1))
// for the block N it lands in, where observer = the Observations contract.
// The layout is an affine permutation of the 100 birds over 100 slots
// (28 multipliers x 100 offsets = 2,800 layouts); sanctuary s is slot HOME_BIRDS + s - 1.
// So once block N-1 is known, the layout after landing in block N is known.
import { encodePacked, hexToBytes, keccak256 } from "viem";
import { OBSERVATIONS } from "./constants.js";

const COPRIMES_INV = hexToBytes("0x354F51573F454761493B3D07533133115D27291B031D1F250D13152F");
const HOME_BIRDS = 30;

export const seedFor = (prevBlockHash, epoch) =>
  keccak256(encodePacked(["bytes32", "address", "uint64"], [prevBlockHash, OBSERVATIONS, BigInt(epoch)]));

// Seed-natural occupant of each sanctuary. Holder actions (moving or shooing a bird)
// can override this within an epoch; a fresh epoch starts from the seed alone.
export function occupants(seed, sanctuaries = [1, 2, 3, 4, 5]) {
  const s = hexToBytes(seed);
  const aInv = COPRIMES_INV[s[0] % 28];
  const b = s[1] % 100;
  return Object.fromEntries(
    sanctuaries.map((sid) => [sid, ((aInv * ((HOME_BIRDS + sid - 1 + 100 - b) % 100)) % 100) + 1]),
  );
}
