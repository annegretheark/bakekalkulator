import type { EquipmentItem, Ingredient, Recipe } from '../types'
import { ingredientExtras } from './defaults'
import { toLocalDateKey, uid } from '../utils/format'

/** Tom ingrediens med dagens dato. */
export const blankIngredient = (): Ingredient => ({
  id: uid(), name: '', category: '', packageSize: 1, unit: 'kg', price: 0, store: '', priceUpdated: toLocalDateKey(new Date()), allergens: {}, allergensChecked: true, ...ingredientExtras(),
})

/**
 * Overlevering fra «Skann»-siden til skjemaene for ingrediens, oppskrift og utstyr.
 * Holdes bare i minnet: et utkast som ikke åpnes, forsvinner ved ny innlasting.
 */
let ingredient: { draft: Ingredient; message: string } | null = null
let recipe: { draft: Recipe; message: string } | null = null
let equipment: { draft: EquipmentItem; message: string } | null = null

export function handOffIngredient(draft: Ingredient, message: string) { ingredient = { draft, message } }
export function takeIngredient() { const v = ingredient; ingredient = null; return v }
export function handOffRecipe(draft: Recipe, message: string) { recipe = { draft, message } }
export function takeRecipe() { const v = recipe; recipe = null; return v }
export function handOffEquipment(draft: EquipmentItem, message: string) { equipment = { draft, message } }
export function takeEquipment() { const v = equipment; equipment = null; return v }
