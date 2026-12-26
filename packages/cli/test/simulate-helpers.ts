import { vi } from 'vitest';

export function stubSimulationFetch(
  manifests: Readonly<Record<number, { status: number; body?: string }>>,
): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.startsWith('https://raw.githubusercontent.com/')) {
        const cycleId = Number(/cycle-(\d+)\.json/.exec(url)?.[1]);
        const response = manifests[cycleId] ?? { status: 404 };
        return {
          ok: response.status === 200,
          status: response.status,
          text: async () => response.body ?? '',
        };
      }
      if (url.startsWith('https://api.github.com/repos/')) {
        const cycleMatch = /cycle-(\d+)\.json/.exec(url);
        if (!cycleMatch) {
          return { ok: true, status: 200, json: async () => [] };
        }
        const cycleId = Number(cycleMatch[1]);
        const response = manifests[cycleId] ?? { status: 404 };
        return {
          ok: response.status === 200,
          status: response.status,
          text: async () => response.body ?? '',
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    }),
  );
}
