// Delegated mode against mainnet with throwaway keys and state overrides. A stand-in main
// wallet gets the 7702 code of MetaMask's stateless delegator and signs the bot permission.
// Checks: a valid observation through it simulates; five things it must refuse revert;
// a wallet without the 7702 code is caught before sending. Then runs the service itself
// for 3 blocks in dry-run mode with that permission.
// usage: node scripts/dry-run-delegated.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { concat, encodeFunctionData, parseAbi, parseEther } from "viem";
import { signDelegation, createExecution, ExecutionMode, contracts } from "@metamask/smart-accounts-kit";
import { client, survey } from "../src/chain.js";
import { buildCall, checkDelegation, observeData, reviveDelegation } from "../src/tx.js";
import { buildDelegation, DELEGATION_MANAGER, STATELESS_DELEGATOR, toJSON } from "../src/delegation.js";
import { OBSERVATIONS } from "../src/constants.js";

const rpc = process.env.RPC_URL || "https://ethereum-rpc.publicnode.com";
const mainKey = generatePrivateKey();
const botKey = generatePrivateKey();
const main = privateKeyToAccount(mainKey);
const bot = privateKeyToAccount(botKey);
const stranger = privateKeyToAccount(generatePrivateKey());
const perCall = parseEther("0.001");

const unsigned = buildDelegation({
  delegator: main.address, bot: bot.address,
  maxTotalWei: parseEther("0.25"), maxPerCallWei: perCall, maxCalls: 500,
  validUntil: Math.floor(Date.now() / 1000) + 180 * 86400,
});
const signature = await signDelegation({ privateKey: mainKey, delegation: unsigned, delegationManager: DELEGATION_MANAGER, chainId: 1 });
// Through JSON and back, as the service will read it.
const delegation = reviveDelegation(toJSON({ ...unsigned, signature }));
const limits = { delegator: main.address, bot: bot.address, maxPerCallWei: perCall, maxTotalWei: parseEther("0.25"), maxCalls: 510, now: Math.floor(Date.now() / 1000), maxValidUntil: Math.floor(Date.now() / 1000) + 366 * 86400 };
console.log("permission accepted:", await checkDelegation(delegation, limits));
// Each of these must be refused.
for (const [name, extra] of [["total above the limit", { maxTotalWei: parseEther("0.1") }], ["more calls than the limit", { maxCalls: 100 }], ["expiry past the limit", { maxValidUntil: 1 }], ["already expired", { now: 2 ** 40 }], ["a different bot", { bot: stranger.address }]]) {
  const refused = await checkDelegation(delegation, { ...limits, ...extra }).then(() => false, () => true);
  console.log(refused ? "ok   refused permission check:" : "FAIL accepted permission check:", name);
  if (!refused) process.exitCode = 1;
}
const forged = await checkDelegation({ ...delegation, signature: signature.slice(0, -4) + "0000" }, limits).then(() => false, () => true);
console.log(forged ? "ok   refused permission check: altered signature" : "FAIL accepted an altered signature");
if (!forged) process.exitCode = 1;

const c = client(rpc);
const n = await c.getBlockNumber();
const s = await survey(c, n, main.address);
const sid = s.enabled.find((k) => s.now[k] > 0);
const bid = s.now[sid];
const upgraded = { address: main.address, code: concat(["0xef0100", STATELESS_DELEGATOR]), balance: parseEther("1") };
const funded = [{ address: bot.address, balance: parseEther("0.1") }, { address: stranger.address, balance: parseEther("0.1") }];
const valid = buildCall({ sid, bid, fee: s.fee, maxFeeWei: perCall, delegation });

let bad = 0;
const expect = async (name, wantOk, call, overrides) => {
  let ok = true, why = "";
  try { await c.call({ ...call, blockNumber: n, stateOverride: overrides }); } catch (e) { ok = false; why = (e.shortMessage || e.message).split("\n")[0].slice(0, 90); }
  const pass = ok === wantOk;
  if (!pass) bad++;
  console.log(pass ? "ok  " : "FAIL", wantOk ? "goes through:" : "refused:", name, why ? `- ${why}` : "");
};

const redeem = (target, value, callData) => contracts.DelegationManager.encode.redeemDelegations({
  delegations: [[delegation]], modes: [ExecutionMode.SingleDefault],
  executions: [[createExecution({ target, value, callData })]],
});
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const asBot = (data) => ({ account: bot.address, to: DELEGATION_MANAGER, data, value: 0n });

await expect(`observe sanctuary ${sid} bird ${bid} by the bot`, true, { account: bot.address, ...valid }, [upgraded, ...funded]);
await expect("ETH transfer to a stranger", false, asBot(redeem(stranger.address, parseEther("0.1"), "0x")), [upgraded, ...funded]);
await expect("WETH deposit (another contract)", false, asBot(redeem(WETH, parseEther("0.0005"), encodeFunctionData({ abi: parseAbi(["function deposit() payable"]), functionName: "deposit" }))), [upgraded, ...funded]);
await expect("observe with value above 0.001 ETH", false, asBot(redeem(OBSERVATIONS, parseEther("0.002"), observeData(sid, bid, parseEther("0.01")))), [upgraded, ...funded]);
await expect("valid observe sent by a stranger", false, { account: stranger.address, ...valid }, [upgraded, ...funded]);

// A wallet without the 7702 code: whatever the chain does, the service must not send.
let codeless = "reverts";
try { await c.call({ account: bot.address, ...valid, blockNumber: n, stateOverride: [{ address: main.address, balance: parseEther("1") }, ...funded] }); codeless = "succeeds without observing"; } catch { /* reverts */ }
console.log(`info redeem through a wallet without 7702 code ${codeless}; the service checks the code every block before sending`);

if (process.exitCode) bad += 1;
console.log(bad ? `${bad} check(s) FAILED` : "all checks passed");
if (bad) process.exit(1);

// The service itself, 3 blocks, with this permission and bot key.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "birds-dry-"));
fs.writeFileSync(path.join(dir, "bot.key"), botKey, { mode: 0o600 });
fs.writeFileSync(path.join(dir, "delegation.json"), toJSON(delegation), { mode: 0o600 });
const bin = fileURLToPath(new URL("../bin/birds-observer.mjs", import.meta.url));
const r = spawnSync(process.execPath, [bin], {
  stdio: "inherit",
  env: { ...process.env, LIVE: "dry-run", RPC_URL: rpc, BOT_KEY_FILE: path.join(dir, "bot.key"), DELEGATOR: main.address, DELEGATION_FILE: path.join(dir, "delegation.json"), STATE_FILE: path.join(dir, "state.json"), KILL_FILE: path.join(dir, "STOP"), MAX_BLOCKS: "3" },
});
fs.rmSync(dir, { recursive: true, force: true });
process.exit(r.status ?? 1);
