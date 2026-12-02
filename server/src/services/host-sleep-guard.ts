import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { logger } from "../middleware/logger.js";

/**
 * Keeps a macOS host awake while this server drives runs (COR-6296).
 *
 * A host on `pmset sleep 1` idle-sleeps between powernap DarkWakes. The server,
 * its agents and the embedded database all stop, but the wall clock that dates
 * controller leases keeps moving, so every live run wakes to an expired lease
 * and is cancelled as `Legacy controller lease lost`. One `caffeinate -i -s`
 * assertion is held while at least one run holds the guard. `-w` ties it to
 * this process, so a hard-killed server never leaves the host pinned awake.
 */
export interface HostSleepGuard {
  /** Hold the host awake; the returned release is idempotent. */
  hold(): () => void;
  holders(): number;
}

type Spawn = (command: string, args: string[], options: { stdio: "ignore" }) => Pick<ChildProcess, "on" | "kill" | "unref">;

export function createHostSleepGuard({ platform = process.platform, spawn = nodeSpawn as Spawn, pid = process.pid }: {
  platform?: NodeJS.Platform; spawn?: Spawn; pid?: number;
} = {}): HostSleepGuard {
  let holders = 0;
  let assertion: ReturnType<Spawn> | null = null;
  let failureLogged = false;
  const assertAwake = () => {
    if (platform !== "darwin" || assertion) return;
    try {
      const child = spawn("/usr/bin/caffeinate", ["-i", "-s", "-w", String(pid)], { stdio: "ignore" });
      child.on("error", error => {
        if (assertion === child) assertion = null;
        if (!failureLogged) logger.warn({ err: error }, "Could not hold the host awake for live runs");
        failureLogged = true;
      });
      // An assertion that exits while runs still hold the guard is taken again on the next hold.
      child.on("exit", () => { if (assertion === child) assertion = null; });
      child.unref();
      assertion = child;
    } catch (error) {
      if (!failureLogged) logger.warn({ err: error }, "Could not hold the host awake for live runs");
      failureLogged = true;
    }
  };
  return {
    hold() {
      holders += 1;
      assertAwake();
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        holders -= 1;
        if (holders > 0 || !assertion) return;
        const child = assertion;
        assertion = null;
        child.kill();
      };
    },
    holders: () => holders,
  };
}

export const hostSleepGuard = createHostSleepGuard();
