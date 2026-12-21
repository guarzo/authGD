import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { freemem, loadavg, totalmem } from "node:os";

function readProc(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
}

function openSocketCount(): number | undefined {
  try {
    return readdirSync("/proc/self/fd").filter((fd) => {
      try {
        return readlinkSync(`/proc/self/fd/${fd}`).startsWith("socket:[");
      } catch {
        return false;
      }
    }).length;
  } catch {
    return undefined;
  }
}

export function fleetDiagnostic(error: unknown): Record<string, unknown> | undefined {
  if (!error || (typeof error !== "object" && typeof error !== "string"))
    return undefined;
  const candidate = error as { name?: unknown; code?: unknown; errno?: unknown };
  return {
    name: typeof candidate.name === "string" ? candidate.name : undefined,
    code: typeof candidate.code === "string" ? candidate.code : undefined,
    errno:
      typeof candidate.errno === "number" || typeof candidate.errno === "string"
        ? candidate.errno
        : undefined,
  };
}

let announced = false;
export function logFleetDiagnostic(
  event: string,
  details: Record<string, unknown> = {},
  includeResources = true,
) {
  const base = {
    tag: "fleet-e2e-diagnostic",
    at: new Date().toISOString(),
    event,
    pid: process.pid,
    ...details,
  };
  if (!includeResources) {
    console.error(JSON.stringify(base));
    return;
  }
  const memory = process.memoryUsage();
  console.error(
    JSON.stringify({
      ...base,
      ppid: process.ppid,
      uptime: process.uptime(),
      activeResources: process.getActiveResourcesInfo(),
      memory: {
        rss: memory.rss,
        heapUsed: memory.heapUsed,
        external: memory.external,
        systemFree: freemem(),
        systemTotal: totalmem(),
      },
      load: loadavg(),
      sockets: openSocketCount(),
      pressure: readProc("/proc/pressure/memory"),
      cgroupMemory: readProc("/sys/fs/cgroup/memory.current"),
      cgroupMemoryEvents: readProc("/sys/fs/cgroup/memory.events"),
      cgroupPids: readProc("/sys/fs/cgroup/pids.current"),
      cgroupPidsEvents: readProc("/sys/fs/cgroup/pids.events"),
      runner: process.env.RUNNER_NAME,
    }),
  );
}

export function announceFleetDiagnostics(component: string) {
  if (announced) return;
  announced = true;
  logFleetDiagnostic("process.start", {
    component,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
  });
}
