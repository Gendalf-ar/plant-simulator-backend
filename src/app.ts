import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Friends } from './friends.ts';
import { isReminders } from './reminders.ts';
import type { Reminders } from './reminders.ts';
import { isSaveData } from './saves.ts';
import type { Saves } from './saves.ts';
import { serveStatic } from './staticFiles.ts';
import { verifyInitData } from './telegram.ts';

const MAX_BODY_BYTES = 512 * 1024;
/** Запросов в минуту от одного игрока */
const RATE_LIMIT = 120;

export interface AppOptions {
  saves: Saves;
  reminders: Reminders;
  friends: Friends;
  /** Ссылка-приглашение или null, пока бот не на связи */
  getInviteUrl?: (code: string) => string | null;
  botToken: string;
  staticDir?: string;
  allowedOrigins?: string[];
}

class HttpError extends Error {
  status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

const sendJson = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

const readJson = async (req: IncomingMessage): Promise<any> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    // Остаток тела дочитываем, но не храним: иначе клиент увидит обрыв связи вместо ответа
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    else if (size > MAX_BODY_BYTES * 8) req.destroy();
  }
  if (size > MAX_BODY_BYTES) throw new HttpError(413, 'too_large');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad_json');
  }
};

export const createApp = ({ saves, reminders, friends, getInviteUrl = () => null, botToken, staticDir, allowedOrigins = [] }: AppOptions) => {
  let requests = new Map<number, number>();
  const resetLimits = setInterval(() => { requests = new Map(); }, 60_000);
  resetLimits.unref();

  const authorize = (req: IncomingMessage): number => {
    const [scheme, initData] = (req.headers.authorization ?? '').split(/ (.*)/s);
    const user = scheme === 'tma' && initData ? verifyInitData(initData, botToken) : null;
    if (!user) throw new HttpError(401, 'unauthorized');
    const playerId = user.id;
    const count = (requests.get(playerId) ?? 0) + 1;
    requests.set(playerId, count);
    if (count > RATE_LIMIT) throw new HttpError(429, 'too_many_requests');
    friends.remember(playerId, user.name);
    return playerId;
  };

  const handleSave = async (req: IncomingMessage, res: ServerResponse) => {
    const playerId = authorize(req);
    if (req.method === 'GET') {
      sendJson(res, 200, { save: saves.get(playerId) });
      return;
    }
    if (req.method !== 'PUT') throw new HttpError(405, 'method_not_allowed');

    const body = await readJson(req);
    const { baseRevision, device, data, reminders: plan = [] } = body ?? {};
    if (!Number.isSafeInteger(baseRevision) || baseRevision < 0 || typeof device !== 'string' || !device || device.length > 64 || !isSaveData(data) || !isReminders(plan)) {
      throw new HttpError(400, 'bad_save');
    }
    const revision = saves.put(playerId, baseRevision, device, data);
    if (revision === null) {
      sendJson(res, 409, { save: saves.get(playerId) });
      return;
    }
    reminders.plan(playerId, plan);
    if (Number(data.game.state.profile.totalHarvests) >= 1) friends.rewardInviter(playerId);
    sendJson(res, 200, { revision });
  };

  const handleFriends = (req: IncomingMessage, res: ServerResponse, friendshipId?: number) => {
    const playerId = authorize(req);
    if (friendshipId !== undefined) {
      if (req.method !== 'DELETE') throw new HttpError(405, 'method_not_allowed');
      if (!friends.remove(playerId, friendshipId)) throw new HttpError(404, 'not_found');
    } else if (req.method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed');
    }
    const code = friends.getInviteCode(playerId);
    sendJson(res, 200, {
      inviteUrl: code && getInviteUrl(code),
      friends: friends.list(playerId),
      gifts: friends.listGifts(playerId),
    });
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const pathname = (req.url ?? '/').split('?')[0];
    const origin = req.headers.origin;
    if (origin && allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Methods': 'GET, PUT, DELETE',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
          'Access-Control-Max-Age': '86400',
        }).end();
        return;
      }
    }

    if (pathname === '/api/health') return sendJson(res, 200, { ok: true });
    if (pathname === '/api/save') return handleSave(req, res);
    const friendsPath = /^\/api\/friends(?:\/(\d{1,15}))?$/.exec(pathname);
    if (friendsPath) return handleFriends(req, res, friendsPath[1] ? Number(friendsPath[1]) : undefined);
    if (!pathname.startsWith('/api/') && staticDir && (req.method === 'GET' || req.method === 'HEAD')) {
      if (await serveStatic(staticDir, pathname, req, res)) return;
    }
    throw new HttpError(404, 'not_found');
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      const known = error instanceof HttpError;
      if (!known && !req.destroyed) console.error(error);
      if (res.headersSent) res.destroy();
      else sendJson(res, known ? error.status : 500, { error: known ? error.message : 'internal' });
    });
  });
  server.on('close', () => clearInterval(resetLimits));
  return server;
};
