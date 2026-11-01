// Creates a private key file (mode 600, never overwrites) and prints its address.
// usage: node scripts/new-key.mjs state/bot.key
import fs from "node:fs";
import path from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const file = process.argv[2];
if (!file) { console.error("usage: node scripts/new-key.mjs <file>"); process.exit(2); }
fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true, mode: 0o700 });
const key = generatePrivateKey();
fs.writeFileSync(file, key, { mode: 0o600, flag: "wx" });
console.log(`${file}: ${privateKeyToAccount(key).address}`);
