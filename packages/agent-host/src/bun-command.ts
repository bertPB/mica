import { devNull } from "node:os";

/**
 * Bun for a process that starts in somebody's repository. By itself Bun runs the
 * `preload` of a `bunfig.toml` there and takes over its `.env`.
 */
export const BUN_IN_REPOSITORY = [process.execPath, `--config=${devNull}`, "--no-env-file"];
