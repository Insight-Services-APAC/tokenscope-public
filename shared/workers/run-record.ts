import { NESTED_FIELD_LABELS, nestedFieldLabel, nestedValueLabel, runFieldLabel, type RunFieldUnit } from './run-field-labels'

export interface RunRow {
  key: string
  label: string
  value: string
  raw: boolean
}

export interface RunSection {
  group: string
  rows: RunRow[]
}

export interface RunZero {
  key: string
  label: string
}

export interface RunComplex {
  key: string
  label: string
  raw: boolean
  json: string
}

export interface RunRecordView {
  sections: RunSection[]
  zeros: RunZero[]
  complex: RunComplex[]
}

export const OTHER_GROUP = 'Other fields'
const EMPTY = 'None'

function isScalar(v: unknown): v is string | number | boolean | null {
  return v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function num(n: number): string {
  return n.toLocaleString('en-AU')
}

export function formatRunValue(v: string | number | boolean | null, unit: RunFieldUnit | null): string {
  if (v === null) return EMPTY
  if (typeof v === 'boolean') return v ? 'Yes' : 'No'
  if (typeof v === 'number') {
    if (unit === 'ms') return `${num(v)} ms`
    if (unit === 'minutes') return `${num(v)} min`
    if (unit === 'mb') return `${num(v)} MB`
    return num(v)
  }
  return v === '' ? EMPTY : v
}

function toJson(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2) ?? String(v)
  } catch {
    return String(v)
  }
}

interface Flat {
  key: string
  label: string
  group: string
  unit: RunFieldUnit | null
  raw: boolean
  value: string | number | boolean | null
}

function flatten(key: string, value: unknown, out: Flat[], complex: RunComplex[], parent: { key: string; label: string; group: string; known: boolean } | null): void {
  const known = runFieldLabel(key)
  const childLabel = parent?.known ? nestedFieldLabel(parent.key, key) : null
  const label = childLabel ?? known?.label ?? key
  if (isScalar(value)) {
    out.push({
      key,
      label: parent ? `${parent.label}: ${label}` : label,
      group: known?.group ?? parent?.group ?? OTHER_GROUP,
      unit: known?.unit ?? null,
      raw: childLabel === null && known === null,
      value: parent?.known && typeof value === 'string' ? nestedValueLabel(parent.key, key, value) : value,
    })
    return
  }
  const nestedKey = parent ? `${parent.key}.${key}` : null
  if (isPlainObject(value) && parent?.known && nestedKey !== null && Object.hasOwn(NESTED_FIELD_LABELS, nestedKey)) {
    for (const [k, v] of Object.entries(value)) flatten(k, v, out, complex, { key: nestedKey, label: `${parent.label}: ${label}`, group: parent.group, known: true })
    return
  }
  if (isPlainObject(value) && parent === null) {
    const entries = Object.entries(value)
    if (entries.length > 0 && (known !== null || entries.every(([, v]) => isScalar(v)))) {
      for (const [k, v] of entries) flatten(k, v, out, complex, { key, label, group: known?.group ?? OTHER_GROUP, known: known !== null })
      return
    }
  }
  complex.push({ key, label: parent ? `${parent.label}: ${label}` : label, raw: childLabel === null && known === null, json: toJson(value) })
}

export function buildRunRecord(result: Record<string, unknown>, skip: ReadonlySet<string> = new Set()): RunRecordView {
  const flat: Flat[] = []
  const complex: RunComplex[] = []
  for (const [k, v] of Object.entries(result)) {
    if (skip.has(k)) continue
    flatten(k, v, flat, complex, null)
  }
  const zeros: RunZero[] = []
  const bySection = new Map<string, RunRow[]>()
  for (const f of flat) {
    if (f.value === 0 && (f.unit === 'count' || f.unit === null) && !f.raw) {
      zeros.push({ key: f.key, label: f.label })
      continue
    }
    const rows = bySection.get(f.group) ?? []
    rows.push({ key: f.key, label: f.label, value: formatRunValue(f.value, f.unit), raw: f.raw })
    bySection.set(f.group, rows)
  }
  const sections = [...bySection.entries()]
    .map(([group, rows]) => ({ group, rows }))
    .sort((a, b) => (a.group === OTHER_GROUP ? 1 : 0) - (b.group === OTHER_GROUP ? 1 : 0))
  return { sections, zeros, complex }
}

export function zeroLine(zeros: readonly RunZero[]): string | null {
  if (zeros.length === 0) return null
  return `Nothing this run for: ${zeros.map((z) => z.label).join('; ')}.`
}
