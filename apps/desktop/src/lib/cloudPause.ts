/**
 * How long to wait before asking Suneiro Cloud again by itself after `failures` earlier failures in a row:
 * 1 s, doubled with every failure up to 4 min, plus up to a quarter so that many apps don't ask in step.
 */
export const cloudPause = (failures: number) => Math.min(1000 * 2 ** failures, 240_000) * (1 + Math.random() / 4);
