import { equipmentToRpc, historyToRow, ingredientToRpc, menuToRpc, offerToRow, recipeToRpc, stockToRow, supplierToRow } from '../services/storage/mappers'
import type { DemoDataset } from './types'

/** Fjerner organization_id: serveren setter den selv (aldri klientens verdi). */
function withoutOrg<T extends { organization_id: string }>(row: T): Omit<T, 'organization_id'> {
  const { organization_id: _ignored, ...rest } = row
  void _ignored
  return rest
}

/**
 * Nyttelast til RPC-en load_demo_data. Samme mappere som resten av appen, så
 * dataene har nøyaktig det formatet de vanlige lagringsfunksjonene forventer.
 */
export function buildDemoPayload(ds: DemoDataset) {
  return {
    business_type: ds.businessType,
    electricity: ds.electricity,
    suppliers: ds.suppliers.map((s) => withoutOrg(supplierToRow(s, ''))),
    ingredients: ds.ingredients.map((i) => ({
      ...ingredientToRpc({ ...i, price: i.initialPrice, priceUpdated: i.initialDate }),
      price_changes: i.priceChanges.map((c) => ({ price: c.price, price_updated: c.date })),
    })),
    equipment: ds.equipment.map(equipmentToRpc),
    costs: ds.costs,
    recipes: ds.recipes.map(recipeToRpc),
    menus: ds.menus.map(menuToRpc),
    offers: ds.offers.map((p) => withoutOrg(offerToRow(p, ''))),
    history: ds.history.map((l) => withoutOrg(historyToRow(l, '', l.snapshot ?? {}))),
    stock: ds.stock.map((m) => withoutOrg(stockToRow(m, ''))),
    waste: ds.waste.map((w) => ({
      id: w.id, logged_at: w.loggedAt, ingredient_id: w.ingredientId, recipe_id: w.recipeId, name: w.name.slice(0, 200),
      amount: w.amount, unit: w.unit, cost: Math.round(Math.max(0, w.cost) * 100) / 100, reason: w.reason, note: w.note.slice(0, 500),
    })),
  }
}

export type DemoPayload = ReturnType<typeof buildDemoPayload>
