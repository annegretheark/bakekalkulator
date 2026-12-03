import { useState } from 'react'
import { Building2, ChefHat, Croissant, FlaskConical, Loader2, Plus, RotateCcw, Trash2, UserCog } from 'lucide-react'
import { useAuth } from '../hooks/useAuth'
import { Card, Notice, SelectField, TextField } from './ui'
import { createOrganization, deleteDemo, loadDemo, resetDemo, setDemoRole } from '../services/demo'
import { BUSINESS_ORG_TYPES, BUSINESS_TYPE_NAMES } from '../lib/businessTypes'
import { formatDate } from '../utils/format'
import { navigate } from '../hooks/useRoute'
import type { BusinessType } from '../types'
import type { OrgContext } from '../context/authContext'
import type { DemoKind } from '../demo/types'

const KIND_NAMES: Record<DemoKind, string> = { bakeri: 'demobakeriet', restaurant: 'demorestauranten' }

/** Kjør en demohandling: bytt til organisasjonen og last dataene på nytt. */
function useDemoActions() {
  const auth = useAuth()
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<{ tone: 'info' | 'error'; text: string } | null>(null)

  const run = async (label: string, fn: () => Promise<string | null>, success: string) => {
    setBusy(label)
    setMsg(null)
    try {
      const switchTo = await fn()
      if (switchTo) await auth.setActiveOrg(switchTo)
      else await auth.refresh()
      auth.reloadData()
      setMsg({ tone: 'info', text: success })
    } catch (e) {
      setMsg({ tone: 'error', text: e instanceof Error ? e.message : 'Noe gikk galt.' })
    } finally {
      setBusy(null)
    }
  }
  return { auth, busy, msg, run }
}

/** Bedrifter brukeren kan bytte til når en demo slettes: den første ekte. */
const firstReal = (orgs: OrgContext[], except: string) => orgs.find((o) => !o.is_demo && o.id !== except)?.id ?? null

/** Demo og bedrifter på Konto-siden. */
export function DemoPanel() {
  const { auth, busy, msg, run } = useDemoActions()
  const client = auth.client
  const orgs = auth.context?.organizations ?? []
  const demos = orgs.filter((o) => o.is_demo && o.created_by_me)
  const [name, setName] = useState('')
  const [type, setType] = useState<Exclude<BusinessType, 'privat'>>('bakeri')
  if (!client) return null

  const load = (kind: DemoKind) => run(`load:${kind}`, async () => (await loadDemo(client, kind)).organizationId,
    `Du er nå i ${KIND_NAMES[kind]}. Dataene er fiktive og laget for dagens dato.`)

  return (
    <Card title="Demo og bedrifter" icon={FlaskConical}>
      <p className="muted small">
        Prøv appen med en ferdig utfylt bedrift: 90 dager med produksjon, salg, lager, svinn og strømpriser.
        Demobedriftene er helt atskilt fra dine ekte data, sender ingen e-post, bruker ingen betaling eller AI,
        og slettes automatisk etter 30 dager.
      </p>
      {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}
      <div className="actions">
        <button className="btn primary" disabled={!!busy} onClick={() => load('bakeri')}>
          {busy === 'load:bakeri' ? <Loader2 size={16} className="spin" /> : <Croissant size={16} />} Last inn demobakeri
        </button>{' '}
        <button className="btn primary" disabled={!!busy} onClick={() => load('restaurant')}>
          {busy === 'load:restaurant' ? <Loader2 size={16} className="spin" /> : <ChefHat size={16} />} Last inn demorestaurant
        </button>
      </div>

      {demos.length > 0 && (
        <>
          <h3 className="sub-head">Dine demobedrifter</h3>
          <ul className="member-list">
            {demos.map((o) => (
              <li key={o.id}>
                <span>
                  <strong>{o.name}</strong>
                  <small>{o.id === auth.activeOrg?.id ? 'Aktiv nå · ' : ''}slettes {o.demo_expires_at ? formatDate(o.demo_expires_at) : 'om 30 dager'}</small>
                </span>
                <span>
                  {o.id !== auth.activeOrg?.id && (
                    <button className="btn ghost" disabled={!!busy} onClick={() => run(`open:${o.id}`, async () => o.id, `Du er nå i ${o.name}.`)}>Åpne</button>
                  )}{' '}
                  <button className="btn ghost" disabled={!!busy} onClick={() => confirm(`Tilbakestille ${o.name}? Alle endringer i demoen erstattes med nye demodata.`)
                    && run(`reset:${o.id}`, async () => { await resetDemo(client, o.id, o.demo_kind ?? 'bakeri'); return null }, 'Demodataene er tilbakestilt.')}>
                    <RotateCcw size={16} /> Tilbakestill
                  </button>{' '}
                  <button className="icon-btn danger" aria-label={`Slett ${o.name}`} disabled={!!busy} onClick={() => confirm(`Slette ${o.name}? Bare demobedriften slettes – dine ekte data berøres ikke.`)
                    && run(`delete:${o.id}`, async () => { await deleteDemo(client, o.id); return o.id === auth.activeOrg?.id ? firstReal(orgs, o.id) : null }, 'Demobedriften er slettet.')}>
                    <Trash2 size={16} />
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}

      <h3 className="sub-head"><Building2 size={16} /> Opprett egen bedrift</h3>
      <p className="muted small">En tom bedrift uten demodata, på Free. Du blir eier og kan invitere ansatte.</p>
      <div className="inline-form">
        <TextField label="Navn på bedriften" value={name} onChange={setName} />
        <SelectField<Exclude<BusinessType, 'privat'>> label="Virksomhetstype" value={type} onChange={setType}
          options={BUSINESS_ORG_TYPES.map((b) => ({ value: b, label: BUSINESS_TYPE_NAMES[b] }))} />
        <button className="btn ghost" disabled={!!busy || !name.trim()} onClick={() => run('create', async () => {
          const id = await createOrganization(client, name.trim(), type)
          setName('')
          return id
        }, 'Bedriften er opprettet og er nå aktiv.')}>
          <Plus size={16} /> Opprett
        </button>
      </div>
    </Card>
  )
}

/** Tydelig merking øverst på alle sider når aktiv organisasjon er en demo. */
export function DemoBanner() {
  const { auth, busy, msg, run } = useDemoActions()
  const org = auth.activeOrg
  if (!org?.is_demo || !auth.client) return null
  const client = auth.client
  const own = !!org.created_by_me
  const asMember = org.role === 'member'
  const orgs = auth.context?.organizations ?? []
  const real = firstReal(orgs, org.id)

  return (
    <div className="notice notice-warn offline-banner demo-banner" role="status" aria-label="Demomodus">
      <FlaskConical size={18} aria-hidden />
      <div>
        <strong>Demomodus – {org.name}.</strong> Alle personer, leverandører og tall er fiktive.
        {asMember && ' Du ser appen som vanlig ansatt: lønn og timekostnad er skjult.'}
        {msg?.tone === 'error' && <> <span className="neg">{msg.text}</span></>}
        <div className="demo-banner-actions">
          {own && (
            <button className="link" disabled={!!busy} onClick={() => run('role', async () => { await setDemoRole(client, org.id, asMember ? 'owner' : 'member'); return null },
              asMember ? 'Du ser nå demoen som eier.' : 'Du ser nå demoen som ansatt.')}>
              <UserCog size={14} /> {asMember ? 'Se som eier' : 'Se som ansatt'}
            </button>
          )}
          {own && (
            <button className="link" disabled={!!busy} onClick={() => confirm('Tilbakestille demodataene? Alle endringer i demoen erstattes.')
              && run('reset', async () => { await resetDemo(client, org.id, org.demo_kind ?? 'bakeri'); return null }, 'Demodataene er tilbakestilt.')}>
              <RotateCcw size={14} /> Tilbakestill
            </button>
          )}
          {real && (
            <button className="link" disabled={!!busy} onClick={() => run('leave', async () => real, 'Du er tilbake i din bedrift.')}>
              Tilbake til min bedrift
            </button>
          )}
          <button className="link" onClick={() => navigate('konto')}>Administrer demo</button>
          {busy && <Loader2 size={14} className="spin" aria-label="Arbeider …" />}
        </div>
      </div>
    </div>
  )
}
