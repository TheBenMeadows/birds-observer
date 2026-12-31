# birds-observer

[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/TheBenMeadows/birds-observer/badge)](https://scorecard.dev/viewer/?uri=github.com/TheBenMeadows/birds-observer)

Collects Birds observation pairs (Birds by [Jules](https://x.com/nicedayJules) and [Mungi](https://x.com/mungimungimungi), https://birds.app) without buying duplicates, using a one-block-ahead forecast of the sanctuary layout and bundles that relays only offer for one block. A long-running Node service for an always-on host. How the forecast works and why it saves money: https://thebenmeadows.com/blog/birds-planner/. The forecast and its check against the chain: https://github.com/TheBenMeadows/birds-forecast.

Unaudited. The keys it uses are hot, and it spends real ETH when `LIVE` is set. Run the dry runs first and read what they plan.

## How it works

On each new block N the service:

1. Settles what it sent earlier. A bundle offered for block T missed if, at the current head (T or later), the bot's transaction count has not moved past its nonce; once the count moves, the receipt of whichever transaction it signed for that nonce decides what was spent, and nothing new is sent until that receipt is visible.
2. Reads the game at block N: the sanctuaries, the epoch, the fee (one multicall) and which pairs the observing wallet holds (one `balanceOfBatch`), both pinned to block N.
3. Forecasts the layout an observation in block N + 1 would produce. The seed is `keccak256(blockhash(N) ++ Observations address ++ epoch + 1)`, so the layout is known one block ahead (`src/predict.js`).
4. Decides (`src/policy.js`):
   - **observe** a pair it does not hold, but only when the layout it leaves behind still has a pair it needs (the last pair is exempt);
   - **move** (off by default, `MAX_MOVES`): pay for a duplicate to reshuffle when nothing needed is in front of it and the next layout has something;
   - otherwise **wait**. The current layout changes only when someone observes, but the forecast changes every block, so a needed pair that would leave a dead end usually becomes usable within a few blocks.
5. Checks the guards: migration cooldown, fee cap, next block's maximum base fee, spend cap, the bot's balance, and in delegated mode the wallet's 7702 code and the permission's expiry.
6. Simulates the transaction in block N + 1's context, signs it, records it in the state file, and sends it with `eth_sendBundle` for block N + 1 to Flashbots, BuilderNet, Titan and beaverbuild. Relays drop a bundle that misses its block or would revert, so it costs nothing (but see the trust assumption below).

**Trust assumption.** The one-block target is a relay policy, not part of the transaction. A relay that kept a signed transaction could publish it later, until the bot's nonce moves past it. The service keeps every transaction signed for the open nonce and accounts for whichever lands, but such a late transaction can buy a pair the policy no longer wanted and is charged after the spend-cap check, so it can take spending past `SPEND_CAP_ETH` by one fee plus its gas.

**No duplicates, with conditions.** Pairs held are read from the chain each block. If tokens are transferred out of the observing wallet, the bot will buy those pairs again; if another process or a person observes from the same wallet at the same time, both can buy the same pair.

Cost of a full set from an empty wallet: 500 fees at 0.00044154 ETH (0.221 ETH) plus gas. A direct observation used 125,963 to 143,063 gas in the live tests (0.000043 to 0.000049 ETH at 0.34 gwei), so about 0.022 to 0.025 ETH for 500; gas through a delegated wallet is roughly three times that. Budget about 0.25 ETH.

## Modes

- **Direct**: the bot key observes and pays the fees; the tokens mint to the bot address.
- **Delegated**: observations are made as `DELEGATOR` (your main wallet), which pays the fees and receives the tokens; the bot key pays only gas. The wallet is upgraded with EIP-7702 to MetaMask's stateless delegator (`0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B`, delegation framework v1.3.0) and signs one permission that MetaMask's DelegationManager (`0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3`) enforces on-chain: only `observe()` on Birds Observations, at most 0.001 ETH per call, 0.25 ETH in total, 510 calls, 180 days. At start the service checks the permission's signature and refuses one wider than that: per-call value above `MAX_FEE_ETH`, total above `SPEND_CAP_ETH`, more than 1,000 calls, or an expiry more than a year out (`checkDelegation` in `src/tx.js`). Delegated mode has been dry-run only; the live test was direct.

Contracts (mainnet): Birds `0x75de5Bc35248026faBcb2382Cf322Bc79dFD1A8C`, Birds Observations `0xCF24e99e8706fF84F90e92e73aD644a1e17bEB45`.

## Configuration

Environment only; keys are read from files (mode 600), never from the command line. Relative paths are resolved from the repo root. `deploy/birds-observer.env.example` lists the variables; the systemd unit loads it, and for a manual run export them in the shell.

| Variable | Default | Meaning |
|---|---|---|
| `RPC_URL` | publicnode | Read RPC. Every decision is only as good as this endpoint; a dedicated one is better |
| `LIVE` | unset | Sends only when set to `yes-send-real-transactions`; anything else is a dry run |
| `BOT_KEY_FILE` | throwaway in a dry run | Key that signs the transactions and pays gas |
| `AUTH_KEY_FILE` | throwaway | Key that signs bundle requests (identifies the sender to relays, holds nothing) |
| `DELEGATOR`, `DELEGATION_FILE` | unset | Both set = delegated mode; both unset = direct mode |
| `STATE_FILE` | `state/birds-observer.json` | Open nonce and its transactions, spend, counters; one process per file. Keep it: deleting it resets the spend cap and the move count |
| `KILL_FILE` | `state/STOP` | While it exists no new bundle is sent (checked before the decision and again just before sending) |
| `RELAYS` | the four above | Comma-separated `eth_sendBundle` endpoints |
| `MAX_FEE_ETH` | 0.001 | Passed to `observe()` as `maxFeeWei`; the contract refuses a higher fee |
| `PRIORITY_GWEI` | 0.3 | Builder tip |
| `MAX_BASE_GWEI` | 3 | No send if the next block's base fee could exceed this |
| `SPEND_CAP_ETH` | 0.3 | Fees + gas across the run; the service exits before a send that could pass it |
| `MAX_OBSERVATIONS` | 0 (no limit) | Exit after this many new pairs, for a test run |
| `MAX_MOVES` | 0 | Paid duplicates allowed to reshuffle a layout with nothing needed in it |
| `OBSERVE_AS`, `MAX_BLOCKS` | unset | Dry run only: count another wallet's pairs; stop after N blocks |

The service exits 0 when it is done or cannot continue (full set, birds departed, permission expired or its calls used up, spend cap, bot balance too low, `MAX_OBSERVATIONS`) and 78 when the operator has to fix something: a configuration error, an unreadable state file, 20 minutes with every block failing (usually the RPC), or a nonce used for 50 blocks with no receipt for any transaction the bot signed (the message says what to check).

## Commands

Node 22 or later.

```
npm ci --ignore-scripts
npm test                                   # policy tests
npm run dry-run                            # direct mode, 5 blocks, throwaway key
OBSERVE_AS=0xADDRESS npm run dry-run       # as an existing collector
npm run dry-run-delegated                  # permission checks + 3 blocks of the service in delegated mode
node scripts/new-key.mjs state/bot.key     # new key file, mode 600; prints the address (run from the repo)
node scripts/check-upgrade.mjs 0xWALLET    # is the wallet delegated to the stateless delegator?
node scripts/sign-server.mjs 0xBOT 0xWALLET   # http://127.0.0.1:8812, sign the permission in your wallet
```

The dry runs force dry mode. Each logs one JSON line per block: the layout now and next, the decision, and for an observe or move the gas, worst-case cost, nonce and the hash of the transaction it would have sent.

## Going live (delegated mode)

Each step that moves funds or changes the wallet is a separate decision.

1. `node scripts/new-key.mjs state/bot.key` and `node scripts/new-key.mjs state/auth.key`. Back up the bot key; note its address.
2. Upgrade your main wallet to the stateless delegator (`0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B`). MetaMask's "Switch to smart account" does this; Foundry's `cast send --auth` can too. Rabby cannot sign a 7702 authorization yet (RabbyHub/Rabby#3102) but keeps working with an upgraded wallet. Check with `node scripts/check-upgrade.mjs 0xWALLET`.
3. `node scripts/sign-server.mjs 0xBOT 0xWALLET`, open http://127.0.0.1:8812 and sign. The server checks the signer and the scope, simulates one observation through the permission, writes `state/delegation.json` (mode 600, never overwriting) and exits. The simulation supplies the upgrade and ETH itself, so it proves the signature, not the wallet's readiness; the success message says whether the wallet is upgraded and what it holds.
4. Copy `deploy/birds-observer.env.example` to `deploy/birds-observer.env`, set `DELEGATOR`, `chmod 600` it, and run the service with `LIVE` unset for a while. Read the log.
5. Fund: about 0.23 ETH in the main wallet for fees, and gas for the bot address (about 0.07 ETH covers 500 delegated observations at 0.34 gwei; more if gas rises).
6. Set `LIVE=yes-send-real-transactions` and restart.

Direct mode skips steps 2 and 3: delete both delegation lines from the env file and fund the bot address with about 0.25 ETH. A short test first is cheap: `MAX_OBSERVATIONS=5` exits after five new pairs.

## Running on an always-on host

`deploy/birds-observer.service` is a systemd user unit: clone to `~/birds-observer`, `npm ci --ignore-scripts`, put the keys, permission and env file in place, then follow the install lines at the top of the unit. It restarts after a crash and stays stopped after a clean exit or a configuration error. Logs: `journalctl --user -u birds-observer -f`.

## Stopping

- `touch state/STOP`: no new bundle is sent; one already sent can still land in its block. Remove the file to resume.
- `systemctl --user stop birds-observer`.
- Revoke the permission on-chain: `disableDelegation` on the DelegationManager, from the main wallet. `state/delegation.json` together with the bot key can spend up to the permission's caps on observations credited to the main wallet; keep both private.
- Undo the 7702 upgrade (MetaMask: switch back to a regular account). The service sees the missing code and stops sending.

Progress: `https://birds-app-klkn6.ondigitalocean.app/api/v1/participation/observers` reports `uniquePairs` per address.

## License

MIT (see LICENSE). It covers this code, not the artists' names, contracts or work.
