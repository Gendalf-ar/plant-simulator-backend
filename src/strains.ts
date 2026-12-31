import type { SaveData } from './saves.ts';
import { SEED_POOLS } from './seedPools.ts';

/** Сорт игрока в том виде, в каком его получает покупатель. Те же поля, что в src/config/seeds/breeding.ts игры */
export interface SoldStrain {
  id: string;
  name: string;
  category: string;
  dna: Dna;
  ideal: object;
  motherId: string;
  fatherId: string;
  motherName: string;
  fatherName: string;
  generation: { kind: string; n: number };
  family: string;
  recurrent?: string;
  note: string;
  createdAt: number;
}

interface Dna {
  genes: Record<string, (number | string)[]>;
  base: { growth: number; level: number }[];
  auto: boolean[];
  habit?: string[];
  resin?: number[];
  form?: string[];
  scent?: string[];
  note?: string[];
}

/** Больше карточек в банке семян не помещается, как в игре */
export const MAX_OWN_STRAINS = 60;
/** 30 букв самого названия и номер, который игра добавляет братьям */
const MAX_NAME = 36;
const OWN_ID = /^([a-z]{3,20})-own-[a-z0-9]{6,24}$/;
/** Предки покупателю не достаются: от них остаются только имена */
const HIDDEN_PARENT = 'bred-';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const getPool = (category: unknown) => (typeof category === 'string' && Object.hasOwn(SEED_POOLS, category) ? SEED_POOLS[category] : null);
const isPairOf = (value: unknown, allowed: readonly unknown[]): boolean =>
  Array.isArray(value) && value.length === 2 && value.every((v) => allowed.includes(v));

/** Такие гены могли достаться от сортов игры. Выше того, что есть у них, при скрещивании не бывает */
const isDna = (category: unknown, dna: unknown): dna is Dna => {
  const pool = getPool(category);
  if (!pool || !isObject(dna) || !isObject(dna.genes)) return false;
  const { genes, base } = dna;
  return Object.entries(pool.genes).every(([key, allowed]) => isPairOf(genes[key], allowed))
    && Array.isArray(base) && base.length === 2 && base.every((b) => pool.base.some(([growth, level]) => b?.growth === growth && b?.level === level))
    && isPairOf(dna.auto, pool.auto)
    && (['habit', 'resin', 'form'] as const).every((key) => (pool[key].length > 0 ? isPairOf(dna[key], pool[key]) : dna[key] === undefined))
    // У сортов, выведенных до появления запахов, их может не быть
    && (['scent', 'note'] as const).every((key) => dna[key] === undefined || isPairOf(dna[key], pool[key]));
};

const express = (pair: (number | string)[]): number => {
  const [a, b] = pair as number[];
  return Math.min(a, b) + Math.abs(a - b) * 0.25;
};

export const getSeedLevel = ({ base: [a, b] }: Dna): number => Math.round((a.level + b.level) / 2);

/** Во сколько игра оценивает одно семя. Та же формула, что в src/config/seeds/build.ts */
export const getSeedPrice = (dna: Dna): number => {
  const { genes, base: [a, b] } = dna;
  const hours = Math.sqrt(a.growth * b.growth) / 60;
  const coins = 130 * hours ** 0.72 * (1 + 0.08 * (getSeedLevel(dna) - 1)) * (1 + 0.1 * (express(genes.yield) - 3)) * (1 + 0.075 * (express(genes.price) - 3));
  return Math.max(10, Math.round((coins * 0.2) / 5) * 5);
};

/** Переписывает условия роста по одному: лишнего в карточку не вложить. null – таких условий у вида нет */
const readIdeal = (category: string, ideal: unknown): object | null => {
  const clean: Record<string, unknown> = {};
  for (const [path, [min, max]] of Object.entries(SEED_POOLS[category].ideal)) {
    const [key, inner] = path.split('.');
    const outer = isObject(ideal) ? ideal[key] : undefined;
    const value = inner && isObject(outer) ? outer[inner] : outer;
    // Среднее между родителями игра округляет до десятых
    if (typeof value !== 'number' || !(value >= min - 0.051 && value <= max + 0.051)) return null;
    if (inner) clean[key] = { ...(clean[key] as object), [inner]: value };
    else clean[key] = value;
  }
  return clean;
};

/** Похожие буквы из латиницы и цифры: «xуй» и «п1зда» – те же слова */
const LOOKALIKES: Record<string, string> = { a: 'а', b: 'в', c: 'с', e: 'е', h: 'н', k: 'к', m: 'м', o: 'о', p: 'р', t: 'т', x: 'х', y: 'у', ё: 'е', 0: 'о', 1: 'и', 3: 'з', 4: 'ч', 6: 'б' };
const BAD_ROOTS = /ху[йеяи]|пизд|^(?:вы|до|за|на|от|по|про|у|съ)?[её]б(?:а|у|л|н|и)|бля[дт]|муда[кч]|мудил|г[ао]ндон|пид[оа]р|залуп|шлюх|^сук[аиу]$|^хер$|дроч|fuck|nigg|shit|bitch|cunt|гитлер|hitler/;
/** Название видят все, поэтому в нём не должно быть ни адресов, ни цен в настоящих деньгах */
const TRADE_WORDS = /рубл|куплю|продам|доллар|usdt|qiwi|киви[ -]?кош|сбер(?!ег)|телег|вотс|whats|https?|www|[a-z0-9]\.[a-z]{2,}/;

/** Можно ли показывать это название другим игрокам */
export const isNiceName = (name: unknown): name is string => {
  if (typeof name !== 'string' || name !== name.trim() || name.length < 1 || name.length > MAX_NAME) return false;
  if (!/^[\p{Script=Cyrillic}\p{Script=Latin}\d №×.,:;'’"«»„“()#&!?+%/–—-]+$/u.test(name) || !/\p{L}/u.test(name)) return false;
  const lower = name.toLowerCase();
  if (TRADE_WORDS.test(lower) || /\d{5,}/.test(lower.replace(/[^\p{L}\d]/gu, ''))) return false;
  const words = lower.split(/[^\p{L}\d]+/u).filter(Boolean);
  // «б л я д ь» – тоже слово
  const spelled = words.map((word) => (word.length === 1 ? word : ' ')).join('').split(' ');
  return [...words, ...spelled].every((word) => !BAD_ROOTS.test(word) && !BAD_ROOTS.test([...word].map((c) => LOOKALIKES[c] ?? c).join('')));
};

export type StrainProblem = 'bad_strain' | 'bad_name';

const readParent = (category: string, id: unknown): string | null => {
  if (typeof id !== 'string') return null;
  if (SEED_POOLS[category].ids.includes(id)) return id;
  const plain = id.startsWith(HIDDEN_PARENT) ? id.slice(HIDDEN_PARENT.length) : id;
  return OWN_ID.exec(plain)?.[1] === category ? HIDDEN_PARENT + plain : null;
};

/** Проверяет карточку сорта и собирает её заново. Заметки продавца в неё не попадают */
export const checkStrain = (card: unknown, nowMs = Date.now()): SoldStrain | StrainProblem => {
  if (!isObject(card)) return 'bad_strain';
  const { id, category, dna, generation, family, recurrent } = card;
  if (typeof id !== 'string' || typeof category !== 'string' || OWN_ID.exec(id)?.[1] !== category || !isDna(category, dna)) return 'bad_strain';
  const ideal = readIdeal(category, card.ideal);
  const motherId = readParent(category, card.motherId);
  const fatherId = readParent(category, card.fatherId);
  const n = isObject(generation) ? generation.n : null;
  if (!ideal || !motherId || !fatherId || !isObject(generation) || !['F', 'S', 'BX'].includes(String(generation.kind)) || !Number.isInteger(n) || (n as number) < 1 || (n as number) > 999) return 'bad_strain';
  if (typeof family !== 'string' || !/^[\w+*-]{1,120}$/.test(family)) return 'bad_strain';
  const back = recurrent === undefined ? undefined : readParent(category, recurrent);
  if (back === null) return 'bad_strain';
  const { name, motherName, fatherName } = card;
  if (!isNiceName(name) || !isNiceName(motherName) || !isNiceName(fatherName)) return 'bad_name';
  const { genes, base, auto, habit, resin, form, scent, note } = dna;
  return {
    id, name, category,
    dna: {
      genes: Object.fromEntries(Object.keys(SEED_POOLS[category].genes).map((key) => [key, genes[key]])),
      base: base.map(({ growth, level }) => ({ growth, level })), auto,
      ...(habit && { habit }), ...(resin && { resin }), ...(form && { form }), ...(scent && note && { scent, note }),
    },
    ideal, motherId, fatherId, motherName, fatherName,
    generation: { kind: String(generation.kind), n: n as number }, family,
    ...(back && { recurrent: back }), note: '', createdAt: nowMs,
  };
};

const getCards = (data: SaveData): Record<string, unknown>[] => {
  const { ownStrains } = data.game.state as { ownStrains?: unknown };
  return (Array.isArray(ownStrains) ? ownStrains : []).slice(0, MAX_OWN_STRAINS * 2).filter(isObject);
};

export const findCard = (data: SaveData, id: string) => getCards(data).find((card) => card.id === id);
export const countCards = (data: SaveData): number => getCards(data).length;

/** Сколько стоит семя каждого сорта игрока. Сорта с невозможными генами не стоят ничего */
export const getOwnPrices = (data: SaveData): Map<string, number> =>
  new Map(getCards(data).flatMap(({ id, category, dna }) => (typeof id === 'string' && isDna(category, dna) ? [[id, getSeedPrice(dna)] as const] : [])));
