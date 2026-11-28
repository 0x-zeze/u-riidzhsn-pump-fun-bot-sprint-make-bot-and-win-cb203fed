// Entrypoint executed by the grader via `node /bot/main.ts` under the agent-fun/replay/v2 protocol.
// The shim handles the hello message, drives the per-slot batch loop, and submits orders keyed by slot numbers.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
