// Surge Rider: a paper-trading bot for make.fun's "Pump.fun Bot Sprint: Make Bot And Win".
// The grader runs `node main.ts`; the strategy lives in strategy.ts and the SDK shim is the
// kit's sdk/ts/makefun-bot.ts, vendored byte for byte into vendor/.
//
// Wiring only lives here: the hello handshake, the per-slot batch callback and the done
// callback are all owned by the vendored runner, and this file just hands it the strategy
// the replay grades. Keeping the entrypoint thin means every trading decision is visible
// in strategy.ts, where it can be reviewed on its own.

// How a run flows: the runner reads a hello message first (seed, capital, caps, fees),
// then one batch per slot. Each batch carries that slot's chain events, reserve marks,
// the fills of orders sent earlier, and the account. Our onBatch answers each batch
// with the orders for that slot, which fill two slots later (the harness latency), and
// a done message closes the run after the final flatten. No clock, no randomness, no
// network: the same batches always produce the same orders.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
