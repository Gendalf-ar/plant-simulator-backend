import type { SaveData } from './saves.ts';

type Data = Record<string, unknown>;
const toObject = (value: unknown): Data => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Data) : {});
const toList = (value: unknown): Data[] => (Array.isArray(value) ? value.map(toObject) : []);

/** Места во втором саду: сколько их, с какого уровня и сколько всего монет отдано. То же самое в игре, в src/data/gardens.ts */
const PLACES = [
  { places: 4, level: 18, paid: 500_000 },
  { places: 6, level: 21, paid: 1_500_000 },
  { places: 8, level: 24, paid: 3_500_000 },
];
/** Мест в самом большом боксе 18 уровня: на столько делится доход одного сада */
const MAIN_PLACES = 16;

export interface Garden {
  plants: Data[];
  equipment: Data;
  climate: Data;
}

/** Сад, где игрок сейчас, лежит в сохранении на обычном месте, а второй – рядом */
const getParts = (data: SaveData) => ({
  active: { plants: toList(data.plants.state.plants), equipment: toObject((data.game.state as Data).selectedEquipment), climate: toObject((data.game.state as Data).climate) },
  parked: { plants: toList(data.plants.state.parked), equipment: toObject(toObject((data.game.state as Data).parkedGarden).selectedEquipment), climate: toObject(toObject((data.game.state as Data).parkedGarden).climate) },
});

const findPlaces = (data: SaveData | null) => PLACES.find((p) => p.places === (data?.game.state as Data | undefined)?.gardenPlaces);

/** Все сады игрока по порядку: первый всегда первый, где бы хозяин сейчас ни был */
export const listGardens = (data: SaveData): Garden[] => {
  const { active, parked } = getParts(data);
  if (!findPlaces(data) && parked.plants.length === 0) return [active];
  return (data.game.state as Data).gardenNow === 2 ? [parked, active] : [active, parked];
};

export const listAllPlants = (data: SaveData): Data[] => listGardens(data).flatMap((g) => g.plants);

/** Сколько монет вложено во второй сад */
export const getGardenPaid = (data: SaveData | null): number => findPlaces(data)?.paid ?? 0;

/** Во сколько раз больше могут приносить два сада. Места не по уровню не считаются */
export const getGardenShare = (data: SaveData, level: number): number => {
  const bought = findPlaces(data)?.places ?? 0;
  const allowed = PLACES.filter((p) => p.level <= level && p.places <= bought).at(-1)?.places ?? 0;
  return 1 + allowed / MAIN_PLACES;
};
