import { rmSync } from 'node:fs';
import { config, resolvePath } from '../config.js';

// Loaded before every test file (`npm test`). The files run at the same time, each in its own process: with one data
// folder for all of them, a limit or an upload one test had just saved was there for another to trip over.
config.dataDir = `${config.dataDir}/${process.pid}`;
const folder = resolvePath(config.dataDir); // now: a test may move config.dataDir into a folder below it
process.on('exit', () => rmSync(folder, { recursive: true, force: true }));
