/** The effect depends on selection and eligibility, never on a list-array refresh. */
export function startProjectPolling(
  refresh: () => Promise<unknown>,
  isVisible: () => boolean = () => document.visibilityState === "visible",
) {
  let inFlight = false;
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped || inFlight || !isVisible()) return;
    inFlight = true;
    void refresh().then(
      () => { inFlight = false; },
      () => { inFlight = false; },
    );
  }, 5000);
  return () => { stopped = true; clearInterval(timer); };
}
