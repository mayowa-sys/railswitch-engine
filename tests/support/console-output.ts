import { vi } from 'vitest';

/** Everything written to the logs from now on, as one searchable string. */
export function captureLogs(): () => string {
  const spies = (['debug', 'info', 'log', 'warn', 'error'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => undefined),
  );
  return () => JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
}
