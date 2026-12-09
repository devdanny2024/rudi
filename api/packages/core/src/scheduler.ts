export type Job = { name: string; everyMs: number; run: () => void | Promise<void> };

export function createScheduler(jobs: Job[]) {
  const timers: NodeJS.Timeout[] = [];
  const runJob = async (j: Job) => {
    try {
      await j.run();
    } catch (e) {
      console.error(`[job:${j.name}]`, e);
    }
  };
  return {
    start() {
      for (const j of jobs) {
        const t = setInterval(() => void runJob(j), j.everyMs);
        t.unref();
        timers.push(t);
      }
    },
    stop() {
      timers.forEach(clearInterval);
      timers.length = 0;
    },
    /** For tests and admin tooling. */
    async runNow(name?: string) {
      for (const j of jobs) if (!name || j.name === name) await runJob(j);
    },
  };
}
