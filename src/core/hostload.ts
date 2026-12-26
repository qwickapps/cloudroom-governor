// Room on a machine. Account quota is not the only limit: a machine short of memory, deep in swap
// or with far more runnable work than CPU cores makes every thread on it slow and drops their
// connections. Optimus reads each machine it can (its own, today) and holds new agent work there
// until it has room again. Nothing running is ever stopped for this. A machine it can't read keeps
// today's behaviour: no reading, no hold.

/** What a machine reports; null where it can't tell. */
export interface HostPressure {
  /** Memory available to new work (Linux MemAvailable), as a share of all memory. */
  memAvailFrac: number | null;
  /** Swap in use, as a share of all swap; null with no swap. */
  swapUsedFrac: number | null;
  /** Memory available to new work in bytes. */
  memAvailBytes?: number | null;
  /** The 5-minute load average per CPU core. */
  loadPerCpu: number | null;
}

export interface HostRoom {
  tight: boolean;
  /** Why it is short of room, in plain words; null when it has room. */
  why: string | null;
}

// Short of room when any is true; room again only when all clear (so it doesn't flap).
const MEM_LOW = 0.1;
const MEM_OK = 0.2;
// Each is enough on its own: a 4 GB server with full swap stopped answering while neither a memory share nor the load average had moved (Dec 26).
const AVAIL_LOW = 1024 ** 3;
const AVAIL_OK = 1.5 * 1024 ** 3;
const SWAP_HIGH = 0.8;
const SWAP_OK = 0.7;
const LOAD_HIGH = 2.5;
const LOAD_OK = 1.5;

const pct = (x: number) => `${Math.round(x * 100)}%`;

/** Whether a machine is short of room, given whether it was last time. */
export function judgeRoom(p: HostPressure, wasTight: boolean): HostRoom {
  const mem = p.memAvailFrac;
  const swap = p.swapUsedFrac;
  const load = p.loadPerCpu;
  const reasons: string[] = [];
  const bytes = p.memAvailBytes ?? null;
  if (bytes !== null && bytes < (wasTight ? AVAIL_OK : AVAIL_LOW)) reasons.push(`only ${Math.round(bytes / 1024 ** 2)} MB of memory is free`);
  else if (mem !== null && mem < (wasTight ? MEM_OK : MEM_LOW)) reasons.push(`only ${pct(mem)} of its memory is free`);
  if (swap !== null && swap > (wasTight ? SWAP_OK : SWAP_HIGH)) reasons.push(`its swap is ${pct(swap)} full`);
  if (load !== null && load >= (wasTight ? LOAD_OK : LOAD_HIGH)) reasons.push(`it has ${load.toFixed(1)} times more work waiting than CPU cores`);
  if (!reasons.length) return { tight: false, why: null };
  const why = reasons.length > 1 ? `${reasons.slice(0, -1).join(', ')} and ${reasons[reasons.length - 1]}` : reasons[0]!;
  return { tight: true, why };
}

/** Parse Linux's /proc/meminfo into the two shares, or nulls where a field is missing. */
export function fromMeminfo(text: string): Pick<HostPressure, 'memAvailFrac' | 'swapUsedFrac' | 'memAvailBytes'> {
  const kb = (name: string) => {
    const m = new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(text);
    return m ? Number(m[1]) : null;
  };
  const total = kb('MemTotal');
  const avail = kb('MemAvailable');
  const swapTotal = kb('SwapTotal');
  const swapFree = kb('SwapFree');
  return {
    memAvailFrac: total && avail !== null ? Math.min(1, avail / total) : null,
    memAvailBytes: avail !== null ? avail * 1024 : null,
    swapUsedFrac: swapTotal && swapFree !== null ? Math.max(0, Math.min(1, (swapTotal - swapFree) / swapTotal)) : null,
  };
}
