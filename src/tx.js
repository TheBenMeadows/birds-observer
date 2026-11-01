// The one transaction this bot can build, and the check of the permission it relies on.
import { encodeFunctionData, getAddress, parseAbi, recoverTypedDataAddress } from "viem";
import { OBSERVATIONS } from "./constants.js";
import { DELEGATION_MANAGER, OBSERVE_SELECTOR, delegationTypedData, env, redeemData } from "./delegation.js";

const obsAbi = parseAbi(["function observe(uint8 sanctuaryId, uint8 expectedBirdId, uint256 maxFeeWei) payable"]);

export const observeData = (sid, bid, maxFeeWei) =>
  encodeFunctionData({ abi: obsAbi, functionName: "observe", args: [sid, bid, maxFeeWei] });

/**
 * Direct mode: observe() from the bot's own wallet, which pays the fee.
 * Delegated mode: DelegationManager runs observe() as the delegator (whose credit it
 * becomes, and who pays the fee); the bot pays only gas.
 */
export function buildCall({ sid, bid, fee, maxFeeWei, delegation }) {
  const call = observeData(sid, bid, maxFeeWei);
  if (!delegation) return { to: OBSERVATIONS, data: call, value: fee };
  return { to: DELEGATION_MANAGER, data: redeemData(delegation, call, fee), value: 0n };
}

// JSON keeps bigints as decimal strings; the caveat terms are hex already.
export function reviveDelegation(json) {
  const d = typeof json === "string" ? JSON.parse(json) : json;
  return { ...d, salt: BigInt(d.salt), caveats: d.caveats.map((c) => ({ ...c, args: c.args ?? "0x" })) };
}

const word = (hex) => BigInt(hex);
const enforcer = (name) => getAddress(env.caveatEnforcers[name]);

/**
 * Refuses a permission that is wider than this bot should hold: it must be signed by
 * this delegator for this bot, allow only observe() on the Observations contract, and
 * cap the value per call, the total value, the number of calls and the time, each at or
 * below the limits given. Returns the caps it found.
 */
export async function checkDelegation(d, { delegator, bot, maxPerCallWei, maxTotalWei, maxCalls, now, maxValidUntil }) {
  const fail = (m) => { throw new Error(`delegation refused: ${m}`); };
  if (!d || !d.signature || d.signature === "0x") fail("missing or unsigned");
  if (getAddress(d.delegator) !== getAddress(delegator)) fail(`delegator is ${d.delegator}, expected ${delegator}`);
  if (getAddress(d.delegate) !== getAddress(bot)) fail(`delegate is ${d.delegate}, expected the bot ${bot}`);
  if (BigInt(d.authority) !== (1n << 256n) - 1n) fail("not a root delegation");
  const signer = await recoverTypedDataAddress({ ...delegationTypedData(d), signature: d.signature }).catch(() => null);
  if (!signer || getAddress(signer) !== getAddress(delegator)) fail(`signature is not from ${delegator}`);
  const terms = {};
  for (const c of d.caveats) {
    const name = Object.keys(env.caveatEnforcers).find((k) => enforcer(k) === getAddress(c.enforcer));
    if (!name) fail(`unknown caveat enforcer ${c.enforcer}`);
    terms[name] = c.terms.toLowerCase();
  }
  if (terms.AllowedTargetsEnforcer !== OBSERVATIONS.toLowerCase()) fail("targets other than the Observations contract");
  if (terms.AllowedMethodsEnforcer !== OBSERVE_SELECTOR) fail("methods other than observe()");
  for (const need of ["ValueLteEnforcer", "NativeTokenTransferAmountEnforcer", "LimitedCallsEnforcer", "TimestampEnforcer"]) {
    if (!terms[need]) fail(`no ${need.replace("Enforcer", "")} cap`);
  }
  // TimestampEnforcer terms: uint128 valid-after, uint128 valid-before.
  const ts = terms.TimestampEnforcer.slice(2).padStart(64, "0");
  const caps = {
    perCallWei: word(terms.ValueLteEnforcer),
    totalWei: word(terms.NativeTokenTransferAmountEnforcer),
    calls: word(terms.LimitedCallsEnforcer),
    validAfter: Number(BigInt("0x" + ts.slice(0, 32))),
    validUntil: Number(BigInt("0x" + ts.slice(32))),
  };
  if (caps.perCallWei > maxPerCallWei) fail(`per-call value cap ${caps.perCallWei} is above ${maxPerCallWei}`);
  if (caps.totalWei > maxTotalWei) fail(`total value cap ${caps.totalWei} is above ${maxTotalWei}`);
  if (caps.calls > BigInt(maxCalls)) fail(`call cap ${caps.calls} is above ${maxCalls}`);
  // A zero valid-before means no expiry to the enforcer.
  if (caps.validUntil === 0 || caps.validUntil > maxValidUntil) fail(`expiry ${caps.validUntil} is missing or later than ${maxValidUntil}`);
  if (now !== undefined && caps.validUntil <= now) fail(`the permission expired at ${caps.validUntil}`);
  if (now !== undefined && caps.validAfter > now) fail(`the permission is not valid until ${caps.validAfter}`);
  return caps;
}
