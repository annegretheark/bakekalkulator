/**
 * Forutsigbare tilfeldige tall for demodata. Samme frø gir samme rekke, så
 * demodataene blir like hver gang (bare datoene følger dagens dato).
 */
export type Rng = () => number

export function hashString(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/** mulberry32: rask og god nok for simulering. */
export function seededRng(seed: string | number): Rng {
  let a = typeof seed === 'number' ? seed >>> 0 : hashString(seed)
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Normalfordelt tall (Box–Muller). */
export function gauss(rng: Rng, mean = 0, sd = 1): number {
  const u = Math.max(rng(), 1e-12)
  const v = rng()
  return mean + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

/** Faktor rundt 1 med gitt standardavvik, aldri under `min`. */
export function noise(rng: Rng, sd: number, min = 0.3): number {
  return Math.max(min, gauss(rng, 1, sd))
}

/** Deterministiske UUID v4-er (for tester). Appen bruker crypto.randomUUID. */
export function seededUuid(seed: string): () => string {
  const rng = seededRng(seed)
  const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rng() * 16).toString(16)).join('')
  return () => `${hex(8)}-${hex(4)}-4${hex(3)}-${'89ab'[Math.floor(rng() * 4)]}${hex(3)}-${hex(12)}`
}
