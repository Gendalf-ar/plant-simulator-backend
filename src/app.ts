import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { parseAd, parseSchedule } from './ads.ts';
import type { Ads } from './ads.ts';
import type { Channel, ChannelRewards } from './channels.ts';
import { parseSettings } from './contest.ts';
import type { Contest } from './contest.ts';
import type { DevMode } from './devMode.ts';
import { getLevel } from './fairness.ts';
import type { Fairness } from './fairness.ts';
import type { Friends } from './friends.ts';
import type { PlayerGardens } from './playerGardens.ts';
import { listAllPlants } from './gardens.ts';
import { describeGarden, findPlant } from './helps.ts';
import { getApplied } from './journal.ts';
import type { Journal } from './journal.ts';
import type { Market, Trader } from './market.ts';
import { isReminders } from './reminders.ts';
import type { Reminders } from './reminders.ts';
import { parseCode } from './rarity.ts';
import type { Rarity } from './rarity.ts';
import type { Wheel } from './wheel.ts';
import { createLimit, getClientAddress } from './requestLimit.ts';
import { isSaveData } from './saves.ts';
import type { Saves } from './saves.ts';
import type { Stats } from './stats.ts';
import { serveStatic } from './staticFiles.ts';
import { verifyInitData } from './telegram.ts';

const MAX_BODY_BYTES = 512 * 1024;
/** Запросов в минуту от одного игрока */
const RATE_LIMIT = 120;
/** Запросов в минуту с одного адреса. Много, потому что у мобильного оператора один адрес на сотни игроков */
const ADDRESS_LIMIT = 3000;

/** Проверок подписки в минуту: каждая – запрос к Telegram, а он ограничивает бота */
const CHANNEL_LIMIT = 10;

const SECURITY_HEADERS = {
  // Игра берёт всё со своего адреса. Встраивать её может только Telegram
  'Content-Security-Policy': [
    "default-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org",
  ].join('; '),
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
};

export interface AppOptions {
  saves: Saves;
  reminders: Reminders;
  friends: Friends;
  fairness: Fairness;
  stats: Stats;
  channelRewards: ChannelRewards;
  ads: Ads;
  contest: Contest;
  rarity: Rarity;
  /** Сделки и выдачи: сад, в котором последних нет, сервер не примет */
  journal: Journal;
  market: Market;
  wheel: Wheel;
  /** Пробный сад: режим разработчика и бета-режим */
  devMode: DevMode;
  /** Сады всех игроков. Их видит только владелец, без этой части страницы нет ни у кого */
  playerGardens?: PlayerGardens;
  /** Номер владельца в Telegram: только он управляет рекламой и включает режим разработчика */
  ownerId?: number;
  /** Каналы, подписку на которые бот может проверить */
  getChannels?: () => Channel[];
  isSubscribed?: (channel: string, playerId: number) => Promise<boolean>;
  /** Удаляет все данные игрока */
  removePlayer: (playerId: number) => void;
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

export const createApp = ({
  saves, reminders, friends, fairness, stats, channelRewards, ads, contest, rarity, journal, market, wheel, ownerId, devMode, playerGardens, removePlayer, botToken, staticDir, allowedOrigins = [],
  getInviteUrl = () => null, getChannels = () => [], isSubscribed = async () => false,
}: AppOptions) => {
  const playerLimit = createLimit(RATE_LIMIT);
  const addressLimit = createLimit(ADDRESS_LIMIT);
  const channelLimit = createLimit(CHANNEL_LIMIT);

  const authorize = (req: IncomingMessage) => {
    const [scheme, initData] = (req.headers.authorization ?? '').split(/ (.*)/s);
    const user = scheme === 'tma' && initData ? verifyInitData(initData, botToken) : null;
    if (!user) throw new HttpError(401, 'unauthorized');
    const playerId = user.id;
    if (!playerLimit.allow(playerId)) throw new HttpError(429, 'too_many_requests');
    return { playerId, name: user.name };
  };

  const handleSave = async (req: IncomingMessage, res: ServerResponse) => {
    const { playerId, name } = authorize(req);
    friends.remember(playerId, name);
    if (req.method === 'GET') {
      stats.visit(playerId);
      market.sweep();
      sendJson(res, 200, { save: saves.get(playerId), journal: journal.getLast(playerId), isTester: devMode.isTester(playerId), now: Date.now() });
      return;
    }
    if (req.method !== 'PUT') throw new HttpError(405, 'method_not_allowed');

    const body = await readJson(req);
    const { baseRevision, device, data, reminders: plan = [], forced = false } = body ?? {};
    if (!Number.isSafeInteger(baseRevision) || baseRevision < 0 || typeof device !== 'string' || !device || device.length > 64 || !isSaveData(data) || !isReminders(plan)) {
      throw new HttpError(400, 'bad_save');
    }
    const previous = saves.get(playerId);
    // Старая версия игры не должна затереть сохранение новой
    const isOutdated = !!previous && data.game.version < previous.data.game.version;
    if (baseRevision !== (previous?.revision ?? 0) || isOutdated) {
      sendJson(res, 409, { save: previous, now: Date.now() });
      return;
    }
    const missed = journal.findMissed(playerId, data);
    if (missed) {
      journal.count(missed.rewindTo === undefined ? 'missed' : 'rewound');
      sendJson(res, 423, { ...missed, now: Date.now() });
      return;
    }
    // Запись пришлось применять через силу: вещи или монет в саду уже не было
    if (forced === true) journal.count('forced');
    const kind = devMode.classify(playerId, data, previous?.data ?? null);
    if (kind === 'alien') {
      sendJson(res, 422, { save: previous, now: Date.now() });
      return;
    }
    const isTrial = kind === 'trial';
    const dealCoins = journal.sumCoins(playerId, previous ? getApplied(previous.data) : 0, getApplied(data));
    const verdict = isTrial ? 'suspicious' : fairness.check(playerId, data, previous?.data ?? null, Date.now(), dealCoins);
    if (verdict === 'refused') {
      sendJson(res, 422, { save: previous, now: Date.now() });
      return;
    }
    if (!isTrial) devMode.forget(playerId);
    if (!isTrial) market.watch(playerId, data, previous?.data ?? null);
    const { profile } = data.game.state;
    // Уровень видят друзья, поэтому считаем его сами
    if (data.game.version > 4) profile.level = Math.min(profile.level, getLevel(data.game.version, profile.experience));
    const revision = saves.put(playerId, baseRevision, device, data);
    reminders.plan(playerId, plan);
    const isFair = verdict === 'fair';
    if (isFair) stats.addHarvests(playerId, data.game.state.profile.totalHarvests);
    if (isFair && previous) stats.addCoins(data.game.state.profile.coins - previous.data.game.state.profile.coins - dealCoins);
    if (isFair && data.game.state.profile.totalHarvests >= 1) friends.rewardInviter(playerId);
    if (isFair && fairness.isFair(playerId)) rarity.awardSave(playerId, data);
    sendJson(res, 200, { revision, now: Date.now() });
  };

  const describeFriends = (playerId: number) => {
    const code = friends.getInviteCode(playerId);
    return {
      inviteUrl: code && getInviteUrl(code),
      friends: friends.list(playerId),
      gifts: friends.listGifts(playerId),
      helps: friends.helps.list(playerId),
      helpsLeft: friends.helps.getLeft(playerId),
      tips: friends.tips.list(playerId),
      tipsLeft: friends.tips.getLeft(playerId),
    };
  };

  const handleFriends = (req: IncomingMessage, res: ServerResponse, friendshipId?: number) => {
    const { playerId, name } = authorize(req);
    friends.remember(playerId, name);
    if (friendshipId !== undefined) {
      if (req.method !== 'DELETE') throw new HttpError(405, 'method_not_allowed');
      if (!friends.remove(playerId, friendshipId)) throw new HttpError(404, 'not_found');
    } else if (req.method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed');
    }
    sendJson(res, 200, describeFriends(playerId));
  };

  /** Сад друга: посмотреть, полить и подсказать, что с растением. Доступен только друзьям */
  const handleVisit = async (req: IncomingMessage, res: ServerResponse, friendshipId: number, action: string) => {
    const { playerId } = authorize(req);
    if (req.method !== (action === 'garden' ? 'GET' : 'PUT')) throw new HttpError(405, 'method_not_allowed');
    const friend = friends.getFriend(playerId, friendshipId);
    const save = friend && saves.get(friend.playerId);
    if (!save) throw new HttpError(404, 'not_found');
    if (action === 'garden') {
      const { level } = save.data.game.state.profile;
      const tips = friends.tips.list(friend.playerId);
      const getAdvised = (plantId: unknown) => friends.tips.getAdvised(tips, plantId);
      sendJson(res, 200, { name: friend.name, level, ...describeGarden(save, friends.helps.isWatered(friend.playerId, save.savedAt), getAdvised) });
      return;
    }
    if (action === 'tip') {
      const body = await readJson(req);
      const result = friends.tips.send(playerId, friend.playerId, findPlant(save, body?.plant), body?.trouble);
      sendJson(res, 200, { result, ...describeFriends(playerId) });
      return;
    }
    // Награды считаем по обычным садам, даже если кто-то сейчас в пробном
    const mine = devMode.getReal(playerId);
    const isRewarded = !!mine && fairness.isFair(playerId) && fairness.isFair(friend.playerId);
    const result = friends.helps.help(
      { id: playerId, level: mine?.game.state.profile.level ?? 1 },
      { id: friend.playerId, level: devMode.getReal(friend.playerId)!.game.state.profile.level, plants: listAllPlants(save.data).length },
      isRewarded,
    );
    if (result === 'helped' && isRewarded) rarity.awardHelp(playerId);
    sendJson(res, 200, { result, ...describeFriends(playerId) });
  };

  const handleChannels = async (req: IncomingMessage, res: ServerResponse, name?: string) => {
    const { playerId } = authorize(req);
    const channels = getChannels();
    if (name !== undefined) {
      if (req.method !== 'PUT') throw new HttpError(405, 'method_not_allowed');
      const channel = channels.find((c) => c.name === name);
      if (!channel) throw new HttpError(404, 'not_found');
      if (!channelLimit.allow(playerId)) throw new HttpError(429, 'too_many_requests');
      const subscribed = await isSubscribed(name, playerId).catch(() => {
        throw new HttpError(503, 'telegram_unavailable');
      });
      if (subscribed) channelRewards.reward(playerId, name);
    } else if (req.method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed');
    }
    sendJson(res, 200, { channels: channelRewards.list(playerId, channels) });
  };

  const handleAds = async (req: IncomingMessage, res: ServerResponse, id?: number) => {
    const { playerId } = authorize(req);
    if (id === undefined) {
      if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
      sendJson(res, 200, { ads: ads.listCurrent(), schedule: ads.getSchedule(), isOwner: playerId === ownerId });
      return;
    }
    if (req.method !== 'PUT') throw new HttpError(405, 'method_not_allowed');
    const { event } = (await readJson(req)) ?? {};
    if (event !== 'show' && event !== 'click') throw new HttpError(400, 'bad_event');
    // Владелец проверяет свои объявления, и отчёт от этого меняться не должен
    if (playerId !== ownerId) ads.count(id, event, playerId);
    sendJson(res, 200, { ok: true });
  };

  const handleContest = async (req: IncomingMessage, res: ServerResponse) => {
    const { playerId, name } = authorize(req);
    friends.remember(playerId, name);
    if (req.method === 'PUT') {
      const { hidden, settings } = (await readJson(req)) ?? {};
      if (typeof hidden === 'boolean') {
        contest.setHidden(playerId, hidden);
      } else {
        const parsed = parseSettings(settings);
        if (!parsed) throw new HttpError(400, 'bad_settings');
        // Турнир идёт между обычными садами. Попытки бета-тестера ждут его там
        if (playerId !== ownerId && devMode.isOn(playerId)) throw new HttpError(403, 'trial');
        if (!contest.press(playerId, parsed)) throw new HttpError(403, 'no_attempts');
        if (saves.get(playerId) && fairness.isFair(playerId)) rarity.awardContest(playerId);
      }
    } else if (req.method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed');
    }
    sendJson(res, 200, contest.describe(playerId));
  };

  /** Лавка редкостей: жетоны, покупки и подарочные коды */
  const handleRarity = async (req: IncomingMessage, res: ServerResponse) => {
    const { playerId } = authorize(req);
    if (req.method === 'GET') {
      sendJson(res, 200, rarity.describe(playerId));
      return;
    }
    if (req.method !== 'PUT') throw new HttpError(405, 'method_not_allowed');
    const { itemId, nonce, code } = (await readJson(req)) ?? {};
    if (code !== undefined) {
      const answer = rarity.useCode(playerId, code);
      sendJson(res, 200, { ...rarity.describe(playerId), code: answer });
      return;
    }
    if (!rarity.buy(playerId, itemId, nonce)) throw new HttpError(403, 'not_available');
    sendJson(res, 200, rarity.describe(playerId));
  };

  /** Колесо удачи: одно вращение в день и выбор главного приза */
  const handleWheel = async (req: IncomingMessage, res: ServerResponse) => {
    const { playerId } = authorize(req);
    const body = req.method === 'PUT' ? ((await readJson(req)) ?? {}) : null;
    if (!body && req.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
    const spinner = { id: playerId, data: saves.get(playerId)?.data ?? null, isFair: fairness.isFair(playerId), isTrial: devMode.isOn(playerId) };
    const result = body && (body.choose === undefined ? wheel.spin(spinner) : wheel.choose(spinner, body.choose));
    sendJson(res, 200, { ...wheel.describe(spinner), ...(result && { result }) });
  };

  const getTrader = (playerId: number): Trader => {
    const data = saves.get(playerId)?.data ?? null;
    return {
      id: playerId, data, isFair: fairness.isFair(playerId), since: fairness.getSince(playerId),
      isOwner: playerId === ownerId, isTrial: devMode.isOn(playerId),
    };
  };

  /** Барахолка. Пока она закрыта, игра узнаёт только об этом */
  const handleMarket = async (req: IncomingMessage, res: ServerResponse, lotId: number | null) => {
    const { playerId } = authorize(req);
    let result: string | undefined;
    if (req.method === 'PUT' && lotId === null) {
      const { itemId, strainId, complain, percent, nonce } = (await readJson(req)) ?? {};
      if (complain !== undefined) result = market.complain(getTrader(playerId), complain);
      else if (strainId !== undefined) result = market.listSeeds(getTrader(playerId), strainId, percent, nonce);
      else result = market.list(getTrader(playerId), itemId, percent, nonce);
    } else if (req.method === 'PUT') {
      result = market.buy(getTrader(playerId), lotId);
    } else if (req.method === 'DELETE' && lotId !== null) {
      result = market.cancel(playerId, lotId) ? 'ok' : 'gone';
    } else if (req.method !== 'GET' || lotId !== null) {
      throw new HttpError(405, 'method_not_allowed');
    }
    sendJson(res, 200, { ...market.describe(getTrader(playerId)), result });
  };

  /** Выключатель барахолки и список проверяющих. Остальным сервер отвечает так, будто этой страницы нет */
  const handleMarketAdmin = async (req: IncomingMessage, res: ServerResponse) => {
    const { playerId } = authorize(req);
    if (ownerId === undefined || playerId !== ownerId) throw new HttpError(404, 'not_found');
    if (req.method === 'PUT') {
      const { open, seeds, strainId, hidden, friendId, tester } = (await readJson(req)) ?? {};
      if (typeof open === 'boolean') {
        market.setOpen(open);
      } else if (typeof seeds === 'boolean') {
        market.setSeedsOpen(seeds);
      } else if (typeof strainId === 'string' && typeof hidden === 'boolean') {
        market.judge(strainId, hidden);
      } else {
        const friend = Number.isSafeInteger(friendId) ? friends.getFriend(playerId, friendId) : null;
        if (!friend || typeof tester !== 'boolean') throw new HttpError(400, 'bad_request');
        market.setTester(friend.playerId, tester);
      }
    } else if (req.method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed');
    }
    const report = market.report();
    sendJson(res, 200, {
      ...report,
      pairs: report.pairs.map(({ players, deals }) => ({ names: players.map((id) => friends.getName(id)), deals })),
      friends: friends.list(playerId).map(({ id, name }) => ({ id, name, isTester: market.isTester(friends.getFriend(playerId, id)!.playerId) })),
    });
  };

  /** Цифры игры. Остальным сервер отвечает так, будто этой страницы нет */
  const handleStats = (req: IncomingMessage, res: ServerResponse) => {
    const { playerId } = authorize(req);
    if (ownerId === undefined || playerId !== ownerId) throw new HttpError(404, 'not_found');
    if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
    sendJson(res, 200, stats.report(Date.now(), fairness.countCheaters()));
  };

  /** Сады игроков: список и просмотр, изменить ничего нельзя. Остальным сервер отвечает так, будто этой страницы нет */
  const handlePlayerGardens = (req: IncomingMessage, res: ServerResponse, key?: string) => {
    const { playerId } = authorize(req);
    if (ownerId === undefined || playerId !== ownerId || !playerGardens) throw new HttpError(404, 'not_found');
    if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
    if (key === undefined) return sendJson(res, 200, { players: playerGardens.list(), now: Date.now() });
    const player = playerGardens.find(key);
    const data = player && devMode.getReal(player.playerId);
    if (!data) throw new HttpError(404, 'not_found');
    const isWatered = friends.helps.isWatered(player.playerId, player.savedAt);
    sendJson(res, 200, { name: player.name, level: data.game.state.profile.level, ...describeGarden({ data }, isWatered) });
  };

  /** Подарочные коды владельца. Остальным сервер отвечает так, будто этой страницы нет */
  const handleCodes = async (req: IncomingMessage, res: ServerResponse, id: number | null) => {
    const { playerId } = authorize(req);
    if (ownerId === undefined || playerId !== ownerId) throw new HttpError(404, 'not_found');
    if (req.method === 'PUT' && id === null) {
      const input = parseCode(await readJson(req));
      if (!input) throw new HttpError(400, 'bad_code');
      if (!rarity.createCode(input)) throw new HttpError(400, 'too_many_codes');
    } else if (req.method === 'DELETE' && id !== null) {
      rarity.removeCode(id);
    } else if (req.method !== 'GET' || id !== null) {
      throw new HttpError(405, 'method_not_allowed');
    }
    sendJson(res, 200, rarity.listCodes());
  };

  // Картинки открыты всем: браузер загружает их без данных входа
  const handleAdImage = (req: IncomingMessage, res: ServerResponse, id: number) => {
    const image = req.method === 'GET' ? ads.getImage(id) : null;
    if (!image) throw new HttpError(404, 'not_found');
    res.writeHead(200, { 'Content-Type': image.type, 'Content-Length': image.data.length, 'Cache-Control': 'public, max-age=31536000, immutable' });
    res.end(image.data);
  };

  /** Управление рекламой. Остальным сервер отвечает так, будто этой страницы нет */
  const handleAdmin = async (req: IncomingMessage, res: ServerResponse, id: number | null) => {
    const { playerId } = authorize(req);
    if (ownerId === undefined || playerId !== ownerId) throw new HttpError(404, 'not_found');
    if (req.method === 'PUT') {
      const input = parseAd(await readJson(req));
      if (!input) throw new HttpError(400, 'bad_ad');
      if (!ads.save(id, input)) throw new HttpError(id === null ? 400 : 404, id === null ? 'too_many_ads' : 'not_found');
    } else if (req.method === 'DELETE' && id !== null) {
      ads.remove(id);
    } else if (req.method !== 'GET' || id !== null) {
      throw new HttpError(405, 'method_not_allowed');
    }
    sendJson(res, 200, { ads: ads.listAll(), schedule: ads.getSchedule() });
  };

  /** Частота показа рекламы, общая для всех объявлений */
  const handleAdSchedule = async (req: IncomingMessage, res: ServerResponse) => {
    const { playerId } = authorize(req);
    if (ownerId === undefined || playerId !== ownerId) throw new HttpError(404, 'not_found');
    if (req.method !== 'PUT') throw new HttpError(405, 'method_not_allowed');
    const schedule = parseSchedule(await readJson(req));
    if (!schedule) throw new HttpError(400, 'bad_schedule');
    ads.setSchedule(schedule);
    sendJson(res, 200, { schedule: ads.getSchedule() });
  };

  /** Включение и выключение пробного сада. Кому он не положен, тем сервер отвечает так, будто его нет */
  const handleTrial = (req: IncomingMessage, res: ServerResponse, isAllowed: (playerId: number) => boolean) => {
    const { playerId } = authorize(req);
    // Вернуться в свой сад можно и после того, как код удалили
    if (!isAllowed(playerId) && !(req.method === 'DELETE' && devMode.isOn(playerId))) throw new HttpError(404, 'not_found');
    if (req.method !== 'PUT' && req.method !== 'DELETE') throw new HttpError(405, 'method_not_allowed');
    const isDone = req.method === 'PUT' ? devMode.start(playerId) : devMode.stop(playerId);
    sendJson(res, isDone ? 200 : 409, { save: saves.get(playerId), now: Date.now() });
  };

  const handlePlayer = (req: IncomingMessage, res: ServerResponse) => {
    const { playerId } = authorize(req);
    if (req.method !== 'DELETE') throw new HttpError(405, 'method_not_allowed');
    removePlayer(playerId);
    sendJson(res, 200, { ok: true });
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const pathname = (req.url ?? '/').split('?')[0];
    for (const [header, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(header, value);
    if (pathname !== '/api/health' && !addressLimit.allow(getClientAddress(req))) throw new HttpError(429, 'too_many_requests');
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
    if (pathname === '/api/contest') return handleContest(req, res);
    if (pathname === '/api/rarity') return handleRarity(req, res);
    if (pathname === '/api/wheel') return handleWheel(req, res);
    const codesPath = /^\/api\/admin\/codes(?:\/(\d{1,15}))?$/.exec(pathname);
    if (codesPath) return handleCodes(req, res, codesPath[1] ? Number(codesPath[1]) : null);
    const marketPath = /^\/api\/market(?:\/(\d{1,15}))?$/.exec(pathname);
    if (marketPath) return handleMarket(req, res, marketPath[1] ? Number(marketPath[1]) : null);
    if (pathname === '/api/admin/market') return handleMarketAdmin(req, res);
    if (pathname === '/api/admin/stats') return handleStats(req, res);
    const gardensPath = /^\/api\/admin\/gardens(?:\/([0-9a-f]{24}))?$/.exec(pathname);
    if (gardensPath) return handlePlayerGardens(req, res, gardensPath[1]);
    if (pathname === '/api/admin/dev') return handleTrial(req, res, (playerId) => ownerId !== undefined && playerId === ownerId);
    if (pathname === '/api/beta') return handleTrial(req, res, devMode.isTester);
    if (pathname === '/api/me') return handlePlayer(req, res);
    const channelsPath = /^\/api\/channels(?:\/(\w{4,32}))?$/.exec(pathname);
    if (channelsPath) return handleChannels(req, res, channelsPath[1]);
    if (pathname === '/api/admin/ads/schedule') return handleAdSchedule(req, res);
    const adPath = /^\/api\/(admin\/)?ads(?:\/(\d{1,15})(\/image)?)?$/.exec(pathname);
    if (adPath) {
      const id = adPath[2] ? Number(adPath[2]) : undefined;
      if (adPath[3] && !adPath[1]) return handleAdImage(req, res, id!);
      if (!adPath[3]) return adPath[1] ? handleAdmin(req, res, id ?? null) : handleAds(req, res, id);
    }
    const visitPath = /^\/api\/friends\/(\d{1,15})\/(garden|help|tip)$/.exec(pathname);
    if (visitPath) return handleVisit(req, res, Number(visitPath[1]), visitPath[2]);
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
  // Медленные и брошенные соединения не должны занимать сервер
  server.headersTimeout = 15_000;
  server.requestTimeout = 60_000;
  server.maxConnections = 1000;
  server.on('close', () => {
    playerLimit.stop();
    addressLimit.stop();
    channelLimit.stop();
  });
  return server;
};
