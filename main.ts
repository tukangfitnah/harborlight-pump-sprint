// Harborlight — entrypoint for the Pump.fun 6h Paper Sprint.
// Intent: selective early-launch entries, small capped stakes, fast exits,
// and an hourly profit-lock so a good hour is banked instead of given back.
// The replay harness executes this file with Node; all decision logic
// lives in strategy.ts and the protocol shim is vendored under vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { buildHarborlight } from './strategy.ts';

await runBot(buildHarborlight());
