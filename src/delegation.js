// The permission Ben's wallet signs once: the bot key may call observe() on the
// Birds Observations contract and nothing else, within the limits below.
// Built with MetaMask's delegation framework (v1.3.0 contracts on mainnet).
import { createDelegation, createExecution, ExecutionMode, getSmartAccountsEnvironment, contracts } from "@metamask/smart-accounts-kit";
import { encodeFunctionData, toFunctionSelector } from "viem";
import { SIGNABLE_DELEGATION_TYPED_DATA, toDelegationStruct } from "@metamask/smart-accounts-kit/utils";
import { OBSERVATIONS } from "./constants.js";

export const env = getSmartAccountsEnvironment(1);
export const DELEGATION_MANAGER = env.DelegationManager;
export const STATELESS_DELEGATOR = env.implementations.EIP7702StatelessDeleGatorImpl;
export const OBSERVE_SELECTOR = toFunctionSelector("observe(uint8,uint8,uint256)");

export function buildDelegation({ delegator, bot, maxTotalWei, maxPerCallWei, maxCalls, validUntil }) {
  return createDelegation({
    environment: env,
    from: delegator,
    to: bot,
    scope: {
      type: "functionCall",
      targets: [OBSERVATIONS],
      selectors: [OBSERVE_SELECTOR],
      valueLte: { maxValue: maxPerCallWei },
    },
    caveats: [
      { type: "nativeTokenTransferAmount", maxAmount: maxTotalWei },
      { type: "limitedCalls", limit: maxCalls },
      { type: "timestamp", afterThreshold: 0, beforeThreshold: validUntil },
    ],
  });
}

// Calldata for DelegationManager.redeemDelegations: run one observe() as the delegator.
export function redeemData(signedDelegation, observeCalldata, fee) {
  return contracts.DelegationManager.encode.redeemDelegations({
    delegations: [[signedDelegation]],
    modes: [ExecutionMode.SingleDefault],
    executions: [[createExecution({ target: OBSERVATIONS, value: fee, callData: observeCalldata })]],
  });
}

// Delegation JSON round-trip (bigints are not JSON-native).
export const toJSON = (d) => JSON.stringify(d, (_, v) => (typeof v === "bigint" ? v.toString() : v));
export const fromJSON = (s) => JSON.parse(s);

export { encodeFunctionData };

// The EIP-712 message a delegator signs for a delegation (its signature field is ignored).
export const delegationTypedData = (d) => ({
  domain: { chainId: 1, name: "DelegationManager", version: "1", verifyingContract: DELEGATION_MANAGER },
  types: SIGNABLE_DELEGATION_TYPED_DATA,
  primaryType: "Delegation",
  message: toDelegationStruct({ ...d, signature: "0x" }),
});
