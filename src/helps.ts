import type { DatabaseSync } from 'node:sqlite';
import { listGardens } from './gardens.ts';
import type { Garden } from './gardens.ts';
import type { Save } from './saves.ts';
import { TROUBLES } from './tips.ts';

const HOUR_MS = 3600 * 1000;
/** Одного друга можно поливать раз в день. Чуть меньше суток, чтобы время полива не сползало */
const SAME_FRIEND_MS = 20 * HOUR_MS;
/** Сколько друзей можно полить за день */
export const HELPS_PER_DAY = 5;
/** Сколько раз за день могут полить один сад */
export const HELPS_PER_GARDEN = 5;
/** Помнить дольше незачем: столько помощи не накопится даже за долгий перерыв в игре */
const KEEP_MS = 60 * 24 * HOUR_MS;
const MAX_REWARD_LEVEL = 25;

/** Помощь в том виде, в каком её получает игра: своя или чужая */
export interface Help {
  /** Время помощи в миллисекундах. Растёт с каждой записью, поэтому игра помнит только последнюю */
  id: number;
  /** guest – игрок полил друга, host – друг полил игрока */
  role: 'guest' | 'host';
  coins: number;
  friendName: string;
}

export type HelpResult = 'helped' | 'wait' | 'limit' | 'full' | 'empty';

/** Монеты растут с уровнем, чтобы помогать было приятно и новичку, и опытному */
const getCoins = (level: number) => 10 + 5 * Math.min(MAX_REWARD_LEVEL, Math.max(1, Math.floor(level) || 1));

const PLANT_STAGES = ['seed', 'sprout', 'vegetative', 'flowering', 'fruiting'];
const VARIETIES = ['tomato', 'pepper', 'cucumber', 'weed', 'cactus', 'strawberry', 'basil', 'mint', 'sunflower'];
const DISEASES = ['phytophthora', 'mildew', 'aphids', 'mites', 'whitefly'];
const DECOR_PLACES = ['view', 'fence', 'path', 'wall', 'rug', 'garland', 'left', 'right'];
const SEASONS = ['spring', 'summer', 'autumn', 'winter'];
/** Что из оборудования видно в саду */
const VISIBLE_EQUIPMENT = ['boxId', 'potId', 'substrateId', 'lightId', 'exhaustId', 'variableExhaustId', 'filterId', 'fanId', 'humidifierId', 'coolerId', 'heaterId', 'co2GeneratorId', 'autoWaterId', 'autoFertilizerId', 'timerId', 'sensorTempId', 'sensorHumidityId', 'sensorCo2Id'];
/** Что показывают датчики в гостях. Числа пришли из чужого сохранения, поэтому держим их в пределах */
const CLIMATE = { temperature: [-40, 60], humidity: [0, 100], co2: [0, 5000] } as const;
const MAX_NAME = 40;

type Data = Record<string, unknown>;
const toObject = (value: unknown): Data => (typeof value === 'object' && value !== null ? (value as Data) : {});
const toId = (value: unknown): string | null => (typeof value === 'string' && /^[\w-]{1,64}$/.test(value) ? value : null);
const toPercent = (value: unknown): number => (typeof value === 'number' && value >= 0 ? Math.min(100, Math.round(value)) : 0);
const pickIds = (source: Data, keys: string[]) =>
  Object.fromEntries(keys.flatMap((key) => (toId(source[key]) ? [[key, toId(source[key])]] : [])));

/** Растения, которые можно показать другу */
const pickPlants = ({ plants }: Garden): Data[] =>
  plants.filter((p) =>
    toId(p.strainId) && VARIETIES.includes(String(p.variety)) && PLANT_STAGES.includes(String(p.stage)));

/** Что беспокоит растение. Старые версии игры этого не присылали, тогда видны только болезни */
const getTroubles = ({ troubles, diseases }: Data): string[] => {
  const known = Array.isArray(troubles) ? troubles : diseases;
  return TROUBLES.filter((t) => Array.isArray(known) && known.includes(t));
};

/** Растение, на которое смотрит друг. Счёт общий: сначала первый сад, за ним второй. undefined, если растения уже нет */
export const findPlant = (save: Pick<Save, 'data'>, index: unknown): { plantId: string; troubles: string[] } | undefined => {
  const plant = Number.isSafeInteger(index) ? listGardens(save.data).flatMap(pickPlants)[index as number] : undefined;
  const plantId = toId(plant?.plantId);
  return plant && plantId ? { plantId, troubles: getTroubles(plant) } : undefined;
};

/**
 * Сад для показа другу. Сохранение писал телефон хозяина, поэтому берём только нужное и проверяем каждое поле:
 * монеты, вещи и остальной прогресс друг не увидит
 */
export const describeGarden = (save: Pick<Save, 'data'>, isWatered: boolean, getAdvised: (plantId: unknown) => string[] = () => []) => {
  const { data } = save;
  const game = toObject(data.game.state);
  const ownNames = new Map(
    (Array.isArray(game.ownStrains) ? game.ownStrains : []).map(toObject).map((s) => [s.id, String(s.name ?? '').slice(0, MAX_NAME)])
  );
  const [first, second] = listGardens(data);
  const showPlants = (garden: Garden) => pickPlants(garden).map((p) => {
    const strainId = toId(p.strainId)!;
    return {
      strainId,
      ownName: ownNames.get(strainId) || null,
      variety: p.variety,
      stage: p.stage,
      progress: toPercent(p.progress),
      health: toPercent(p.health),
      waterLevel: isWatered ? 100 : toPercent(p.waterLevel),
      diseases: DISEASES.filter((d) => Array.isArray(p.diseases) && p.diseases.includes(d)),
      // Политому растению о засухе уже не скажешь
      troubles: getTroubles(p).filter((t) => !isWatered || t !== 'dry'),
      advised: getAdvised(p.plantId),
      ...pickIds(p, ['potId', 'substrateId']),
    };
  });
  return {
    plants: showPlants(first),
    equipment: pickIds(first.equipment, VISIBLE_EQUIPMENT),
    climate: pickClimate(first),
    ...(second && { second: { plants: showPlants(second), equipment: pickIds(second.equipment, VISIBLE_EQUIPMENT), climate: pickClimate(second) } }),
    decor: pickIds(toObject(game.decor), DECOR_PLACES),
    frame: toId(game.frame),
    season: SEASONS.includes(String(game.season)) ? game.season : 'spring',
    day: Number.isSafeInteger(game.day) ? game.day : 1,
  };
};

const pickClimate = ({ climate }: Garden) =>
  Object.fromEntries(Object.entries(CLIMATE).flatMap(([key, [min, max]]) => {
    const value = climate[key];
    return typeof value === 'number' && Number.isFinite(value) ? [[key, Math.round(Math.min(max, Math.max(min, value)) * 10) / 10]] : [];
  }));

/** Полив в гостях. Чужое сохранение сервер не меняет: игра хозяина сама поливает растения, когда узнаёт о помощи */
export const createHelps = (db: DatabaseSync) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS helps (
      -- Время помощи, миллисекунды
      id INTEGER PRIMARY KEY,
      guest_id INTEGER NOT NULL,
      host_id INTEGER NOT NULL,
      guest_coins INTEGER NOT NULL,
      host_coins INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS helps_by_guest ON helps (guest_id);
    CREATE INDEX IF NOT EXISTS helps_by_host ON helps (host_id);
  `);
  const lastId = db.prepare('SELECT max(id) AS id FROM helps');
  const insert = db.prepare('INSERT INTO helps VALUES (?, ?, ?, ?, ?)');
  const forget = db.prepare('DELETE FROM helps WHERE id < ?');
  const lastPair = db.prepare('SELECT max(id) AS id FROM helps WHERE guest_id = ? AND host_id = ?');
  const lastHost = db.prepare('SELECT max(id) AS id FROM helps WHERE host_id = ?');
  const countGuest = db.prepare('SELECT count(*) AS n FROM helps WHERE guest_id = ? AND id > ?');
  const countHost = db.prepare('SELECT count(*) AS n FROM helps WHERE host_id = ? AND id > ?');
  const listMine = db.prepare(`
    SELECT h.id, iif(h.guest_id = :id, 'guest', 'host') AS role,
      iif(h.guest_id = :id, h.guest_coins, h.host_coins) AS coins, coalesce(p.name, 'Игрок') AS name
    FROM helps h LEFT JOIN players p ON p.player_id = iif(h.guest_id = :id, h.host_id, h.guest_id)
    WHERE h.guest_id = :id OR h.host_id = :id ORDER BY h.id
  `);

  /** Когда этого друга можно полить снова. null – уже можно */
  const getNextAt = (guestId: number, hostId: number, nowMs = Date.now()): number | null => {
    const nextAt = Number(lastPair.get(guestId, hostId)!.id ?? -Infinity) + SAME_FRIEND_MS;
    return nextAt > nowMs ? nextAt : null;
  };
  const getLeft = (guestId: number, nowMs = Date.now()): number =>
    Math.max(0, HELPS_PER_DAY - Number(countGuest.get(guestId, nowMs - SAME_FRIEND_MS)!.n));

  return {
    getNextAt,
    getLeft,

    list: (playerId: number): Help[] =>
      listMine.all({ id: playerId }).map((row) => ({
        id: Number(row.id), role: row.role as Help['role'], coins: Number(row.coins), friendName: String(row.name),
      })),

    /** Полили ли сад после последней записи хозяина: тогда на показе растения уже политы */
    isWatered: (hostId: number, savedAt: number): boolean => Number(lastHost.get(hostId)!.id ?? 0) > savedAt,

    /** rewarded – false, если кто-то из двоих накручивал прогресс: полить можно, но без монет */
    help(guest: { id: number; level: number }, host: { id: number; level: number; plants: number }, rewarded: boolean, nowMs = Date.now()): HelpResult {
      if (host.plants === 0) return 'empty';
      if (getNextAt(guest.id, host.id, nowMs)) return 'wait';
      if (getLeft(guest.id, nowMs) === 0) return 'limit';
      if (Number(countHost.get(host.id, nowMs - SAME_FRIEND_MS)!.n) >= HELPS_PER_GARDEN) return 'full';
      forget.run(nowMs - KEEP_MS);
      const id = Math.max(nowMs, Number(lastId.get()!.id ?? 0) + 1);
      insert.run(id, guest.id, host.id, rewarded ? getCoins(guest.level) : 0, rewarded ? getCoins(host.level) : 0);
      return 'helped';
    },
  };
};
