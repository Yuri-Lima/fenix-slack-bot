import { SessionStore } from './store.js';

export { threadKey } from './store.js';

/** The session store every listener and the agent share. */
export const sessionStore = new SessionStore();
