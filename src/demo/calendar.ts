import { toLocalDateKey } from '../utils/format'

/** Første påskedag (gregoriansk, Meeus/Jones/Butcher). */
export function easterSunday(year: number): Date {
  const a = year % 19
  const b = Math.floor(year / 100)
  const c = year % 100
  const d = Math.floor(b / 4)
  const e = b % 4
  const f = Math.floor((b + 8) / 25)
  const g = Math.floor((b - f + 1) / 3)
  const h = (19 * a + b - d - g + 15) % 30
  const i = Math.floor(c / 4)
  const k = c % 4
  const l = (32 + 2 * e + 2 * i - h - k) % 7
  const m = Math.floor((a + 11 * h + 22 * l) / 451)
  const month = Math.floor((h + l - 7 * m + 114) / 31)
  const day = ((h + l - 7 * m + 114) % 31) + 1
  return new Date(year, month - 1, day)
}

const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)

/** Norske helligdager (stengt) for et år, som datonøkler YYYY-MM-DD. */
export function norwegianHolidays(year: number): Map<string, string> {
  const e = easterSunday(year)
  const list: [Date, string][] = [
    [new Date(year, 0, 1), 'Første nyttårsdag'],
    [addDays(e, -3), 'Skjærtorsdag'],
    [addDays(e, -2), 'Langfredag'],
    [e, 'Første påskedag'],
    [addDays(e, 1), 'Andre påskedag'],
    [new Date(year, 4, 1), 'Arbeidernes dag'],
    [new Date(year, 4, 17), 'Grunnlovsdag'],
    [addDays(e, 39), 'Kristi himmelfartsdag'],
    [addDays(e, 49), 'Første pinsedag'],
    [addDays(e, 50), 'Andre pinsedag'],
    [new Date(year, 11, 25), 'Første juledag'],
    [new Date(year, 11, 26), 'Andre juledag'],
  ]
  return new Map(list.map(([d, n]) => [toLocalDateKey(d), n]))
}

/** Halve dager (julaften, nyttårsaften): kortere åpningstid. */
export function isHalfDay(d: Date): boolean {
  return d.getMonth() === 11 && (d.getDate() === 24 || d.getDate() === 31)
}

/** Er datoen innenfor en sesong gitt som MM-DD (kan gå over nyttår)? */
export function inSeason(d: Date, from: string, to: string): boolean {
  const md = toLocalDateKey(d).slice(5)
  return from <= to ? md >= from && md <= to : md >= from || md <= to
}

export { addDays }
