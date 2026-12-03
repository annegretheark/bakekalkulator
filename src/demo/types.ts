import type {
  AllergenCode, BakeLog, BakeType, BusinessType, CostSettings, EquipmentItem, EquipmentType, Ingredient, Menu, MenuType, PriceEntry, PriceSettings,
  Recipe, RecipeCategory, StockMovement, Supplier, Unit, WasteLog, YieldUnit,
} from '../types'

export type DemoKind = 'bakeri' | 'restaurant'
export const DEMO_KINDS: DemoKind[] = ['bakeri', 'restaurant']

// ---------- Stamdata (fiktive personer og leverandører) ----------
export interface DemoSupplierDef {
  key: string
  name: string
  contactPerson: string
  phone: string
  email: string
  customerNumber: string
  comment?: string
}

export interface DemoRoleDef {
  key: string
  /** Rolle og fiktiv person, f.eks. «Bakermester – Ingrid Lia». */
  name: string
  hourlyWage: number
  otherPercent?: number
}

export interface DemoIngredientDef {
  key: string
  name: string
  category: string
  packageSize: number
  unit: Unit
  /** Dagens innkjøpspris per pakning, eks. mva. */
  price: number
  supplier: string
  allergens?: AllergenCode[]
  /** Råvaresvinn i prosent (skrell, ben, avskjær). */
  waste?: number
  /** Prisendring for `daysAgo` dager siden. Prisen før var price / (1 + percent/100). */
  priceChange?: { daysAgo: number; percent: number }
  /** Bedervelig: får av og til svinn (utgått/ødelagt). */
  perishable?: boolean
  /** Ender under minstebeholdning (varsel på dashboardet). */
  endsLow?: boolean
  /** Tilbud fra en annen leverandør (sammenligning). */
  offer?: { supplier: string; price: number }
}

export interface DemoEquipmentDef {
  key: string
  name: string
  type: EquipmentType
  manufacturer?: string
  model?: string
  watt: number
  preheatMinutes?: number
  preheatPowerPercent?: number
  powerPercent: number
  minutes: number
  outputPerRun?: number
  continuous?: boolean
  hoursPerDay?: number
  comment?: string
}

/** [ingrediens, mengde, enhet] eller { sub: oppskrift, mengde, enhet } */
export type DemoLine = [string, number, Unit] | { sub: string; amount: number; unit: Unit }

export interface DemoRecipeDef {
  key: string
  name: string
  type: BakeType
  category: RecipeCategory
  yieldCount: number
  yieldUnit: YieldUnit
  finishedWeightG?: number
  lines: DemoLine[]
  /** [rolle, minutter per person, personer] for hele oppskriften. */
  labor: [string, number, number?][]
  /** [utstyr, minutter per omgang, omganger] */
  equipment: [string, number, number?][]
  prepMinutes: number
  riseMinutes?: number
  bakeMinutes?: number
  packaging?: number
  wastePercent?: number
  crossContact?: AllergenCode[]
  steps: string[]
  notes?: string
  /** Underoppskrift: selges ikke alene. */
  subRecipe?: boolean
  /** Utsalgspris per stk/porsjon inkl. mva. */
  price?: number
  vatPercent?: number
  /** Butikkpris for sammenligning (bakeri). */
  storePrice?: number
  /** Normal etterspørsel per åpen dag (stk/porsjoner) på en vanlig ukedag. */
  demand?: number
  /** Ekstra faktor lørdag/søndag (f.eks. kaker og brunsj). */
  weekendBoost?: number
  /** Sesongvare: bare i perioden (MM-DD). */
  season?: { from: string; to: string }
  /** Kostnadsprofilen er bevisst dårlig (vises i testene). */
  intendedLoss?: boolean
}

export interface DemoMenuDef {
  name: string
  type: MenuType
  description: string
  recipes: string[]
}

export interface DemoCompanyDef {
  kind: DemoKind
  name: string
  businessType: BusinessType
  description: string
  /** Planlagt overproduksjon (bakeri baker på forhånd, restauranten lager på bestilling). */
  bakeAhead: boolean
  /** Andel ekstra som produseres over forventet salg. */
  productionBuffer: number
  /** Faktor per ukedag, søndag = 0. 0 = stengt. */
  weekday: [number, number, number, number, number, number, number]
  /** Faktor per måned (jan = 0). */
  month: number[]
  /** Klokkeslett for produksjonen (lokal tid) og strømprisfaktor for tidspunktet. */
  productionHour: number
  hourPriceFactor: number
  /** Ukedag for varelevering (søndag = 0). */
  deliveryWeekday: number
  calculationRate: number
  /** Servering, salg og oppvask per solgte enhet (legges på arbeidstiden i oppskriftene). */
  serviceLabor: { role: string; minutesPerUnit: number; categories?: RecipeCategory[] }[]
  operatingCosts: [string, number][]
  roles: DemoRoleDef[]
  suppliers: DemoSupplierDef[]
  ingredients: DemoIngredientDef[]
  equipment: DemoEquipmentDef[]
  recipes: DemoRecipeDef[]
  menus: DemoMenuDef[]
}

// ---------- Generert datasett ----------
export interface DemoIngredient extends Ingredient {
  /** Pris ved starten av perioden. */
  initialPrice: number
  initialDate: string
  priceChanges: { price: number; date: string }[]
}

export interface DemoDataset {
  kind: DemoKind
  name: string
  businessType: BusinessType
  today: string
  electricity: PriceSettings
  costs: CostSettings
  suppliers: Supplier[]
  ingredients: DemoIngredient[]
  equipment: EquipmentItem[]
  /** Underoppskrifter først. */
  recipes: Recipe[]
  menus: Menu[]
  offers: PriceEntry[]
  history: BakeLog[]
  stock: StockMovement[]
  waste: WasteLog[]
  /** Utsalgspris inkl. mva og mva-sats per oppskrift (id). */
  prices: Record<string, { price: number; vatPercent: number }>
  /** Daglig strømpris (kr/kWh) per dato. */
  dailyPrice: Record<string, number>
}
