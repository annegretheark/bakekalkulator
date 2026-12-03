import type { SupabaseClient } from '@supabase/supabase-js'
import type { BusinessType } from '../types'
import type { DemoKind } from '../demo/types'
import { dbErrorMessage } from './storage/mappers'

/**
 * Demobedrifter. Alt går gjennom RPC-er som bare virker på demobedrifter
 * brukeren selv har laget – ekte bedrifter kan aldri tømmes eller slettes herfra.
 * Ingen e-post, betaling eller eksterne tjenester brukes.
 */
type Client = Pick<SupabaseClient, 'rpc'>

async function call<T>(client: Client, fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await client.rpc(fn, args)
  if (error) throw new Error(dbErrorMessage(error))
  return data as T
}

export interface DemoLoadResult {
  organizationId: string
  ingredients: number
  recipes: number
  history: number
  stock: number
  waste: number
  expires_at: string
}

/** Fyller (eller tilbakestiller) en demobedrift med nye data generert for dagens dato. */
export async function fillDemo(client: Client, org: string, kind: DemoKind, today = new Date()): Promise<DemoLoadResult> {
  // Lastes først når en demo faktisk lastes inn (holder hovedpakken liten)
  const [{ generateDemo }, { buildDemoPayload }] = await Promise.all([import('../demo/generate'), import('../demo/payload')])
  const payload = buildDemoPayload(generateDemo(kind, { today }))
  const res = await call<Omit<DemoLoadResult, 'organizationId'>>(client, 'load_demo_data', { org, payload })
  return { organizationId: org, ...res }
}

/**
 * Last inn demobakeri eller demorestaurant. Finnes demoen fra før, gjenbrukes
 * den (ingen duplikat) og dataene lastes på nytt.
 */
export async function loadDemo(client: Client, kind: DemoKind, today = new Date()): Promise<DemoLoadResult> {
  const org = await call<string>(client, 'create_demo_organization', { kind })
  return fillDemo(client, org, kind, today)
}

export const resetDemo = fillDemo

export async function deleteDemo(client: Client, org: string): Promise<void> {
  await call<null>(client, 'delete_demo_organization', { org })
}

/** Se demoen som eier eller som vanlig ansatt (uten tilgang til lønn). */
export async function setDemoRole(client: Client, org: string, role: 'owner' | 'member'): Promise<void> {
  await call<null>(client, 'set_demo_role', { org, new_role: role })
}

/** Egen, tom bedrift (Free, ingen ny prøveperiode). */
export async function createOrganization(client: Client, name: string, businessType: Exclude<BusinessType, 'privat'>): Promise<string> {
  return call<string>(client, 'create_organization', { org_name: name, business: businessType })
}
