// Reads a wallet's on-chain 7702 delegation and says whether it points at
// MetaMask's stateless delegator (the one the bot permission needs).
// usage: node scripts/check-upgrade.mjs <address>
import { getAddress, isAddress } from "viem";
import { client } from "../src/chain.js";
import { STATELESS_DELEGATOR } from "../src/delegation.js";

if (!isAddress(process.argv[2] || "")) { console.error("usage: node scripts/check-upgrade.mjs <address>"); process.exit(2); }
const who = getAddress(process.argv[2]);
const code = (await client(process.env.RPC_URL || "https://ethereum-rpc.publicnode.com").getCode({ address: who })) || "0x";
if (code === "0x") {
  console.log(who, "is a plain wallet (not upgraded yet)");
  process.exit(1);
}
if (!code.startsWith("0xef0100")) {
  console.log(who, "has contract code that is not a 7702 delegation:", code.slice(0, 20));
  process.exit(1);
}
const target = getAddress("0x" + code.slice(8, 48));
const ok = target === getAddress(STATELESS_DELEGATOR);
console.log(who, "delegates to", target, ok ? "= MetaMask stateless delegator (good)" : "!= MetaMask stateless delegator " + STATELESS_DELEGATOR);
process.exit(ok ? 0 : 1);
