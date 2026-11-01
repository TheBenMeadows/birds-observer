// Local page for signing the bot permission in a browser wallet (EIP-712, no transaction).
// usage: node scripts/sign-server.mjs <botAddress> <delegatorAddress> [outFile]
// Serves http://127.0.0.1:8812 to this machine only. After a signature arrives it checks the
// signer and the permission's scope and simulates one observation through it, then writes
// the permission file (mode 600; refuses to overwrite an existing file) and exits.
// The simulation gives the delegator the 7702 code and ETH by state override, so it proves
// the signature and scope, not that the wallet is upgraded or funded; the page says which.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { concat, formatEther, getAddress, isAddress, parseEther, recoverTypedDataAddress } from "viem";
import { buildDelegation, delegationTypedData, STATELESS_DELEGATOR, toJSON } from "../src/delegation.js";
import { client, survey } from "../src/chain.js";
import { buildCall, checkDelegation } from "../src/tx.js";

const [botArg, delegatorArg, outArg] = process.argv.slice(2);
if (!isAddress(botArg || "") || !isAddress(delegatorArg || "")) {
  console.error("usage: node scripts/sign-server.mjs <botAddress> <delegatorAddress> [outFile]");
  process.exit(2);
}
const PORT = 8812;
const bot = getAddress(botArg);
const delegator = getAddress(delegatorArg);
// Relative to the repo root, like the service resolves DELEGATION_FILE.
const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", outArg || "state/delegation.json");
fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
const rpc = process.env.RPC_URL || "https://ethereum-rpc.publicnode.com";
// 500 pairs plus room for 10 moves; 0.25 ETH covers 510 fees at today's 0.00044 ETH.
const LIMITS = { maxTotalWei: parseEther("0.25"), maxPerCallWei: parseEther("0.001"), maxCalls: 510, validUntil: Math.floor(Date.now() / 1000) + 180 * 86400 };
const unsigned = buildDelegation({ delegator, bot, ...LIMITS });
const typedData = delegationTypedData(unsigned);
const big = (_, v) => (typeof v === "bigint" ? v.toString() : v);
const token = crypto.randomBytes(16).toString("hex"); // one per server run; the signature is the real check
let state = "open"; // open -> checking -> saved

if (fs.existsSync(out)) {
  console.error(`${out} already exists; move it away first (an old permission stays valid on-chain until disabled)`);
  process.exit(2);
}

/** Simulates one observation through the signed permission in the next block's context. */
async function simulate(delegation) {
  const c = client(rpc);
  const n = await c.getBlockNumber();
  const block = await c.getBlock({ blockNumber: n });
  const s = await survey(c, n, delegator);
  const sid = s.enabled.find((k) => s.now[k] > 0);
  if (!sid) return "no bird in any sanctuary to simulate with; try again in a minute";
  const call = buildCall({ sid, bid: s.now[sid], fee: s.fee, maxFeeWei: LIMITS.maxPerCallWei, delegation });
  try {
    await c.call({ account: bot, ...call, blockNumber: n, blockOverrides: { number: n + 1n, time: block.timestamp + 12n }, stateOverride: [
      { address: delegator, code: concat(["0xef0100", STATELESS_DELEGATOR]), balance: parseEther("1") },
      { address: bot, balance: parseEther("0.1") },
    ] });
    return null;
  } catch (e) {
    return (e.shortMessage || e.message).split("\n")[0];
  }
}

/** What the live wallet still needs, for the success message. */
async function readiness() {
  const c = client(rpc);
  const code = (await c.getCode({ address: delegator })) || "0x";
  const upgraded = code.toLowerCase() === concat(["0xef0100", STATELESS_DELEGATOR]).toLowerCase();
  const bal = await c.getBalance({ address: delegator });
  return `${upgraded ? "The wallet is upgraded." : "The wallet is NOT upgraded yet (see README, Going live step 2); the bot will wait until it is."} It holds ${formatEther(bal)} ETH.`;
}

const page = `<!doctype html><meta charset="utf-8"><title>Birds bot permission</title>
<style>body{font:15px/1.5 system-ui;max-width:640px;margin:40px auto;padding:0 16px;background:#fff;color:#111}
button{font:inherit;padding:8px 14px}pre{background:#f4f4f4;padding:10px;white-space:pre-wrap;word-break:break-all}
@media(prefers-color-scheme:dark){body{background:#111;color:#eee}pre{background:#222}}</style>
<h1>Birds bot permission</h1>
<p>Signs a permission (no transaction, no gas) letting bot <code>${bot}</code> call <b>observe()</b> on Birds Observations as <code>${delegator}</code>.</p>
<ul><li>Only contract 0xCF24…bEB45, only observe()</li>
<li>At most ${formatEther(LIMITS.maxPerCallWei)} ETH per call, ${formatEther(LIMITS.maxTotalWei)} ETH in total, ${LIMITS.maxCalls} calls</li>
<li>Expires ${new Date(LIMITS.validUntil * 1000).toISOString().slice(0, 10)}</li></ul>
<button id=go>Connect wallet and sign</button><pre id=out></pre>
<script>
const out = (t) => (document.getElementById("out").textContent += t + "\\n");
document.getElementById("go").onclick = async () => {
  try {
    const [acct] = await ethereum.request({ method: "eth_requestAccounts" });
    if (acct.toLowerCase() !== "${delegator.toLowerCase()}") return out("Wrong account selected: " + acct + ". Switch to ${delegator}.");
    const td = await (await fetch("/typed-data")).text();
    const sig = await ethereum.request({ method: "eth_signTypedData_v4", params: [acct, td] });
    out("signed, checking...");
    out(await (await fetch("/signature", { method: "POST", headers: { "x-token": "${token}" }, body: sig })).text());
  } catch (e) { out("error: " + (e.message || e)); }
};
</script>`;

const server = http.createServer(async (req, res) => {
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("content-security-policy", "frame-ancestors 'none'");
  try {
    // Loopback only, and only when addressed as loopback (no DNS rebinding).
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host || "")) { res.statusCode = 403; return res.end("forbidden"); }
    if (req.url === "/typed-data") return res.end(JSON.stringify(typedData, big));
    if (req.url === "/signature" && req.method === "POST") {
      if (req.headers["x-token"] !== token) { res.statusCode = 403; return res.end("forbidden"); }
      if (state !== "open") return res.end(state === "saved" ? "A permission was already saved." : "Another signature is being checked.");
      state = "checking"; // claimed before any await, so one submission is checked at a time
      try {
        let sig = "";
        for await (const ch of req) {
          sig += ch;
          if (sig.length > 400) { state = "open"; res.statusCode = 413; res.end("too large"); return req.destroy(); }
        }
        sig = sig.trim();
        if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) { state = "open"; return res.end("That is not a signature. Not saved."); }
        const signer = await recoverTypedDataAddress({ ...typedData, signature: sig });
        if (signer !== delegator) { state = "open"; return res.end(`Signature is from ${signer}, not ${delegator}. Not saved.`); }
        const delegation = { ...unsigned, signature: sig };
        await checkDelegation(delegation, { delegator, bot, maxPerCallWei: LIMITS.maxPerCallWei, maxTotalWei: LIMITS.maxTotalWei, maxCalls: LIMITS.maxCalls, now: Math.floor(Date.now() / 1000), maxValidUntil: LIMITS.validUntil });
        const failure = await simulate(delegation);
        if (failure) { state = "open"; return res.end(`The simulated observation through this permission failed: ${failure}. Not saved; you can sign again.`); }
        fs.writeFileSync(out, toJSON(delegation), { mode: 0o600, flag: "wx" });
        state = "saved";
      } catch (e) {
        if (state !== "saved") state = "open";
        throw e;
      }
      console.log(`saved ${out}`);
      res.end(`Saved ${out}. A simulated observation through it succeeded. ${await readiness().catch(() => "")} You can close this tab.`);
      return server.close();
    }
    res.setHeader("content-type", "text/html");
    return res.end(page);
  } catch (e) {
    res.statusCode = 500;
    return res.end("error: " + e.message);
  }
}).listen(PORT, "127.0.0.1", () => console.log(`open http://127.0.0.1:${PORT}  (bot ${bot}, delegator ${delegator})`));
