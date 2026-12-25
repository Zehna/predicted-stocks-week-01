// Offline sandbox entrypoint for predicted-stocks-week-01 (Node 22.18+, stdlib only).
// Copies PREDICTED.json from MAKEFUN_BOT_DIR (/bot) to MAKEFUN_OUTPUT_DIR/PREDICTED.json (/output).
// No network access and env_secrets: false; live trading runs separately via node/bot.mjs.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const SRC = join(BOT_DIR, 'PREDICTED.json');
const DST = join(OUTPUT_DIR, 'PREDICTED.json');

if (!existsSync(SRC)) {
  console.error(`Missing bind file at ${SRC}`);
  process.exit(1);
}

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(SRC, DST);
} catch (err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Failed to copy PREDICTED.json from ${SRC} to ${DST}: ${message}`);
  process.exit(1);
}
