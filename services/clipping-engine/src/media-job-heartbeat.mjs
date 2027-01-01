export function startMediaJobHeartbeat(store, job, { intervalMs = 120_000, leaseSeconds = 900 } = {}) {
  let failure = null;
  let pending = Promise.resolve();
  const timer = setInterval(() => {
    pending = store.heartbeatClaimedJob({
      jobId: job.id,
      claimToken: job.claim_token,
      leaseSeconds,
    }).then((healthy) => {
      if (healthy !== true) throw new Error('Clipping media job lost its database claim.');
    }).catch((error) => { failure = error; });
  }, intervalMs);
  timer.unref?.();
  return {
    async assertHealthy() {
      await pending;
      if (failure) throw failure;
    },
    async stop() {
      clearInterval(timer);
      await pending;
    },
  };
}
