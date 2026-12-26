import type { IncomingMessage } from 'node:http';

/** Считает обращения за минуту и говорит, не вышел ли ключ за предел */
export const createLimit = (perMinute: number) => {
  let counts = new Map<string | number, number>();
  const timer = setInterval(() => { counts = new Map(); }, 60_000);
  timer.unref();
  return {
    allow(key: string | number): boolean {
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return count <= perMinute;
    },
    stop: () => clearInterval(timer),
  };
};

/** Адрес посетителя. Перед сервером стоит Tailscale или Caddy, настоящий адрес они дописывают последним */
export const getClientAddress = (req: IncomingMessage): string => {
  const forwarded = req.headers['x-forwarded-for'];
  const last = String(forwarded ?? '').split(',').at(-1)!.trim();
  return last || (req.socket.remoteAddress ?? '');
};
