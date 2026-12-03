import type {
  BakeLog, CostSettings, EnergyInput, EquipmentItem, Ingredient, Menu, PriceEntry, PriceSettings, Recipe, StockMovement, Supplier, WasteLog,
} from '../types'
import { ALLERGEN_CODES } from '../types'
import { defaultEnergyInput, defaultPriceSettings, defaultStaffRole } from '../lib/defaults'
import { calculatePrice } from '../utils/electricity'
import { equipmentUseFrom } from '../utils/equipment'
import { recipeCost, type RecipeCostContext } from '../utils/recipeCost'
import { consumption } from '../utils/inventory'
import { priceExVat } from '../utils/menu'
import { toLocalDateKey, uid } from '../utils/format'
import { addDays, inSeason, isHalfDay, norwegianHolidays } from './calendar'
import { gauss, noise, seededRng, type Rng } from './random'
import { BAKERY } from './bakery'
import { BISTRO } from './bistro'
import type { DemoCompanyDef, DemoDataset, DemoIngredient, DemoKind, DemoRecipeDef } from './types'

export const DEMO_DAYS = 90

export const DEMO_COMPANIES: Record<DemoKind, DemoCompanyDef> = { bakeri: BAKERY, restaurant: BISTRO }

export interface GenerateOptions {
  /** Dagens dato (lokal tid). Historikken går 90 dager bakover fra i går. */
  today?: Date
  /** Id-er. Standard: crypto.randomUUID (nye id-er ved hver innlasting). */
  newId?: () => string
}

const round2 = (n: number) => Math.round(n * 100) / 100
const round4 = (n: number) => Math.round(n * 10000) / 10000

/**
 * Strømoppsett for demobedriftene: bedrift i NO1, spotpris med påslag, nettleie
 * og elavgift, mva trekkes fra. Faste satser (ikke automatiske) slik at
 * historikken og appen regner likt.
 */
export function demoPriceSettings(): PriceSettings {
  const base = defaultPriceSettings('NO1')
  return {
    ...base,
    customerType: 'bedrift',
    mode: 'spot',
    vatDeductible: true,
    officialRates: 'manual',
    supplierMarkup: { enabled: true, krPerKwh: 0.04, includesVat: false },
    gridFee: { enabled: true, krPerKwh: 0.21, includesVat: false },
    electricityTax: { ...base.electricityTax, enabled: true, includedInGridFee: false },
    manualTotalKrPerKwh: 1.1,
  }
}

/** Typisk spotpris eks. mva i NO1 per måned (kr/kWh). */
const SPOT_BY_MONTH = [0.95, 0.85, 0.7, 0.55, 0.45, 0.4, 0.4, 0.5, 0.62, 0.7, 0.85, 1.0]

/** Spotpris for en dag: sesong, helg, tidspunkt og værstøy (med noen pristopper). */
function spotPrice(d: Date, rng: Rng, hourFactor: number): number {
  const weekend = d.getDay() === 0 || d.getDay() === 6 ? 0.85 : 1
  let p = SPOT_BY_MONTH[d.getMonth()] * weekend * hourFactor * noise(rng, 0.22, 0.25)
  if (rng() < 0.04) p *= 1.8 + rng() // kald og vindstille dag
  return Math.round(p * 10000) / 10000
}

/** Ingrediensene slik de var på en dato (prisendringer). */
function ingredientsAt(list: DemoIngredient[], dateKey: string): Ingredient[] {
  return list.map((i) => {
    let price = i.initialPrice
    let priceUpdated = i.initialDate
    for (const c of i.priceChanges) if (c.date <= dateKey) { price = c.price; priceUpdated = c.date }
    return { ...i, price, priceUpdated }
  })
}

/** Etterspørsel for en vare en gitt dag (før tilfeldig variasjon). */
export function expectedDemand(def: DemoCompanyDef, r: DemoRecipeDef, d: Date, holidays: Map<string, string>): number {
  if (!r.demand || r.subRecipe) return 0
  const key = toLocalDateKey(d)
  if (holidays.has(key)) return 0
  if (r.season && !inSeason(d, r.season.from, r.season.to)) return 0
  const wd = def.weekday[d.getDay()]
  if (wd <= 0) return 0
  const weekend = d.getDay() === 0 || d.getDay() === 6 ? (r.weekendBoost ?? 1) : 1
  const half = isHalfDay(d) ? 0.55 : 1
  return r.demand * wd * weekend * def.month[d.getMonth()] * half
}

/** Lager hele demodatasettet. Rent og deterministisk (bortsett fra id-ene). */
export function generateDemo(kind: DemoKind, opts: GenerateOptions = {}): DemoDataset {
  const def = DEMO_COMPANIES[kind]
  const now = opts.today ?? new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const todayKey = toLocalDateKey(today)
  const newId = opts.newId ?? uid
  const rng = seededRng(`lia-demo:${kind}`)
  const start = addDays(today, -DEMO_DAYS)
  const startKey = toLocalDateKey(addDays(start, -1))
  const holidays = new Map([...norwegianHolidays(start.getFullYear()), ...norwegianHolidays(today.getFullYear())])

  // ---------- Leverandører ----------
  const supplierId = new Map(def.suppliers.map((s) => [s.key, newId()]))
  const suppliers: Supplier[] = def.suppliers.map((s) => ({
    id: supplierId.get(s.key)!, name: s.name, contactPerson: s.contactPerson, phone: s.phone, email: s.email,
    customerNumber: s.customerNumber, comment: s.comment ?? '',
  }))

  // ---------- Ingredienser med prishistorikk ----------
  const ingId = new Map(def.ingredients.map((i) => [i.key, newId()]))
  const ingredients: DemoIngredient[] = def.ingredients.map((i, n) => {
    const allergens = Object.fromEntries(ALLERGEN_CODES.map((c) => [c, (i.allergens ?? []).includes(c) ? 'ja' : 'nei'])) as Ingredient['allergens']
    const changes = i.priceChange
      ? [{ price: i.price, date: toLocalDateKey(addDays(today, -i.priceChange.daysAgo)) }]
      : []
    const initialPrice = i.priceChange ? round2(i.price / (1 + i.priceChange.percent / 100)) : i.price
    return {
      id: ingId.get(i.key)!, name: i.name, category: i.category, packageSize: i.packageSize, unit: i.unit,
      price: i.price, store: def.suppliers.find((s) => s.key === i.supplier)?.name ?? '',
      priceUpdated: changes.at(-1)?.date ?? startKey, allergens, allergensChecked: true,
      ean: '', manufacturer: '', supplierId: supplierId.get(i.supplier) ?? null,
      supplierItemNo: `${i.supplier.slice(0, 2).toUpperCase()}-${1000 + n * 7}`, vatPercent: 15, wastePercent: i.waste ?? 0,
      comment: 'Demodata – fiktiv pris.', minStock: null,
      initialPrice, initialDate: startKey, priceChanges: changes,
    }
  })

  // ---------- Utstyr ----------
  const eqId = new Map(def.equipment.map((e) => [e.key, newId()]))
  const equipment: EquipmentItem[] = def.equipment.map((e) => ({
    id: eqId.get(e.key)!, name: e.name, type: e.type, manufacturer: e.manufacturer ?? '', model: e.model ?? '',
    watt: e.watt, preheatMinutes: e.preheatMinutes ?? 0, preheatPowerPercent: e.preheatPowerPercent ?? 100, powerPercent: e.powerPercent,
    minutes: e.minutes, measuredKwh: null, outputPerRun: e.outputPerRun ?? null, continuous: !!e.continuous,
    hoursPerDay: e.hoursPerDay ?? 24, isEstimate: true, comment: e.comment ?? 'Demodata – effekt og forbruk er anslag.',
  }))
  const eqByKey = new Map(def.equipment.map((e) => [e.key, equipment.find((x) => x.id === eqId.get(e.key))!]))

  // ---------- Personal og drift ----------
  const roleId = new Map(def.roles.map((r) => [r.key, newId()]))
  const costs: CostSettings = {
    staffRoles: def.roles.map((r) => ({ ...defaultStaffRole(roleId.get(r.key)!, r.name), hourlyWage: r.hourlyWage, otherPercent: r.otherPercent ?? 0 })),
    operatingCosts: def.operatingCosts.map(([name, amountPerMonth]) => ({ id: newId(), name, amountPerMonth })),
    includeContinuousEquipment: true,
    unitsPerMonth: 0, // settes når produksjonsvolumet er kjent
    calculationRate: def.calculationRate,
  }

  // ---------- Oppskrifter (underoppskrifter først) ----------
  const recId = new Map(def.recipes.map((r) => [r.key, newId()]))
  const created = addDays(start, -14).toISOString()
  const ordered = [...def.recipes.filter((r) => r.subRecipe), ...def.recipes.filter((r) => !r.subRecipe)]
  const recipes: Recipe[] = ordered.map((r) => {
    const uses = r.equipment.map(([key, minutes, runs]) => ({ ...equipmentUseFrom(eqByKey.get(key)!, newId(), runs ?? 1), minutes }))
    const ovenMinutes = r.bakeMinutes ?? r.equipment.reduce((m, [, min]) => Math.max(m, min), 0)
    const energy: EnergyInput = { ...defaultEnergyInput(), energySource: 'equipment', equipmentUses: uses, bakeMinutes: ovenMinutes }
    return {
      id: recId.get(r.key)!, name: r.name, type: r.type, category: r.category, yieldCount: r.yieldCount, yieldUnit: r.yieldUnit,
      prepMinutes: r.prepMinutes, finishedWeightG: r.finishedWeightG ?? null,
      ingredients: r.lines.map((l) => Array.isArray(l)
        ? { id: newId(), ingredientId: ingId.get(l[0])!, subRecipeId: null, amount: l[1], unit: l[2] }
        : { id: newId(), ingredientId: '', subRecipeId: recId.get(l.sub)!, amount: l.amount, unit: l.unit }),
      labor: [
        ...r.labor.map(([role, minutes, people]) => ({ id: newId(), roleId: roleId.get(role)!, people: people ?? 1, minutes })),
        // Servering, salg og oppvask (bare for varer som selges)
        ...(r.subRecipe ? [] : def.serviceLabor
          .filter((s) => !s.categories || s.categories.includes(r.category))
          .map((s) => ({ id: newId(), roleId: roleId.get(s.role)!, people: 1, minutes: Math.round(s.minutesPerUnit * r.yieldCount * 10) / 10 }))),
      ],
      packagingPerUnit: r.packaging ?? 0, crossContact: r.crossContact ?? [], wastePercent: r.wastePercent ?? 0,
      steps: r.steps, riseMinutes: r.riseMinutes ?? 0, bakeMinutes: r.bakeMinutes ?? 0, storePricePerItem: r.storePrice ?? 0,
      notes: r.notes ?? (r.subRecipe ? 'Underoppskrift – brukes i andre oppskrifter.' : ''), energy, createdAt: created, updatedAt: created,
    }
  })
  const recipeByKey = new Map(def.recipes.map((r) => [r.key, recipes.find((x) => x.id === recId.get(r.key))!]))
  const prices: DemoDataset['prices'] = {}
  for (const r of def.recipes) if (r.price) prices[recId.get(r.key)!] = { price: r.price, vatPercent: r.vatPercent ?? 15 }

  // ---------- Volum per dag (uavhengig av kostnadene) ----------
  interface DayPlan { date: Date; key: string; rows: { r: DemoRecipeDef; produced: number; sold: number }[] }
  const days: DayPlan[] = []
  for (let i = DEMO_DAYS; i >= 1; i--) {
    const date = addDays(today, -i)
    const key = toLocalDateKey(date)
    const rows: DayPlan['rows'] = []
    for (const r of def.recipes) {
      const expected = expectedDemand(def, r, date, holidays)
      if (expected <= 0) continue
      const actual = Math.max(0, Math.round(expected * noise(rng, 0.18)))
      if (def.bakeAhead) {
        // Bakeriet baker etter plan, før dagens etterspørsel er kjent
        const produced = Math.max(1, Math.round(expected * (1 + def.productionBuffer) + gauss(rng, 0, 0.6)))
        rows.push({ r, produced, sold: Math.min(produced, actual) })
      } else if (actual > 0) {
        rows.push({ r, produced: actual, sold: actual })
      }
    }
    days.push({ date, key, rows })
  }
  const totalUnits = days.reduce((s, d) => s + d.rows.reduce((a, x) => a + x.produced, 0), 0)
  costs.unitsPerMonth = Math.round((totalUnits / DEMO_DAYS) * 30)

  // ---------- Strømpris per dag ----------
  const settings = demoPriceSettings()
  const dailyPrice: Record<string, number> = {}
  for (const d of days) dailyPrice[d.key] = round4(calculatePrice(settings, spotPrice(d.date, rng, def.hourPriceFactor)).total)

  // ---------- Produksjon, salg og svinn (appens kostnadsfunksjoner) ----------
  const history: BakeLog[] = []
  const waste: WasteLog[] = []
  const usageByDay: Record<string, Record<string, number>> = {}
  for (const d of days) {
    const ingNow = ingredientsAt(ingredients, d.key)
    const ctx: RecipeCostContext = { recipes, ingredients: ingNow, equipment, costs, pricePerKwh: dailyPrice[d.key] }
    const usage: Record<string, number> = {}
    for (const { r, produced, sold } of d.rows) {
      const recipe = recipeByKey.get(r.key)!
      const c = recipeCost(recipe, ctx)
      const unit = c.perUnit
      const kwhPerUnit = c.base.kwh / recipe.yieldCount
      const exVat = priceExVat(r.price ?? 0, r.vatPercent ?? 15)
      const revenue = round2(sold * exVat)
      const totalCost = unit.total * produced
      const at = new Date(d.date.getFullYear(), d.date.getMonth(), d.date.getDate(), def.productionHour, Math.floor(rng() * 50))
      history.push({
        id: newId(), date: at.toISOString(), recipeId: recipe.id, recipeName: recipe.name, type: recipe.type, count: produced,
        kwh: kwhPerUnit * produced, pricePerKwh: dailyPrice[d.key], electricityCost: unit.energy * produced,
        ingredientCost: unit.ingredients * produced, totalCost, costPerItem: unit.total, storePricePerItem: recipe.storePricePerItem,
        revenue, profit: revenue - totalCost,
        note: def.bakeAhead ? `Solgt ${sold} av ${produced}` : `Solgt ${sold}`,
        snapshot: {
          demo: true, priceSource: 'Demodata: beregnet spotpris NO1 for dagen', sold, unsold: produced - sold,
          priceInclVat: r.price ?? 0, vatPercent: r.vatPercent ?? 15,
          perUnit: { ingredients: round4(unit.ingredients), energy: round4(unit.energy), labor: round4(unit.labor), waste: round4(unit.waste), packaging: round4(unit.packaging), overhead: round4(unit.overhead) },
          laborHours: round4((c.base.laborHours / recipe.yieldCount) * produced),
        },
      })
      // Usolgt bakevare kastes eller gis bort (overproduksjon)
      if (produced - sold >= 2) {
        waste.push({
          id: newId(), loggedAt: d.key, ingredientId: null, recipeId: recipe.id, name: recipe.name, amount: produced - sold, unit: 'stk',
          cost: round2(unit.total * (produced - sold)), reason: 'overproduksjon',
          note: rng() < 0.4 ? 'Gitt til matsentralen' : 'Usolgt ved stengetid',
        })
      }
      const { usage: u } = consumption(recipe, produced, recipes, ingNow)
      for (const [id, q] of Object.entries(u)) usage[id] = (usage[id] ?? 0) + q
    }
    usageByDay[d.key] = usage

    // Restauranten: tallerkensvinn hver åpne dag, tilberedningssvinn av og til
    if (!def.bakeAhead && d.rows.length) {
      const covers = d.rows.filter((x) => x.r.category === 'hovedretter').reduce((s, x) => s + x.sold, 0)
      const kg = round2(covers * 0.045 * noise(rng, 0.3))
      if (kg > 0) waste.push({ id: newId(), loggedAt: d.key, ingredientId: null, recipeId: null, name: 'Tallerkensvinn (veid)', amount: kg, unit: 'kg', cost: round2(kg * 68), reason: 'tallerken', note: `${covers} hovedretter servert` })
    }
  }

  // Råvaresvinn: bedervelige varer går ut på dato eller blir ødelagt
  const perishables = def.ingredients.filter((i) => i.perishable)
  const ingWaste: Record<string, Record<string, number>> = {}
  for (const d of days) {
    if (!d.rows.length) continue
    for (const p of perishables) {
      if (rng() > (def.bakeAhead ? 0.05 : 0.07)) continue
      const ing = ingredientsAt(ingredients, d.key).find((x) => x.id === ingId.get(p.key))!
      const amount = round2(Math.max(0.1, Math.min(ing.packageSize, ing.packageSize * (0.1 + rng() * 0.4))))
      const reason = rng() < 0.7 ? 'utgatt' : 'odelagt'
      waste.push({
        id: newId(), loggedAt: d.key, ingredientId: ing.id, recipeId: null, name: ing.name, amount, unit: ing.unit,
        cost: round2((ing.price / ing.packageSize) * amount), reason, note: reason === 'utgatt' ? 'Gikk ut på dato' : 'Feil oppbevaring',
      })
      ;(ingWaste[d.key] ??= {})[ing.id] = (ingWaste[d.key]?.[ing.id] ?? 0) + amount
    }
  }

  // ---------- Lager: telling, ukentlige innkjøp, forbruk og svinn ----------
  const stock: StockMovement[] = []
  const level: Record<string, number> = {}
  const avgDaily: Record<string, number> = {}
  for (const u of Object.values(usageByDay)) for (const [id, q] of Object.entries(u)) avgDaily[id] = (avgDaily[id] ?? 0) + q / DEMO_DAYS
  const unitCostAt = (id: string, key: string) => {
    const i = ingredientsAt(ingredients, key).find((x) => x.id === id)!
    return i.price / i.packageSize
  }
  const packsUp = (id: string, qty: number) => {
    const i = ingredients.find((x) => x.id === id)!
    return Math.ceil(qty / i.packageSize - 1e-9) * i.packageSize
  }
  const at = (date: Date, h: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate(), h, 0).toISOString()
  for (const ing of ingredients) {
    ing.minStock = avgDaily[ing.id] ? round2(Math.max(avgDaily[ing.id] * 4, ing.packageSize * 0.5)) : null
    const initial = packsUp(ing.id, Math.max((avgDaily[ing.id] ?? 0) * 10, ing.packageSize))
    level[ing.id] = initial
    stock.push({ id: newId(), ingredientId: ing.id, quantity: initial, kind: 'telling', movedAt: at(addDays(start, -1), 18), unitCost: unitCostAt(ing.id, startKey), note: 'Varetelling før demoperioden' })
  }
  const lowIds = new Set(def.ingredients.filter((i) => i.endsLow).map((i) => ingId.get(i.key)!))
  for (let w = 0; w * 7 < days.length; w++) {
    const week = days.slice(w * 7, w * 7 + 7)
    const lastWeek = (w + 1) * 7 >= days.length
    const delivery = week.find((d) => d.date.getDay() === def.deliveryWeekday) ?? week[0]
    const need: Record<string, number> = {}
    for (const d of week) {
      for (const [id, q] of Object.entries(usageByDay[d.key])) need[id] = (need[id] ?? 0) + q
      for (const [id, q] of Object.entries(ingWaste[d.key] ?? {})) need[id] = (need[id] ?? 0) + q
    }
    for (const ing of ingredients) {
      const n = need[ing.id] ?? 0
      if (n <= 0) continue
      // Bestill til forventet ukeforbruk + minstebeholdning. Varer som skal ende lavt bestilles knapt den siste uken.
      const safety = lastWeek && lowIds.has(ing.id) ? -(ing.minStock ?? 0) * 0.5 : (ing.minStock ?? 0)
      let order = n * 1.05 + safety - level[ing.id]
      if (lastWeek && lowIds.has(ing.id)) order = Math.max(order, n - level[ing.id] + ing.packageSize * 0.01)
      if (order > 0) {
        const qty = packsUp(ing.id, order)
        level[ing.id] += qty
        stock.push({ id: newId(), ingredientId: ing.id, quantity: qty, kind: 'innkjop', movedAt: at(delivery.date, 7), unitCost: unitCostAt(ing.id, delivery.key), note: `Levering fra ${ing.store}` })
      }
    }
    // Forbruk og svinn bokføres samlet per uke (siste dag i uken)
    const end = week[week.length - 1]
    const used: Record<string, number> = {}
    const wasted: Record<string, number> = {}
    for (const d of week) {
      for (const [id, q] of Object.entries(usageByDay[d.key])) used[id] = (used[id] ?? 0) + q
      for (const [id, q] of Object.entries(ingWaste[d.key] ?? {})) wasted[id] = (wasted[id] ?? 0) + q
    }
    for (const [id, q] of Object.entries(used)) {
      const qty = Math.min(round4(q), level[id])
      if (qty <= 0) continue
      level[id] -= qty
      stock.push({ id: newId(), ingredientId: id, quantity: -qty, kind: 'forbruk', movedAt: at(end.date, 21), unitCost: unitCostAt(id, end.key), note: `Produksjon uke ${w + 1} av demoperioden` })
    }
    for (const [id, q] of Object.entries(wasted)) {
      const qty = Math.min(round4(q), level[id])
      if (qty <= 0) continue
      level[id] -= qty
      stock.push({ id: newId(), ingredientId: id, quantity: -qty, kind: 'svinn', movedAt: at(end.date, 21), unitCost: unitCostAt(id, end.key), note: 'Registrert svinn' })
    }
  }

  // ---------- Tilbud fra andre leverandører ----------
  const offers: PriceEntry[] = def.ingredients.filter((i) => i.offer).map((i) => {
    const ing = ingredients.find((x) => x.id === ingId.get(i.key))!
    return {
      id: newId(), ingredientId: ing.id, supplierId: supplierId.get(i.offer!.supplier) ?? null, supplierItemNo: `TB-${ing.supplierItemNo}`,
      packageSize: ing.packageSize, unit: ing.unit, price: i.offer!.price, vatPercent: 15, pricedAt: toLocalDateKey(addDays(today, -7)), source: 'tilbud',
    }
  })

  // ---------- Menyer ----------
  const menus: Menu[] = def.menus.map((m) => ({
    id: newId(), name: m.name, type: m.type, description: m.description, createdAt: created, updatedAt: created,
    items: m.recipes.map((k) => {
      const r = def.recipes.find((x) => x.key === k)!
      return { id: newId(), recipeId: recId.get(k)!, name: '', price: r.price ?? 0, vatPercent: r.vatPercent ?? 15 }
    }),
  }))

  return {
    kind, name: def.name, businessType: def.businessType, today: todayKey, electricity: settings, costs, suppliers, ingredients, equipment,
    recipes, menus, offers, history, stock, waste, prices, dailyPrice,
  }
}

export { ingredientsAt }
