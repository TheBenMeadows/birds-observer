#!/usr/bin/env node
// birds-observer: collects Birds observation pairs, one block at a time.
//
// On each new block N it settles what it sent earlier, reads the state at N, forecasts the
// layout an observation in block N + 1 would produce (from N's hash), asks the policy what
// to do, simulates the transaction in N + 1's block context, and sends it as a bundle that
// relays only offer for block N + 1. One process per state file.
//
// Dry run by default: everything except the send. Configuration is environment only
// (keys are read from files, never from the command line); see README.md.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { concat, formatEther, formatGwei, getAddress, isAddress, keccak256, parseEther, parseGwei } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { client, survey } from "../src/chain.js";
import { decide } from "../src/policy.js";
import { occupants, seedFor } from "../src/predict.js";
import { buildCall, checkDelegation, reviveDelegation } from "../src/tx.js";
import { sendBundle, DEFAULT_RELAYS } from "../src/bundle.js";
import { STATELESS_DELEGATOR } from "../src/delegation.js";
import * as ledger from "../src/ledger.js";
import { settle, STUCK_BLOCKS } from "../src/settle.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const inRoot = (p) => path.resolve(root, p);
const env = process.env;
// Written synchronously, so the last line before an exit is not lost when stdout is a pipe.
const log = (o) => fs.writeSync(1, JSON.stringify({ t: new Date().toISOString(), ...o }, (_, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");
const EXIT_CONFIG = 78; // configuration or state the operator must fix: the systemd unit does not restart on it
const die = (m, code = EXIT_CONFIG) => { log({ event: "fatal", error: m }); process.exit(code); };
const end = (o) => { log({ ...o, action: "end" }); process.exit(0); };
const config = (what, f) => { try { return f(); } catch (e) { die(`${what}: ${(e.shortMessage || e.message).split("\n")[0]}`); } };
const address = (name) => {
  if (!env[name]) return null;
  if (!isAddress(env[name])) die(`${name} is not an address: ${env[name]}`);
  return getAddress(env[name]);
};
const cfg = config("configuration", () => ({
  rpc: env.RPC_URL || "https://ethereum-rpc.publicnode.com",
  live: env.LIVE === "yes-send-real-transactions",
  stateFile: inRoot(env.STATE_FILE || "state/birds-observer.json"),
  killFile: inRoot(env.KILL_FILE || "state/STOP"),
  relays: env.RELAYS ? env.RELAYS.split(",") : DEFAULT_RELAYS,
  maxFeeWei: parseEther(env.MAX_FEE_ETH || "0.001"),        // observation fee ceiling, passed to observe()
  priority: parseGwei(env.PRIORITY_GWEI || "0.3"),          // tip to the builder
  maxBase: parseGwei(env.MAX_BASE_GWEI || "3"),             // no send if the next base fee can exceed this
  spendCap: parseEther(env.SPEND_CAP_ETH || "0.3"),         // fees + gas, across the whole run
  maxMoves: Number(env.MAX_MOVES || "0"),                   // paid duplicates allowed to reshuffle (opt-in)
  maxObservations: Number(env.MAX_OBSERVATIONS || "0"),    // stop after this many new pairs (0 = no limit)
  delegator: address("DELEGATOR"),
  delegationFile: env.DELEGATION_FILE ? inRoot(env.DELEGATION_FILE) : null,
  observeAs: address("OBSERVE_AS"), // dry run only: count this wallet's pairs
  maxBlocks: Number(env.MAX_BLOCKS || "0"),                 // dry run only: stop after this many blocks
}));
// Gas limits used when estimation is not possible (it runs in block N's context, where a
// cooldown that ends by N + 1 still applies). Measured use: about 126,000-143,000 direct.
const FALLBACK_GAS = { direct: 200_000n, delegated: 600_000n };


function readKey(file, what) {
  const st = config(`${what} file`, () => fs.statSync(file));
  if (st.mode & 0o077) die(`${what} file ${file} must be mode 600`);
  const k = fs.readFileSync(file, "utf8").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) die(`${what} file ${file} does not hold a private key`);
  return k;
}

// Keys: the bot key pays gas (and fees in direct mode); the auth key only signs bundle requests.
if (cfg.live && !env.BOT_KEY_FILE) die("LIVE needs BOT_KEY_FILE");
const bot = privateKeyToAccount(env.BOT_KEY_FILE ? readKey(inRoot(env.BOT_KEY_FILE), "bot key") : generatePrivateKey());
const auth = privateKeyToAccount(env.AUTH_KEY_FILE ? readKey(inRoot(env.AUTH_KEY_FILE), "auth key") : generatePrivateKey());

let delegation = null, caps = null;
if (cfg.delegator || cfg.delegationFile) {
  if (!cfg.delegator || !cfg.delegationFile) die("delegated mode needs both DELEGATOR and DELEGATION_FILE");
  delegation = config("DELEGATION_FILE", () => reviveDelegation(fs.readFileSync(cfg.delegationFile, "utf8")));
  try {
    caps = await checkDelegation(delegation, {
      delegator: cfg.delegator, bot: bot.address, maxPerCallWei: cfg.maxFeeWei,
      maxTotalWei: cfg.spendCap, maxCalls: 1000, now: Math.floor(Date.now() / 1000), maxValidUntil: Math.floor(Date.now() / 1000) + 366 * 86400,
    });
  } catch (e) { die(e.message); }
  log({ event: "delegation", ...caps });
}
const observer = delegation ? cfg.delegator : cfg.live ? bot.address : (cfg.observeAs || bot.address);
const mode = delegation ? "delegated" : "direct";

fs.mkdirSync(path.dirname(cfg.stateFile), { recursive: true });
config("lock", () => ledger.lock(cfg.stateFile));
const state = config("STATE_FILE", () => ledger.load(cfg.stateFile));
if (state.pending) {
  // Older state files kept one transaction in "pending"; it becomes the open nonce.
  const p = state.pending;
  state.open = { nonce: p.nonce, txs: [{ hash: p.hash, target: p.target, action: p.action, sid: p.sid, bid: p.bid, fee: p.fee, missed: false }] };
  delete state.pending;
  ledger.save(cfg.stateFile, state);
}
const c = client(cfg.rpc);

// In a dry run nothing is funded or upgraded; give the simulation what a live run would have.
const overrides = cfg.live ? undefined : [
  { address: bot.address, balance: parseEther("1") },
  ...(delegation ? [{ address: cfg.delegator, balance: parseEther("1"), code: concat(["0xef0100", STATELESS_DELEGATOR]) }] : []),
];

log({ event: "start", live: cfg.live, mode, observer, bot: bot.address, relays: cfg.relays, openNonce: state.open?.nonce, openTxs: state.open?.txs.length });

const receiptOrNull = (hash) => c.getTransactionReceipt({ hash }).catch((e) => {
  if (e.name === "TransactionReceiptNotFoundError") return null;
  throw e; // an RPC failure is not evidence either way; the block is retried
});

// An RPC that failed or does not support a request is not evidence about the chain.
const TRANSPORT = ["HttpRequestError", "TimeoutError", "MethodNotSupportedRpcError", "MethodNotFoundRpcError", "InvalidParamsRpcError", "LimitExceededRpcError"];
const isTransport = (e) => Boolean(e?.walk?.((x) => TRANSPORT.includes(x?.name)));

/** Settles the open nonce (src/settle.js); returns its status. */
async function reconcile(n) {
  const o = state.open;
  if (!o) return "clear";
  if (n < o.txs.at(-1).target) return "waiting";
  const count = await c.getTransactionCount({ address: bot.address, blockNumber: BigInt(n) });
  const { status, changed, events } = await settle(state, { n, count, receipt: receiptOrNull });
  if (changed) ledger.save(cfg.stateFile, state);
  for (const e of events) log(e.gasWei === undefined ? e : { ...e, gasEth: formatEther(e.gasWei), gasWei: undefined });
  if (status === "stuck") {
    die(`nonce ${o.nonce} has been used for ${STUCK_BLOCKS} blocks, but none of the ${o.txs.length} transactions this bot signed for it has a receipt. Look up the bot address on a block explorer. If one of them landed, the RPC has not indexed it: restart later or use another RPC_URL. If something else used the key, stop that, add its cost to spentWei in ${cfg.stateFile}, delete "open" there, and restart.`);
  }
  return status;
}

async function onBlock(n) {
  if (!cfg.live) state.open = null; // nothing is ever sent in a dry run
  if ((await reconcile(n)) !== "clear") return;
  if (caps && state.observed + state.moves >= Number(caps.calls)) end({ block: n, why: `the permission's ${caps.calls} calls are used up` });
  if (cfg.maxObservations && state.observed >= cfg.maxObservations) end({ block: n, why: `MAX_OBSERVATIONS ${cfg.maxObservations} reached`, spentEth: formatEther(BigInt(state.spentWei)) });
  if (fs.existsSync(cfg.killFile)) return log({ block: n, action: "stopped", why: `kill file ${cfg.killFile} exists` });

  const block = await c.getBlock({ blockNumber: BigInt(n) });
  const nextTs = block.timestamp + 12n;
  if (caps && nextTs >= BigInt(caps.validUntil)) end({ block: n, why: "the permission has expired" });
  if (delegation && cfg.live) {
    const code = (await c.getCode({ address: cfg.delegator, blockNumber: block.number })) || "0x";
    if (code.toLowerCase() !== concat(["0xef0100", STATELESS_DELEGATOR]).toLowerCase()) return log({ block: n, action: "wait", why: `${cfg.delegator} is not delegated to the stateless delegator (code ${code.slice(0, 48)})` });
  }
  const s = await survey(c, block.number, observer);
  if (s.departed) end({ block: n, why: "birds departed" });

  const next = occupants(seedFor(block.hash, s.epochIndex + 1n), s.enabled);
  const d = decide({ now: s.now, next, held: s.held, total: s.total, movesLeft: cfg.maxMoves - state.moves });
  const base = { block: n, target: n + 1, held: s.held.size, now: s.now, next, ...d };
  if (d.action === "done") end(base);
  if (d.action === "wait") return log(base);

  // Guards before anything is signed.
  if (nextTs < s.epochTimestamp + s.cooldown) return log({ ...base, action: "wait", why: "migration cooldown" });
  if (s.fee > cfg.maxFeeWei) return log({ ...base, action: "wait", why: `fee ${formatEther(s.fee)} above MAX_FEE_ETH` });
  const nextBaseMax = (block.baseFeePerGas * 9n) / 8n; // the base fee rises at most 12.5% per block
  if (nextBaseMax > cfg.maxBase) return log({ ...base, action: "wait", why: `next base fee may reach ${formatGwei(nextBaseMax)} gwei, above MAX_BASE_GWEI` });

  const maxFeePerGas = block.baseFeePerGas * 2n + cfg.priority;
  if (cfg.live) {
    // Checked before simulating, so a short balance ends the run instead of reading as a revert.
    const need = FALLBACK_GAS[mode] * maxFeePerGas + (delegation ? 0n : s.fee);
    const have = await c.getBalance({ address: bot.address, blockNumber: block.number });
    if (have < need) end({ ...base, why: `bot ${bot.address} holds ${formatEther(have)} ETH, needs ${formatEther(need)} to send` });
  }

  // Simulate in the context of block N + 1, where the transaction would execute.
  const call = buildCall({ sid: d.sid, bid: d.bid, fee: s.fee, maxFeeWei: cfg.maxFeeWei, delegation });
  const sim = { account: bot.address, ...call, blockNumber: block.number, stateOverride: overrides };
  try {
    await c.call({ ...sim, blockOverrides: { number: block.number + 1n, time: nextTs } });
  } catch (e) {
    if (isTransport(e)) throw e;
    return log({ ...base, action: "wait", why: `simulation reverted: ${(e.shortMessage || e.message).split("\n")[0]}` });
  }
  const gas = await c.estimateGas(sim).then((g) => (g * 12n) / 10n).catch((e) => {
    if (isTransport(e)) throw e;
    return FALLBACK_GAS[mode];
  });
  const worst = gas * maxFeePerGas + s.fee;
  if (BigInt(state.spentWei) + worst > cfg.spendCap) end({ ...base, why: `SPEND_CAP_ETH would be exceeded (spent ${formatEther(BigInt(state.spentWei))})` });

  const nonce = state.open ? state.open.nonce : await c.getTransactionCount({ address: bot.address, blockNumber: block.number });
  const signed = await bot.signTransaction({ ...call, chainId: 1, type: "eip1559", nonce, gas, maxFeePerGas, maxPriorityFeePerGas: cfg.priority });
  const hash = keccak256(signed);
  const plan = { ...base, gas, worstEth: formatEther(worst), nonce, hash };

  if (!cfg.live) return log({ ...plan, sent: false, why: `${d.why}; dry run, bundle not sent` });
  if (fs.existsSync(cfg.killFile)) return log({ block: n, action: "stopped", why: `kill file ${cfg.killFile} exists` });

  const tx = { hash, target: n + 1, action: d.action, sid: d.sid, bid: d.bid, fee: String(s.fee), missed: false };
  state.open = state.open ? { ...state.open, txs: [...state.open.txs, tx] } : { nonce, txs: [tx] };
  state.sent += 1;
  ledger.save(cfg.stateFile, state); // recorded before sending, so a crash cannot forget it
  const results = await sendBundle({ relays: cfg.relays, auth, signedTx: signed, targetBlock: n + 1 });
  log({ ...plan, sent: true, relays: results });
}

// Poll for new heads; a slow block never runs twice and never overlaps the next.
let last = 0, busy = false, seen = 0, lastOk = Date.now();
const MAX_FAILING_MS = 20 * 60 * 1000; // no block handled for this long while errors repeat: stop
async function tick() {
  if (busy) return;
  busy = true;
  try {
    const n = Number(await c.getBlockNumber({ cacheTime: 0 }));
    if (n > last) {
      if (last && n > last + 1) log({ event: "skipped-blocks", from: last + 1, to: n - 1 });
      last = n;
      await onBlock(n);
      lastOk = Date.now();
      seen += 1;
      if (cfg.maxBlocks && !cfg.live && seen >= cfg.maxBlocks) { log({ event: "dry-run-finished", blocks: seen }); process.exit(0); }
    }
  } catch (e) {
    const error = (e.shortMessage || e.message).split("\n")[0];
    log({ event: "error", error });
    if (Date.now() - lastOk > MAX_FAILING_MS) die(`no block handled for ${MAX_FAILING_MS / 60000} minutes; last error: ${error}. Check RPC_URL.`);
  } finally {
    busy = false;
  }
}
setInterval(tick, 1000);
tick();
process.on("SIGTERM", () => { log({ event: "stop", signal: "SIGTERM" }); process.exit(0); });
process.on("SIGINT", () => { log({ event: "stop", signal: "SIGINT" }); process.exit(0); });
