// Paper-only entrypoint; strategy in strategy.ts, kit SDK vendored byte for byte.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';
await runBot(createStrategy());
