// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { AuthValue, OrgContext } from '../context/authContext'

const rpc = vi.fn()
const setActiveOrg = vi.fn(async () => {})
const reloadData = vi.fn()
const refresh = vi.fn(async () => {})
let activeOrg: OrgContext | null = null
let orgs: OrgContext[] = []

vi.mock('../hooks/useAuth', () => ({
  useAuth: (): Partial<AuthValue> => ({
    configured: true, client: { rpc } as unknown as AuthValue['client'], user: { id: 'u1' } as AuthValue['user'],
    activeOrg, context: { profile: null, settings: null, is_system_admin: false, organizations: orgs },
    plan: 'business_plus', setActiveOrg, reloadData, refresh, dataVersion: 0,
  }),
}))

const { DemoBanner, DemoPanel } = await import('../components/DemoPanel')

const org = (p: Partial<OrgContext>): OrgContext => ({
  id: 'real', name: 'Ekte Bakeri AS', type: 'business', role: 'owner', member_count: 1, subscription: null, features: null,
  is_demo: false, demo_kind: null, demo_expires_at: null, created_by_me: true, ...p,
})
const demo = org({ id: 'demo1', name: 'Lia Håndverksbakeri (demo)', is_demo: true, demo_kind: 'bakeri', demo_expires_at: '2027-01-02T00:00:00Z' })

beforeEach(() => {
  rpc.mockReset()
  rpc.mockImplementation(async (fn: string) => {
    if (fn === 'create_demo_organization') return { data: 'demo1', error: null }
    if (fn === 'load_demo_data') return { data: { ingredients: 40, recipes: 20, history: 1300, stock: 900, waste: 600, expires_at: '2027-01-02' }, error: null }
    return { data: null, error: null }
  })
  setActiveOrg.mockClear(); reloadData.mockClear(); refresh.mockClear()
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('demobanner', () => {
  it('vises ikke for en ekte bedrift', () => {
    activeOrg = org({}); orgs = [activeOrg]
    render(<DemoBanner />)
    expect(screen.queryByText(/Demomodus/)).toBeNull()
  })

  it('viser tydelig at brukeren er i demomodus', () => {
    activeOrg = demo; orgs = [org({}), demo]
    render(<DemoBanner />)
    expect(screen.getByRole('status', { name: 'Demomodus' }).textContent).toMatch(/Demomodus – Lia Håndverksbakeri \(demo\)\..*fiktive/)
    expect(screen.getByText(/Se som ansatt/)).toBeTruthy()
    expect(screen.getByText(/Tilbake til min bedrift/)).toBeTruthy()
  })

  it('«Se som ansatt» bytter rolle på serveren og laster dataene på nytt', async () => {
    activeOrg = demo; orgs = [demo]
    render(<DemoBanner />)
    await act(async () => { fireEvent.click(screen.getByText(/Se som ansatt/)) })
    expect(rpc).toHaveBeenCalledWith('set_demo_role', { org: 'demo1', new_role: 'member' })
    expect(reloadData).toHaveBeenCalled()
  })

  it('som ansatt forklares det at lønn er skjult', () => {
    activeOrg = { ...demo, role: 'member' }; orgs = [activeOrg]
    render(<DemoBanner />)
    expect(screen.getByText(/lønn og timekostnad er skjult/)).toBeTruthy()
    expect(screen.getByText(/Se som eier/)).toBeTruthy()
  })
})

describe('demopanel', () => {
  it('«Last inn demobakeri» oppretter demoen, fyller den og bytter til den', async () => {
    activeOrg = org({}); orgs = [activeOrg]
    render(<DemoPanel />)
    await act(async () => { fireEvent.click(screen.getByText(/Last inn demobakeri/)) })
    // Generatoren lastes dynamisk – vent til hele kjeden er ferdig
    await act(async () => { await vi.waitFor(() => expect(setActiveOrg).toHaveBeenCalled(), { timeout: 5000 }) })
    expect(rpc).toHaveBeenNthCalledWith(1, 'create_demo_organization', { kind: 'bakeri' })
    const [fn, args] = rpc.mock.calls[1] as [string, { org: string; payload: { ingredients: unknown[]; recipes: unknown[]; history: unknown[] } }]
    expect(fn).toBe('load_demo_data')
    expect(args.org).toBe('demo1')
    expect(args.payload.ingredients).toHaveLength(40)
    expect(args.payload.recipes).toHaveLength(20)
    expect(args.payload.history.length).toBeGreaterThan(500)
    expect(setActiveOrg).toHaveBeenCalledWith('demo1')
    expect(reloadData).toHaveBeenCalled()
  })

  it('sletting krever bekreftelse og sender brukeren tilbake til sin ekte bedrift', async () => {
    activeOrg = demo; orgs = [org({}), demo]
    render(<DemoPanel />)
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await act(async () => { fireEvent.click(screen.getByLabelText(/Slett Lia Håndverksbakeri/)) })
    expect(rpc).not.toHaveBeenCalled()
    confirmSpy.mockReturnValue(true)
    await act(async () => { fireEvent.click(screen.getByLabelText(/Slett Lia Håndverksbakeri/)) })
    expect(rpc).toHaveBeenCalledWith('delete_demo_organization', { org: 'demo1' })
    expect(setActiveOrg).toHaveBeenCalledWith('real')
  })

  it('lister bare demoer brukeren selv har laget', () => {
    activeOrg = org({}); orgs = [activeOrg, demo, { ...demo, id: 'x', name: 'Andres demo', created_by_me: false }]
    render(<DemoPanel />)
    expect(screen.getByText('Lia Håndverksbakeri (demo)')).toBeTruthy()
    expect(screen.queryByText('Andres demo')).toBeNull()
  })

  it('«Opprett egen bedrift» lager en tom bedrift og bytter til den', async () => {
    activeOrg = org({}); orgs = [activeOrg]
    rpc.mockImplementation(async () => ({ data: 'new1', error: null }))
    render(<DemoPanel />)
    fireEvent.change(screen.getByLabelText('Navn på bedriften'), { target: { value: 'Lia Kafé AS' } })
    await act(async () => { fireEvent.click(screen.getByText('Opprett')) })
    expect(rpc).toHaveBeenCalledWith('create_organization', { org_name: 'Lia Kafé AS', business: 'bakeri' })
    expect(setActiveOrg).toHaveBeenCalledWith('new1')
  })

  it('viser feilen fra serveren', async () => {
    activeOrg = org({}); orgs = [activeOrg]
    rpc.mockImplementation(async () => ({ data: null, error: { message: 'FORBIDDEN: Bare egne demobedrifter kan fylles med demodata.' } }))
    render(<DemoPanel />)
    await act(async () => { fireEvent.click(screen.getByText(/Last inn demorestaurant/)) })
    expect(screen.getByText('Bare egne demobedrifter kan fylles med demodata.')).toBeTruthy()
  })
})
