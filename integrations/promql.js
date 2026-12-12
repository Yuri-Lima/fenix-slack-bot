// The one place PromQL and LogQL pieces are written and results are read: escaping, the matchers Fenix uses,
// and a sample's value. Pure, no I/O (the client is integrations/grafana.js), so tests that fake Grafana keep them.

import { escapeRegExp } from '../utils/helpers.js';

/**
 * A value escaped for a PromQL/LogQL string (`"…"`).
 * @param {string} value
 * @returns {string}
 */
export const q = (value) => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/**
 * A value escaped for a regex matcher (`=~"…"`): regex characters made literal, then quoted.
 * @param {string} value
 * @returns {string}
 */
export const re = (value) => q(escapeRegExp(value));

/**
 * The `instance="…"` matcher for a host (node_exporter and postgres_exporter label servers by instance).
 * @param {string} host
 * @returns {string}
 */
export const instance = (host) => `instance="${q(host)}"`;

/** Filesystems that hold data (tmpfs, ramfs and EFI partitions left out). */
export const REAL_FS = 'fstype!~"tmpfs|ramfs|vfat"';

/**
 * The first sample's value as a number, or null when there is none.
 * @param {import('./grafana.js').PromSample[] | null | undefined} samples
 * @returns {number | null}
 */
export const firstValue = (samples) => (samples?.[0] ? Number(samples[0].value[1]) : null);
