import { describe, expect, it } from 'vitest'
import { generateDemo, ingredientsAt, DEMO_DAYS, demoPriceSettings } from '../generate'
import { buildDemoPayload } from '../payload'
import { seededUuid } from '../random'
import { easterSunday, norwegianHolidays } from '../calendar'
import { recipeCost } from '../../utils/recipeCost'
import { priceExVat } from '../../utils/menu'
import { calculatePrice } from '../../utils/electricity'
import { stockLevelsFrom } from '../../services/storage/mappers'
import { toLocalDateKey } from '../../utils/format'
import type { DemoDataset, DemoKind } from '../types'

const TODAY = new Date(2026, 11, 3) // torsdag 3. desember 2026
const gen = (kind: DemoKind, today = TODAY) => generateDemo(kind, { today, newId: seededUuid(`test:${kind}`) })
const bakery = gen('bakeri')
const bistro = gen('restaurant')

const dayKey = (iso: string) => toLocalDateKey(new Date(iso))
const ctxAt = (ds: DemoDataset, key: string) => ({
  recipes: ds.recipes, ingredients: ingredientsAt(ds.ingredients, key), equipment: ds.equipment, costs: ds.costs, pricePerKwh: ds.dailyPrice[key],
})
const sold = (ds: DemoDataset) => ds.recipes.filter((r) => ds.prices[r.id])

describe('omfang', () => {
  it('Lia Håndverksbakeri: 5 ansatte, 40 råvarer, 20 oppskrifter', () => {
    expect(bakery.costs.staffRoles).toHaveLength(5)
    expect(bakery.ingredients).toHaveLength(40)
    expect(bakery.recipes).toHaveLength(20)
    expect(bakery.businessType).toBe('bakeri')
    expect(bakery.equipment.length).toBeGreaterThanOrEqual(6)
  })

  it('Lia Bistro: 8 ansatte, 60 råvarer, 25 oppskrifter i forretter, hovedretter, desserter og drikke', () => {
    expect(bistro.costs.staffRoles).toHaveLength(8)
    expect(bistro.ingredients).toHaveLength(60)
    expect(bistro.recipes).toHaveLength(25)
    const cats = new Set(bistro.recipes.map((r) => r.category))
    expect([...cats].sort()).toEqual(['desserter', 'drikke', 'forretter', 'hovedretter'])
    expect(bistro.menus.length).toBeGreaterThan(0)
  })

  it('ansatte har ulike roller og lønnssatser på norsk nivå', () => {
    for (const ds of [bakery, bistro]) {
      const wages = ds.costs.staffRoles.map((r) => r.hourlyWage)
      expect(new Set(wages).size).toBeGreaterThan(3)
      for (const w of wages) { expect(w).toBeGreaterThanOrEqual(150); expect(w).toBeLessThanOrEqual(400) }
      expect(ds.costs.staffRoles.every((r) => r.employerTaxPercent === 14.1 && r.holidayPayPercent === 12)).toBe(true)
    }
  })

  it('90 dager historikk som slutter i går, relativt til dagens dato', () => {
    for (const ds of [bakery, bistro]) {
      const dates = ds.history.map((h) => dayKey(h.date)).sort()
      expect(dates[0] >= toLocalDateKey(new Date(2026, 11, 3 - DEMO_DAYS))).toBe(true)
      expect(dates[0] <= toLocalDateKey(new Date(2026, 11, 3 - DEMO_DAYS + 2))).toBe(true)
      expect(dates.at(-1)! <= '2026-12-02').toBe(true)
      expect(dates.at(-1)! >= '2026-12-01').toBe(true)
      expect(Object.keys(ds.dailyPrice)).toHaveLength(DEMO_DAYS)
    }
    const other = gen('bakeri', new Date(2027, 5, 15))
    expect(other.history.every((h) => dayKey(h.date) < '2027-06-15' && dayKey(h.date) >= '2027-03-17')).toBe(true)
  })
})

describe('dataintegritet', () => {
  it('alle referanser peker på data i samme datasett', () => {
    for (const ds of [bakery, bistro]) {
      const ing = new Set(ds.ingredients.map((i) => i.id))
      const rec = new Set(ds.recipes.map((r) => r.id))
      const sup = new Set(ds.suppliers.map((s) => s.id))
      const roles = new Set(ds.costs.staffRoles.map((r) => r.id))
      const eq = new Set(ds.equipment.map((e) => e.id))
      for (const r of ds.recipes) {
        for (const l of r.ingredients) expect(l.subRecipeId ? rec.has(l.subRecipeId) : ing.has(l.ingredientId)).toBe(true)
        for (const l of r.labor) expect(roles.has(l.roleId)).toBe(true)
        for (const u of r.energy.equipmentUses ?? []) expect(eq.has(u.equipmentId)).toBe(true)
      }
      for (const i of ds.ingredients) expect(i.supplierId && sup.has(i.supplierId)).toBeTruthy()
      for (const h of ds.history) expect(rec.has(h.recipeId!)).toBe(true)
      for (const m of ds.stock) expect(ing.has(m.ingredientId)).toBe(true)
      for (const w of ds.waste) {
        if (w.ingredientId) expect(ing.has(w.ingredientId)).toBe(true)
        if (w.recipeId) expect(rec.has(w.recipeId)).toBe(true)
      }
      for (const m of ds.menus) for (const it of m.items) expect(rec.has(it.recipeId)).toBe(true)
      for (const o of ds.offers) expect(ing.has(o.ingredientId) && sup.has(o.supplierId!)).toBe(true)
    }
  })

  it('underoppskrifter står før oppskriftene som bruker dem', () => {
    for (const ds of [bakery, bistro]) {
      const seen = new Set<string>()
      for (const r of ds.recipes) {
        for (const l of r.ingredients) if (l.subRecipeId) expect(seen.has(l.subRecipeId)).toBe(true)
        seen.add(r.id)
      }
    }
  })

  it('id-ene er unike', () => {
    for (const ds of [bakery, bistro]) {
      const all = [...ds.ingredients, ...ds.recipes, ...ds.history, ...ds.stock, ...ds.waste, ...ds.suppliers, ...ds.equipment, ...ds.menus, ...ds.offers].map((x) => x.id)
      expect(new Set(all).size).toBe(all.length)
    }
  })

  it('lagerbeholdningen blir aldri negativ, og noen varer ender under minstebeholdning', () => {
    for (const ds of [bakery, bistro]) {
      const levels = stockLevelsFrom(ds.stock)
      expect(Object.values(levels).every((q) => q >= -1e-6)).toBe(true)
      const low = ds.ingredients.filter((i) => i.minStock !== null && (levels[i.id] ?? 0) < i.minStock)
      expect(low.length).toBeGreaterThanOrEqual(1)
      expect(ds.stock.some((m) => m.kind === 'innkjop') && ds.stock.some((m) => m.kind === 'forbruk') && ds.stock.some((m) => m.kind === 'svinn')).toBe(true)
    }
  })

  it('samme dato gir samme innhold (deterministisk), med nye id-er hver gang', () => {
    const a = generateDemo('bakeri', { today: TODAY })
    const b = generateDemo('bakeri', { today: TODAY })
    const strip = (ds: DemoDataset) => ds.history.map((h) => [dayKey(h.date), h.recipeName, h.count, h.revenue, h.totalCost])
    expect(strip(a)).toEqual(strip(b))
    expect(a.history[0].id).not.toBe(b.history[0].id)
  })

  it('norske priser, mva-satser og enheter', () => {
    for (const ds of [bakery, bistro]) {
      for (const i of ds.ingredients) {
        expect(['g', 'kg', 'ml', 'dl', 'l', 'stk']).toContain(i.unit)
        expect(i.price).toBeGreaterThan(0)
        expect(i.price).toBeLessThan(5000)
      }
    }
    expect(sold(bakery).every((r) => bakery.prices[r.id].vatPercent === 15)).toBe(true)
    expect(sold(bistro).every((r) => bistro.prices[r.id].vatPercent === 25)).toBe(true)
  })

  it('fiktive leverandører med eksempeladresser (ingen ekte e-post)', () => {
    for (const ds of [bakery, bistro]) for (const s of ds.suppliers) expect(s.email).toMatch(/\.example$/)
  })
})

describe('beregninger med appens egne funksjoner', () => {
  it('historikkens kostnader er lik recipeCost for dagen (ingen hardkodede resultater)', () => {
    for (const ds of [bakery, bistro]) {
      for (const h of ds.history.filter((_, i) => i % 37 === 0)) {
        const key = dayKey(h.date)
        const r = ds.recipes.find((x) => x.id === h.recipeId)!
        const c = recipeCost(r, ctxAt(ds, key)).perUnit
        expect(h.costPerItem).toBeCloseTo(c.total, 6)
        expect(h.totalCost).toBeCloseTo(c.total * h.count, 6)
        expect(h.ingredientCost).toBeCloseTo(c.ingredients * h.count, 6)
        expect(h.electricityCost).toBeCloseTo(c.energy * h.count, 6)
        const s = h.snapshot as { sold: number }
        expect(h.revenue).toBeCloseTo(s.sold * priceExVat(ds.prices[r.id].price, ds.prices[r.id].vatPercent), 1)
        expect(h.profit).toBeCloseTo(h.revenue! - h.totalCost, 6)
      }
    }
  })

  it('strømprisen per dag følger appens prisberegning og er realistisk', () => {
    const s = demoPriceSettings()
    for (const p of Object.values(bakery.dailyPrice)) {
      expect(p).toBeGreaterThan(calculatePrice(s, 0).total)
      expect(p).toBeLessThan(5)
    }
    const avg = Object.values(bakery.dailyPrice).reduce((a, b) => a + b, 0) / DEMO_DAYS
    expect(avg).toBeGreaterThan(0.5)
    expect(avg).toBeLessThan(2)
  })

  it('prisendringer gir ny pris fra endringsdatoen', () => {
    const smor = bakery.ingredients.find((i) => i.name.startsWith('Meierismør'))!
    expect(smor.priceChanges[0].price).toBeGreaterThan(smor.initialPrice)
    const before = ingredientsAt(bakery.ingredients, '2026-09-10').find((i) => i.id === smor.id)!
    const after = ingredientsAt(bakery.ingredients, '2026-12-02').find((i) => i.id === smor.id)!
    expect(after.price).toBe(smor.price)
    expect(before.price).toBe(smor.initialPrice)
  })

  it('både lønnsomme og ulønnsomme produkter', () => {
    for (const ds of [bakery, bistro]) {
      const ctx = { recipes: ds.recipes, ingredients: ds.ingredients, equipment: ds.equipment, costs: ds.costs, pricePerKwh: 1 }
      const margins = sold(ds).map((r) => priceExVat(ds.prices[r.id].price, ds.prices[r.id].vatPercent) - recipeCost(r, ctx).perUnit.total)
      expect(margins.filter((m) => m < 0).length).toBeGreaterThanOrEqual(2)
      expect(margins.filter((m) => m > 0).length).toBeGreaterThanOrEqual(10)
    }
  })

  it('driftskostnadene fordeles på produsert volum', () => {
    for (const ds of [bakery, bistro]) {
      const units = ds.history.reduce((s, h) => s + h.count, 0)
      expect(ds.costs.unitsPerMonth).toBe(Math.round((units / DEMO_DAYS) * 30))
      expect(ds.costs.operatingCosts.length).toBeGreaterThan(5)
    }
  })
})

describe('variasjon', () => {
  const unitsByWeekday = (ds: DemoDataset) => {
    const sum = Array(7).fill(0)
    const days = Array.from({ length: 7 }, () => new Set<string>())
    for (const h of ds.history) {
      const d = new Date(h.date)
      sum[d.getDay()] += (h.snapshot as { sold: number }).sold
      days[d.getDay()].add(dayKey(h.date))
    }
    return sum.map((s, i) => (days[i].size ? s / days[i].size : 0))
  }

  it('bakeriet selger mest lørdag, bistroen er stengt mandag og travlest i helgen', () => {
    const b = unitsByWeekday(bakery)
    expect(b[6]).toBeGreaterThan(b[2] * 1.3)
    const r = unitsByWeekday(bistro)
    expect(r[1]).toBe(0)
    expect(Math.max(r[5], r[6])).toBeGreaterThan(r[2] * 1.5)
  })

  it('sesongvarer selges bare i sesongen (lussekatter, julekake, gløgg)', () => {
    for (const name of ['Lussekatter', 'Julekake']) {
      const rows = bakery.history.filter((h) => h.recipeName === name)
      expect(rows.length).toBeGreaterThan(0)
      expect(rows.every((h) => dayKey(h.date) >= '2026-11-15')).toBe(true)
    }
    expect(bistro.history.filter((h) => h.recipeName === 'Alkoholfri gløgg').every((h) => dayKey(h.date) >= '2026-11-15')).toBe(true)
  })

  it('stengt på helligdager', () => {
    expect(toLocalDateKey(easterSunday(2026))).toBe('2026-04-05')
    const h = norwegianHolidays(2026)
    expect(h.has('2026-05-17') && h.has('2026-12-25')).toBe(true)
    const spring = gen('bakeri', new Date(2027, 3, 20))
    expect(spring.history.some((x) => dayKey(x.date) === '2027-03-26')).toBe(false) // langfredag 2027
  })

  it('svinn: overproduksjon i bakeriet, tallerkensvinn i bistroen, utgåtte råvarer i begge', () => {
    expect(bakery.waste.some((w) => w.reason === 'overproduksjon' && w.recipeId)).toBe(true)
    expect(bistro.waste.some((w) => w.reason === 'tallerken')).toBe(true)
    for (const ds of [bakery, bistro]) expect(ds.waste.some((w) => w.reason === 'utgatt' && w.ingredientId)).toBe(true)
  })
})

describe('nyttelast til databasen', () => {
  it('innenfor serverens grenser og uten organization_id', () => {
    for (const ds of [bakery, bistro]) {
      const p = buildDemoPayload(ds)
      expect(p.history.length).toBeLessThanOrEqual(3000)
      expect(p.stock.length).toBeLessThanOrEqual(3000)
      expect(p.waste.length).toBeLessThanOrEqual(3000)
      const json = JSON.stringify(p)
      expect(json).not.toContain('organization_id')
      expect(json.length).toBeLessThan(4_000_000)
      const withChange = p.ingredients.find((i) => i.price_changes.length > 0)!
      expect(withChange.price).toBeLessThan(withChange.price_changes[0].price)
    }
  })
})
