/** Гены и условия всех сортов игры по видам. Записывает tools/market-seeds: после изменения сортов обновите и этот файл */
export interface SeedPool {
  ids: string[];
  genes: Record<string, (string | number)[]>;
  /** Время роста и уровень */
  base: number[][];
  auto: boolean[];
  habit: string[];
  resin: number[];
  /** Главный запах и нотка */
  scent: string[];
  note: string[];
  form: string[];
  /** Условия: от и до */
  ideal: Record<string, number[]>;
}

export const SEED_POOLS: Record<string, SeedPool> = {
  basil: {
    ids: ["basil-dark-opal","basil-genovese","basil-greek","basil-thai","basil-yerevan"],
    genes: {"speed":[2,3,4],"yield":[2,3,4],"price":[3,4,5],"hardiness":[2,3,5],"thrift":[2,3,4],"color":["green","purple"]},
    base: [[60,2],[60,4],[180,6],[480,8],[480,10]],
    auto: [true],
    habit: [],
    resin: [],
    scent: [],
    note: [],
    form: [],
    ideal: {"tempMin":[20,20],"tempMax":[28,28],"humidityMin":[50,50],"humidityMax":[70,70],"co2Min":[400,400],"co2Max":[1000,1000],"npk.n":[3,3],"npk.p":[1,1],"npk.k":[2,2],"photoperiodVeg":[16,16],"photoperiodFlower":[16,16],"lightPreference.veg":[0.8,0.8],"lightPreference.flower":[0.8,0.8]},
  },
  cactus: {
    ids: ["cactus-astrophytum","cactus-echinopsis","cactus-echinopsis-pink","cactus-ferocactus","cactus-mammillaria","cactus-opuntia","cactus-rebutia","cactus-ruby","cactus-schlumbergera"],
    genes: {"speed":[1,2,3],"yield":[2,3,4],"price":[3,4,5],"hardiness":[3,4,5],"thrift":[4,5],"color":["orange","pink","red","white","yellow"]},
    base: [[480,1],[480,3],[480,4],[480,12],[1440,1],[1440,6],[1440,8],[1440,10],[1440,14]],
    auto: [true],
    habit: [],
    resin: [],
    scent: [],
    note: [],
    form: ["ball","barrel","cluster","column","leaf","pads","star","tufts"],
    ideal: {"tempMin":[20,25],"tempMax":[28,35],"humidityMin":[10,40],"humidityMax":[30,60],"co2Min":[300,300],"co2Max":[800,800],"npk.n":[1,1],"npk.p":[2,2],"npk.k":[1,1],"photoperiodVeg":[14,14],"photoperiodFlower":[10,10],"lightPreference.veg":[0.6,0.9],"lightPreference.flower":[0.7,1]},
  },
  cucumber: {
    ids: ["cucumber-german-f1","cucumber-greenhouse","cucumber-lemon","cucumber-masha-f1","cucumber-murashka-f1","cucumber-pearl","cucumber-tryukach","cucumber-white-angel","cucumber-zozulya-f1"],
    genes: {"speed":[2,3,4,5],"yield":[3,4,5],"price":[2,3,4,5],"hardiness":[1,2,3,5],"thrift":[2,3,4,5],"color":["green","white","yellow"]},
    base: [[60,1],[60,3],[180,1],[180,3],[180,5],[180,9],[480,1],[480,11],[1440,7]],
    auto: [true],
    habit: [],
    resin: [],
    scent: [],
    note: [],
    form: ["gherkin","lemon","long"],
    ideal: {"tempMin":[20,22],"tempMax":[26,28],"humidityMin":[60,80],"humidityMax":[80,95],"co2Min":[400,400],"co2Max":[1000,1200],"npk.n":[2,3],"npk.p":[1,1],"npk.k":[3,4],"photoperiodVeg":[16,16],"photoperiodFlower":[12,12],"lightPreference.veg":[0.8,0.8],"lightPreference.flower":[0.8,0.9]},
  },
  mint: {
    ids: ["mint-apple","mint-chocolate","mint-peppermint","mint-spearmint"],
    genes: {"speed":[3,4],"yield":[3,4],"price":[2,3,4,5],"hardiness":[3,4,5],"thrift":[2,3],"color":["green"]},
    base: [[60,3],[180,5],[180,7],[480,10]],
    auto: [true],
    habit: [],
    resin: [],
    scent: [],
    note: [],
    form: [],
    ideal: {"tempMin":[15,15],"tempMax":[25,25],"humidityMin":[55,55],"humidityMax":[75,75],"co2Min":[400,400],"co2Max":[1000,1000],"npk.n":[3,3],"npk.p":[1,1],"npk.k":[2,2],"photoperiodVeg":[16,16],"photoperiodFlower":[16,16],"lightPreference.veg":[0.6,0.6],"lightPreference.flower":[0.7,0.7]},
  },
  pepper: {
    ids: ["pepper-abrikosovaya-favoritka","pepper-california-wonder","pepper-habanero","pepper-jalapeno","pepper-korol-sibiri","pepper-lantern","pepper-purple-beauty","pepper-sibirskiy-knyaz","pepper-vinni-pukh"],
    genes: {"speed":[2,3,4],"yield":[2,3,4],"price":[3,4,5],"hardiness":[2,3,4,5],"thrift":[2,3,4],"color":["green","orange","purple","red","yellow"]},
    base: [[60,3],[180,1],[180,3],[180,5],[480,1],[480,7],[480,11],[1440,3],[1440,9]],
    auto: [true],
    habit: [],
    resin: [],
    scent: [],
    note: [],
    form: ["bell","chili","cone","habanero"],
    ideal: {"tempMin":[20,22],"tempMax":[28,30],"humidityMin":[50,60],"humidityMax":[70,80],"co2Min":[400,400],"co2Max":[1100,1200],"npk.n":[2,2],"npk.p":[1,1],"npk.k":[2,3],"photoperiodVeg":[16,16],"photoperiodFlower":[12,12],"lightPreference.veg":[0.7,0.8],"lightPreference.flower":[0.9,0.9]},
  },
  strawberry: {
    ids: ["strawberry-albion","strawberry-alexandrina","strawberry-elizabeth","strawberry-monterey","strawberry-snow-maiden","strawberry-white-soul"],
    genes: {"speed":[2,3,4,5],"yield":[2,4,5],"price":[2,4,5],"hardiness":[3,4],"thrift":[1,2,3],"color":["red","white"]},
    base: [[60,5],[180,3],[180,4],[180,9],[480,7],[1440,12]],
    auto: [true],
    habit: [],
    resin: [],
    scent: [],
    note: [],
    form: ["heart","wild"],
    ideal: {"tempMin":[16,18],"tempMax":[24,24],"humidityMin":[50,50],"humidityMax":[70,70],"co2Min":[400,400],"co2Max":[1000,1000],"npk.n":[2,2],"npk.p":[1,1],"npk.k":[3,3],"photoperiodVeg":[16,16],"photoperiodFlower":[16,16],"lightPreference.veg":[0.8,0.8],"lightPreference.flower":[0.9,0.9]},
  },
  sunflower: {
    ids: ["sunflower-italian-white","sunflower-lakomka","sunflower-mammoth","sunflower-orange-sun","sunflower-teddy-bear","sunflower-velvet-queen"],
    genes: {"speed":[2,3,4],"yield":[2,3,4,5],"price":[3,4,5],"hardiness":[3,4],"thrift":[1,2,3],"color":["orange","red","white","yellow"]},
    base: [[180,5],[480,6],[480,8],[480,10],[480,12],[1440,14]],
    auto: [true],
    habit: [],
    resin: [],
    scent: [],
    note: [],
    form: ["disc","teddy"],
    ideal: {"tempMin":[20,20],"tempMax":[28,28],"humidityMin":[40,40],"humidityMax":[65,65],"co2Min":[400,400],"co2Max":[1200,1200],"npk.n":[3,3],"npk.p":[1,1],"npk.k":[3,3],"photoperiodVeg":[16,16],"photoperiodFlower":[14,14],"lightPreference.veg":[1,1],"lightPreference.flower":[1,1]},
  },
  tomato: {
    ids: ["tomato-bychie-serdtse","tomato-cherny-prince","tomato-cherry","tomato-chio-chio-san","tomato-comet","tomato-de-barao","tomato-khurma","tomato-skorospelka","tomato-zelenaya-zebra","tomato-zolotaya-koroleva"],
    genes: {"speed":[1,2,3,4,5],"yield":[2,3,4,5],"price":[2,3,4,5],"hardiness":[1,2,3,4,5],"thrift":[2,3],"color":["green","orange","pink","purple","red","yellow"]},
    base: [[20,1],[60,5],[180,1],[180,3],[180,5],[180,10],[480,1],[480,3],[480,8],[1440,1]],
    auto: [true],
    habit: [],
    resin: [],
    scent: [],
    note: [],
    form: ["beef","cherry","plum","round","striped"],
    ideal: {"tempMin":[20,22],"tempMax":[26,28],"humidityMin":[55,60],"humidityMax":[70,80],"co2Min":[400,400],"co2Max":[1100,1200],"npk.n":[2,3],"npk.p":[1,1],"npk.k":[3,4],"photoperiodVeg":[16,16],"photoperiodFlower":[12,12],"lightPreference.veg":[0.8,0.8],"lightPreference.flower":[0.9,0.9]},
  },
  weed: {
    ids: ["weed-amber","weed-amethyst","weed-amnesia-haze","weed-amnesia-xxl-auto","weed-black-domina","weed-blue-dream","weed-blueberry-auto","weed-cheese-auto","weed-critical","weed-durban-poison","weed-gelato-auto","weed-girl-scout-cookies","weed-gorilla-glue","weed-hindu-kush","weed-jack-herer","weed-lemon-haze-auto","weed-mac","weed-northern-lights-auto","weed-og-kush","weed-papaya","weed-purple-auto","weed-purple-punch","weed-runtz","weed-skunk-auto","weed-sour-diesel","weed-strawberry-banana-auto","weed-tangie","weed-wedding-cake","weed-white-widow","weed-zkittlez-auto"],
    genes: {"speed":[2,3,4,5],"yield":[2,3,4,5],"price":[2,3,4,5],"hardiness":[1,2,3,4,5],"thrift":[1,2,3,4],"color":["green","orange","pink","purple","white","yellow"]},
    base: [[60,3],[60,6],[60,10],[180,2],[180,4],[180,8],[180,10],[180,13],[480,2],[480,3],[480,4],[480,5],[480,6],[480,7],[480,9],[480,10],[480,11],[480,13],[480,14],[480,17],[1440,9],[1440,12],[1440,15],[1440,16],[1440,18],[1440,20]],
    auto: [false,true],
    habit: ["hybrid","indica","sativa"],
    resin: [2,3,4,5],
    scent: ["berry","citrus","earth","fruit","fuel","pine","spice","sweet"],
    note: ["berry","citrus","earth","fruit","fuel","pine","spice","sweet"],
    form: [],
    ideal: {"tempMin":[22,22],"tempMax":[28,28],"humidityMin":[40,40],"humidityMax":[60,60],"co2Min":[400,400],"co2Max":[1500,1500],"npk.n":[3,3],"npk.p":[1,1],"npk.k":[2,2],"photoperiodVeg":[3,18],"photoperiodFlower":[1,12],"lightPreference.veg":[0.9,0.9],"lightPreference.flower":[1,1]},
  },
};
