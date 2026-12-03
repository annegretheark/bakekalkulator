// PGlite-tester for demobedrifter (migrasjon 12). De ekte migrasjonene kjøres, og
// nyttelasten lages av den ekte generatoren – samme vei som appen.
import { beforeAll, describe, expect, it } from 'vitest'
import { createTestDb, type TestDb } from './pgHarness'
import { generateDemo } from '../demo/generate'
import { buildDemoPayload } from '../demo/payload'

let t: TestDb
let owner: string // har en ekte bedrift og demoer
let realOrg: string
let other: string // annen kunde
let otherOrg: string
let admin: string
let bakeryDemo: string

const TODAY = new Date(2026, 11, 3)
const bakeryPayload = () => buildDemoPayload(generateDemo('bakeri', { today: TODAY }))
const bistroPayload = () => buildDemoPayload(generateDemo('restaurant', { today: TODAY }))

const orgOf = async (uid: string) =>
  (await t.su<{ organization_id: string }>(`select organization_id from public.organization_members where user_id = $1 and role = 'owner'`, [uid]))[0].organization_id
const count = async (table: string, org: string) =>
  Number((await t.su<{ n: string }>(`select count(*) as n from public.${table} where organization_id = $1`, [org]))[0].n)
const snapshotOf = async (org: string) => {
  const out: Record<string, number> = {}
  for (const tb of ['ingredients', 'recipes', 'recipe_ingredients', 'baking_history', 'equipment', 'suppliers', 'menus', 'stock_movements', 'waste_logs', 'ingredient_prices', 'cost_settings', 'staff_wages']) out[tb] = await count(tb, org)
  return out
}

beforeAll(async () => {
  t = await createTestDb()
  owner = await t.signUp('eier@example.com', { full_name: 'Eier', account_type: 'business', organization_name: 'Ekte Bakeri AS', business_type: 'bakeri' })
  other = await t.signUp('annen@example.com', { full_name: 'Annen', account_type: 'business', organization_name: 'Annen AS' })
  admin = await t.signUp('admin@example.com', { full_name: 'Admin' })
  await t.su('insert into public.system_admins (user_id) values ($1)', [admin])
  realOrg = await orgOf(owner)
  otherOrg = await orgOf(other)
  // Ekte kundedata som aldri skal berøres
  for (const org of [realOrg, otherOrg]) {
    const uid = org === realOrg ? owner : other
    const ing = (await t.as<{ id: string }>(uid, 'select public.save_ingredient($1, $2) as id', [org, { name: 'Ekte mel', package_size: 1, unit: 'kg', price: 20 }]))[0].id
    await t.as(uid, 'select public.save_recipe($1, $2, $3)', [org, { name: 'Ekte brød', yield_count: 2 }, [{ ingredient_id: ing, amount: 500, unit: 'g' }]])
    await t.as(uid, 'select public.save_cost_settings($1, $2)', [org, { staffRoles: [{ id: 'r1', name: 'Baker', mode: 'detaljert', hourlyWage: 300 }], operatingCosts: [] }])
  }
}, 120_000)

describe('opprette og fylle en demobedrift', () => {
  it('create_demo_organization lager en merket demo med Business Plus uten betaling', async () => {
    bakeryDemo = (await t.as<{ id: string }>(owner, `select public.create_demo_organization('bakeri') as id`))[0].id
    const o = (await t.su<{ is_demo: boolean; demo_kind: string; business_type: string; created_by: string; type: string }>('select * from public.organizations where id = $1', [bakeryDemo]))[0]
    expect(o).toMatchObject({ is_demo: true, demo_kind: 'bakeri', business_type: 'bakeri', created_by: owner, type: 'business' })
    const s = (await t.su<{ plan: string; status: string; external_customer_id: string | null; trial_ends_at: string | null }>('select * from public.subscriptions where organization_id = $1', [bakeryDemo]))[0]
    expect(s).toMatchObject({ plan: 'business_plus', status: 'active', external_customer_id: null, trial_ends_at: null })
    expect((await t.as<{ p: string }>(owner, 'select public.effective_plan($1) as p', [bakeryDemo]))[0].p).toBe('business_plus')
  })

  it('load_demo_data fyller demoen gjennom de vanlige lagringsfunksjonene', async () => {
    const p = bakeryPayload()
    const res = (await t.as<{ r: Record<string, number> }>(owner, 'select public.load_demo_data($1, $2) as r', [bakeryDemo, p]))[0].r
    expect(res.ingredients).toBe(40)
    expect(res.recipes).toBe(20)
    expect(res.history).toBe(p.history.length)
    const snap = await snapshotOf(bakeryDemo)
    expect(snap.equipment).toBe(p.equipment.length)
    expect(snap.suppliers).toBe(4)
    expect(snap.menus).toBe(p.menus.length)
    expect(snap.stock_movements).toBe(p.stock.length)
    expect(snap.waste_logs).toBe(p.waste.length)
    // Prishistorikk: startpris + én rad per prisendring (skrevet av triggeren) + tilbud
    const changes = p.ingredients.reduce((s, i) => s + i.price_changes.length, 0)
    expect(snap.ingredient_prices).toBe(40 + changes + p.offers.length)
    // Underoppskrifter er koblet
    expect(Number((await t.su<{ n: string }>('select count(*) as n from public.recipe_ingredients where organization_id = $1 and sub_recipe_id is not null', [bakeryDemo]))[0].n)).toBeGreaterThan(0)
    // Lønn ligger bare i staff_wages; cost_settings har bare rollenavn
    const wages = (await t.su<{ roles: { hourlyWage: number }[] }>('select roles from public.staff_wages where organization_id = $1', [bakeryDemo]))[0].roles
    expect(wages).toHaveLength(5)
    expect(wages.every((r) => r.hourlyWage > 0)).toBe(true)
    const pub = (await t.su<{ settings: { staffRoles: Record<string, unknown>[] } }>('select settings from public.cost_settings where organization_id = $1', [bakeryDemo]))[0].settings.staffRoles
    expect(pub.every((r) => Object.keys(r).sort().join() === 'id,name')).toBe(true)
  })

  it('historikken lagres uendret (beløp og øyeblikksbilde)', async () => {
    const p = bakeryPayload()
    const sum = (rows: { total_cost: number | string }[]) => rows.reduce((s, r) => s + Number(r.total_cost), 0)
    const db = await t.su<{ total_cost: string }>('select total_cost from public.baking_history where organization_id = $1', [bakeryDemo])
    expect(sum(db)).toBeCloseTo(sum(p.history), 0)
    const snap = (await t.su<{ snapshot: { demo: boolean } }>('select snapshot from public.baking_history where organization_id = $1 limit 1', [bakeryDemo]))[0].snapshot
    expect(snap.demo).toBe(true)
  })

  it('gjentatt innlasting gir ingen duplikater', async () => {
    const before = await snapshotOf(bakeryDemo)
    const again = (await t.as<{ id: string }>(owner, `select public.create_demo_organization('bakeri') as id`))[0].id
    expect(again).toBe(bakeryDemo)
    await t.as(owner, 'select public.load_demo_data($1, $2)', [bakeryDemo, bakeryPayload()])
    expect(await snapshotOf(bakeryDemo)).toEqual(before)
    expect(Number((await t.su<{ n: string }>(`select count(*) as n from public.organizations where created_by = $1 and is_demo`, [owner]))[0].n)).toBe(1)
  })

  it('demorestauranten er en egen organisasjon', async () => {
    const bistro = (await t.as<{ id: string }>(owner, `select public.create_demo_organization('restaurant') as id`))[0].id
    expect(bistro).not.toBe(bakeryDemo)
    const res = (await t.as<{ r: Record<string, number> }>(owner, 'select public.load_demo_data($1, $2) as r', [bistro, bistroPayload()]))[0].r
    expect(res).toMatchObject({ ingredients: 60, recipes: 25 })
    expect(await count('recipes', bakeryDemo)).toBe(20)
  })

  it('ugyldig demotype avvises', async () => {
    await expect(t.as(owner, `select public.create_demo_organization('sykehus')`)).rejects.toThrow(/INVALID/)
  })
})

describe('isolasjon fra ekte kundedata', () => {
  it('ekte bedrifter kan ikke fylles, tilbakestilles eller slettes med demofunksjonene', async () => {
    const before = await snapshotOf(realOrg)
    await expect(t.as(owner, 'select public.load_demo_data($1, $2)', [realOrg, bakeryPayload()])).rejects.toThrow(/FORBIDDEN/)
    await expect(t.as(owner, 'select public.delete_demo_organization($1)', [realOrg])).rejects.toThrow(/FORBIDDEN/)
    await expect(t.as(owner, `select public.set_demo_role($1, 'member')`, [realOrg])).rejects.toThrow(/FORBIDDEN/)
    expect(await snapshotOf(realOrg)).toEqual(before)
  })

  it('andre brukere kan verken se eller endre demoen', async () => {
    expect(await t.as(other, 'select id from public.organizations where id = $1', [bakeryDemo])).toHaveLength(0)
    expect(await t.as(other, 'select id from public.baking_history where organization_id = $1', [bakeryDemo])).toHaveLength(0)
    expect(await t.as(other, 'select roles from public.staff_wages where organization_id = $1', [bakeryDemo])).toHaveLength(0)
    await expect(t.as(other, 'select public.load_demo_data($1, $2)', [bakeryDemo, bakeryPayload()])).rejects.toThrow(/FORBIDDEN/)
    await expect(t.as(other, 'select public.delete_demo_organization($1)', [bakeryDemo])).rejects.toThrow(/FORBIDDEN/)
  })

  it('demoens rader kan ikke peke på en annen organisasjons rader', async () => {
    const foreignRecipe = (await t.su<{ id: string }>('select id from public.recipes where organization_id = $1 limit 1', [otherOrg]))[0].id
    const p = bakeryPayload()
    p.history[0] = { ...p.history[0], recipe_id: foreignRecipe }
    await expect(t.as(owner, 'select public.load_demo_data($1, $2)', [bakeryDemo, p])).rejects.toThrow()
    // Feilen ruller tilbake alt: demoen har fortsatt sine data
    expect(await count('recipes', bakeryDemo)).toBe(20)
    // Eksisterende id fra en annen organisasjon kan ikke kapres
    const p2 = bakeryPayload()
    p2.ingredients[0] = { ...p2.ingredients[0], id: (await t.su<{ id: string }>('select id from public.ingredients where organization_id = $1 limit 1', [otherOrg]))[0].id }
    await expect(t.as(owner, 'select public.load_demo_data($1, $2)', [bakeryDemo, p2])).rejects.toThrow()
    expect(await count('ingredients', otherOrg)).toBe(1)
    expect((await t.su<{ name: string }>('select name from public.ingredients where organization_id = $1', [otherOrg]))[0].name).toBe('Ekte mel')
  })

  it('for store nyttelaster avvises (ikke gratis lagring)', async () => {
    const p = bakeryPayload()
    const big = { ...p, history: Array.from({ length: 5001 }, () => p.history[0]) }
    await expect(t.as(owner, 'select public.load_demo_data($1, $2)', [bakeryDemo, big])).rejects.toThrow(/For mye/)
  })

  it('klienten kan ikke gjøre en ekte bedrift til demo eller omvendt', async () => {
    await expect(t.as(owner, 'update public.organizations set is_demo = true where id = $1', [realOrg])).rejects.toThrow()
    await expect(t.as(owner, 'update public.organizations set is_demo = false where id = $1', [bakeryDemo])).rejects.toThrow()
  })

  it('sletting av demoen berører bare demoen', async () => {
    const realBefore = await snapshotOf(realOrg)
    const otherBefore = await snapshotOf(otherOrg)
    const tmp = (await t.as<{ id: string }>(other, `select public.create_demo_organization('bakeri') as id`))[0].id
    await t.as(other, 'select public.load_demo_data($1, $2)', [tmp, bakeryPayload()])
    await t.as(other, 'select public.delete_demo_organization($1)', [tmp])
    expect(await t.su('select id from public.organizations where id = $1', [tmp])).toHaveLength(0)
    expect(await count('baking_history', tmp)).toBe(0)
    expect(await snapshotOf(realOrg)).toEqual(realBefore)
    expect(await snapshotOf(otherOrg)).toEqual(otherBefore)
    expect(await count('recipes', bakeryDemo)).toBe(20)
  })
})

describe('roller og skjult lønn i demo', () => {
  it('som ansatt får brukeren ikke lese lønn – med de ekte RLS-policyene', async () => {
    expect(await t.as(owner, 'select roles from public.staff_wages where organization_id = $1', [bakeryDemo])).toHaveLength(1)
    await t.as(owner, `select public.set_demo_role($1, 'member')`, [bakeryDemo])
    const role = (await t.su<{ role: string }>('select role from public.organization_members where organization_id = $1 and user_id = $2', [bakeryDemo, owner]))[0].role
    expect(role).toBe('member') // ikke automatisk forfremmet tilbake til eier
    expect(await t.as(owner, 'select roles from public.staff_wages where organization_id = $1', [bakeryDemo])).toHaveLength(0)
    const costs = (await t.as<{ settings: { staffRoles: Record<string, unknown>[]; calculationRate: number } }>(owner, 'select settings from public.cost_settings where organization_id = $1', [bakeryDemo]))[0].settings
    expect(JSON.stringify(costs.staffRoles)).not.toMatch(/hourlyWage|fixedHourlyCost/)
    expect(costs.calculationRate).toBeGreaterThan(0)
    await expect(t.as(owner, 'select public.save_cost_settings($1, $2)', [bakeryDemo, { staffRoles: [] }])).rejects.toThrow(/FORBIDDEN/)
    // Ansatt kan fortsatt registrere produksjon
    const rec = (await t.as<{ id: string }>(owner, 'select id from public.recipes where organization_id = $1 limit 1', [bakeryDemo]))[0].id
    await t.as(owner, `insert into public.baking_history (organization_id, recipe_id, recipe_name, count, kwh, price_per_kwh, electricity_cost, ingredient_cost, total_cost, cost_per_item)
                       values ($1, $2, 'Test', 1, 0, 1, 0, 0, 0, 0)`, [bakeryDemo, rec])
  })

  it('tilbakestilling gjør brukeren til eier igjen', async () => {
    await t.as(owner, 'select public.load_demo_data($1, $2)', [bakeryDemo, bakeryPayload()])
    const role = (await t.su<{ role: string }>('select role from public.organization_members where organization_id = $1 and user_id = $2', [bakeryDemo, owner]))[0].role
    expect(role).toBe('owner')
    expect(await t.as(owner, 'select roles from public.staff_wages where organization_id = $1', [bakeryDemo])).toHaveLength(1)
  })

  it('ekte bedrifter får fortsatt automatisk eier (ensure_org_has_owner)', async () => {
    const m = await t.signUp('medlem@example.com', { full_name: 'Medlem' })
    await t.as(owner, `select public.add_member_by_email($1, 'medlem@example.com', 'admin')`, [realOrg])
    await t.su(`update public.organization_members set role = 'member' where organization_id = $1 and user_id = $2`, [realOrg, owner])
    const owners = await t.su<{ user_id: string }>(`select user_id from public.organization_members where organization_id = $1 and role = 'owner'`, [realOrg])
    expect(owners.map((o) => o.user_id)).toEqual([m])
    await t.su(`update public.organization_members set role = 'owner' where organization_id = $1 and user_id = $2`, [realOrg, owner])
  })
})

describe('eksterne tjenester og betaling er av', () => {
  it('ingen medlemmer kan legges til i en demo', async () => {
    await expect(t.as(owner, `select public.add_member_by_email($1, 'annen@example.com', 'member')`, [bakeryDemo])).rejects.toThrow(/DEMO/)
  })

  it('AI-skanning avvises for demo selv når AI er slått på', async () => {
    await t.as(admin, 'select public.admin_set_ai_settings($1)', [{ enabled: true, monthly_cost_limit_usd: 50, max_scans_per_minute: 100 }])
    await expect(t.service(`select public.reserve_ai_scan($1, $2, 'oppskrift')`, [bakeryDemo, owner])).rejects.toThrow(/AI_DISABLED/)
    // Ekte bedrift kan fortsatt reservere
    const r = await t.service<{ r: { id: string } }>(`select public.reserve_ai_scan($1, $2, 'oppskrift') as r`, [realOrg, owner])
    expect(r[0].r.id).toBeTruthy()
  })

  it('demoen kan ikke kobles til Stripe eller få endret abonnement av admin', async () => {
    await expect(t.su(`update public.subscriptions set external_customer_id = 'cus_123' where organization_id = $1`, [bakeryDemo])).rejects.toThrow(/DEMO/)
    await expect(t.as(admin, `select public.admin_set_subscription($1, 'pro', 'active')`, [bakeryDemo])).rejects.toThrow(/DEMO/)
  })

  it('admin-oversikten teller ikke demobedrifter som kunder', async () => {
    const o = (await t.as<{ r: Record<string, number> }>(admin, 'select public.admin_overview() as r'))[0].r
    const realCount = Number((await t.su<{ n: string }>('select count(*) as n from public.organizations where not is_demo'))[0].n)
    expect(o.customers).toBe(realCount)
    expect(o.demo_organizations).toBeGreaterThan(0)
    const list = await t.as<{ organization_id: string }>(admin, 'select organization_id from public.admin_list_subscriptions()')
    expect(list.map((x) => x.organization_id)).not.toContain(bakeryDemo)
  })
})

describe('kontekst, utløp og egen bedrift', () => {
  it('get_my_context viser demofeltene', async () => {
    const ctx = (await t.as<{ c: { organizations: { id: string; is_demo: boolean; demo_kind: string | null; created_by_me: boolean; demo_expires_at: string | null }[] } }>(owner, 'select public.get_my_context() as c'))[0].c
    const demo = ctx.organizations.find((o) => o.id === bakeryDemo)!
    expect(demo).toMatchObject({ is_demo: true, demo_kind: 'bakeri', created_by_me: true })
    expect(demo.demo_expires_at).toBeTruthy()
    expect(ctx.organizations.find((o) => o.id === realOrg)).toMatchObject({ is_demo: false, demo_kind: null })
  })

  it('utløpte demoer slettes (bare av server eller ved ny demo), ekte bedrifter røres ikke', async () => {
    const before = await snapshotOf(realOrg)
    await expect(t.as(owner, 'select public.delete_expired_demos()')).rejects.toThrow()
    await t.su(`update public.organizations set demo_expires_at = now() - interval '1 day' where id = $1`, [bakeryDemo])
    expect((await t.service<{ n: number }>('select public.delete_expired_demos() as n'))[0].n).toBe(1)
    expect(await t.su('select id from public.organizations where id = $1', [bakeryDemo])).toHaveLength(0)
    expect(await snapshotOf(realOrg)).toEqual(before)
    // En ny demo kan lages igjen
    bakeryDemo = (await t.as<{ id: string }>(owner, `select public.create_demo_organization('bakeri') as id`))[0].id
    expect(bakeryDemo).toBeTruthy()
  })

  it('create_organization lager en tom bedrift på Free uten ny prøveperiode', async () => {
    const id = (await t.as<{ id: string }>(owner, `select public.create_organization('Lia Kafé AS', 'kafe') as id`))[0].id
    const o = (await t.su<{ is_demo: boolean; business_type: string; type: string }>('select * from public.organizations where id = $1', [id]))[0]
    expect(o).toMatchObject({ is_demo: false, business_type: 'kafe', type: 'business' })
    const s = (await t.su<{ plan: string; status: string; trial_ends_at: string | null }>('select * from public.subscriptions where organization_id = $1', [id]))[0]
    expect(s).toMatchObject({ plan: 'free', status: 'active', trial_ends_at: null })
    expect((await t.as<{ p: string }>(owner, 'select public.effective_plan($1) as p', [id]))[0].p).toBe('free')
    expect(await count('recipes', id)).toBe(0)
    const role = (await t.su<{ role: string }>('select role from public.organization_members where organization_id = $1 and user_id = $2', [id, owner]))[0].role
    expect(role).toBe('owner')
    await expect(t.as(owner, `select public.create_organization('  ', 'kafe')`)).rejects.toThrow(/INVALID/)
    await expect(t.as(owner, `select public.create_organization('X', 'privat')`)).rejects.toThrow(/INVALID/)
  })

  it('anonyme brukere kan ikke bruke demofunksjonene', async () => {
    await expect(t.asAnon(`select public.create_demo_organization('bakeri')`)).rejects.toThrow()
    await expect(t.asAnon(`select public.create_organization('X', 'kafe')`)).rejects.toThrow()
  })
})
