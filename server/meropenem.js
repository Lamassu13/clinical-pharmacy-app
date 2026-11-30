// «استمارة متابعة الميروبينيم» — derived entirely from saved charts, nothing stored. Pure, so
// the course / D-number rules can be tested without a database (see meropenem.test.js).
import { doseText } from '../shared/dose.js'

// The dose wording lives in shared/dose.js (the patient-entry form uses it too).
export { strengthMg, doseText } from '../shared/dose.js'

export const MEROPENEM_SQL_PATTERN = '(meronem|meropenem)'

// How far before the month's first day to look, so a course already running on the 1st keeps
// its real D-number instead of restarting at D1. 35 days, the owner's choice (2026-11-17, was 60):
// the longest course they need counted right. A course older than that on the 1st is counted from
// the window's first day, so its D-number is too low (D36 at the least, on the 1st) and the dispensing
// form leaves its days and start blank (capped). Every course read covers this window hospital-wide on a
// tenth of a core, so each day here costs time on every cold read.
export const LOOKBACK_DAYS = 35

// A move to another ward keeps the course going: up to this many days on no chart at all between the
// last dose on the old ward and the first on the new one (the transfer itself) are not off-days.
export const TRANSFER_DAYS = 3

const DAY_MS = 86400000
const toDay = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY_MS)
const toIso = (day) => new Date(day * DAY_MS).toISOString().slice(0, 10)
const nameKey = (value) => String(value ?? '').trim().replace(/\s+/g, ' ')

export const monthStart = (iso) => `${iso.slice(0, 8)}01`
export const windowStart = (iso) => toIso(toDay(monthStart(iso)) - LOOKBACK_DAYS)

export const wardKeyOf = (floor, ward) => `${floor ?? ''}|${ward}`
const wardLabelOf = (floor, ward) => (floor ? `الطابق ${floor} — ${ward}` : ward)

// cells:    [{ date, floor, ward, name, patientId, medicine, quantity }] — Meronem cells with a
//           quantity, hospital-wide (a patient may have been dosed on another ward first).
// presence: [{ date, floor, ward, name, patientId }] — named chart rows on this ward, plus rows
//           anywhere carrying an ID seen in `cells`.
// charted:  [{ date, floor, ward }] — the days each ward has a chart with a named patient.
// overrides: [{ patientKey, date, n }] oldest first — a typed course day: on `date` the patient is Dn,
//           and the rest of that course counts on from it.
// gapDays:  for a medicine not given every day (IVIG): doses up to this many days apart are one course, whatever was
//           charted in between (14: a dose on the 1st and the next on the 15th). 0 (every antibiotic) leaves the
//           off-day rule below alone.
// All over the lookback window. Returns this ward's rows for the month of `date`, up to `date` — or from `since`
// (inside the window) instead of the month's first day, for a list that reaches back across a month's start.
export const buildMeropenemForm = ({ date, floor, ward, cells, presence, charted, perDay = 3, overrides = [], since = null, gapDays = 0 }) => {
  const here = wardKeyOf(floor, ward)
  const chartedByWard = new Map()
  charted.forEach((row) => {
    const key = wardKeyOf(row.floor, row.ward)
    if (!chartedByWard.has(key)) chartedByWard.set(key, new Set())
    chartedByWard.get(key).add(row.date)
  })
  const isCharted = (wardKey, iso) => chartedByWard.get(wardKey)?.has(iso) ?? false

  // Patient key: the ID; else the ID the same name carries on the same ward (typed on one day,
  // added the next); else the name, which only ever matches on that one ward. A name that has carried
  // more than one ID on a ward takes the latest-dated one (the larger ID on a tie), whatever order the
  // rows arrive in.
  const idByWardName = new Map() // ward|name -> { id, date }
  ;[...cells, ...presence].forEach((row) => {
    if (!row.patientId) return
    const key = `${wardKeyOf(row.floor, row.ward)}|${nameKey(row.name)}`
    const saved = idByWardName.get(key)
    if (!saved || row.date > saved.date || (row.date === saved.date && row.patientId > saved.id)) idByWardName.set(key, { id: row.patientId, date: row.date })
  })
  const keyOf = (row) => {
    const wardKey = wardKeyOf(row.floor, row.ward)
    const id = row.patientId || idByWardName.get(`${wardKey}|${nameKey(row.name)}`)?.id
    return id ? `id:${id}` : `name:${wardKey}|${nameKey(row.name)}`
  }

  const patients = new Map() // key -> { name, patientId, doses: Map(date -> [{ wardKey, text }]), seen: Map(date -> Set(wardKey)) }
  const patientOf = (key) => {
    if (!patients.has(key)) patients.set(key, { name: '', patientId: '', doses: new Map(), seen: new Map() })
    return patients.get(key)
  }
  cells.forEach((cell) => {
    const patient = patientOf(keyOf(cell))
    // Rows arrive date-ordered, so the latest name / ID wins.
    if (nameKey(cell.name)) patient.name = nameKey(cell.name)
    if (cell.patientId) patient.patientId = cell.patientId
    if (!patient.doses.has(cell.date)) patient.doses.set(cell.date, [])
    patient.doses.get(cell.date).push({ wardKey: wardKeyOf(cell.floor, cell.ward), text: doseText(cell.medicine, cell.quantity, perDay) })
  })
  presence.forEach((row) => {
    const patient = patients.get(keyOf(row))
    if (!patient) return // never on Meronem — not this form's business
    if (!patient.seen.has(row.date)) patient.seen.set(row.date, new Set())
    patient.seen.get(row.date).add(wardKeyOf(row.floor, row.ward))
  })

  const first = since || monthStart(date)
  const hereCharted = [...(chartedByWard.get(here) || [])].filter((iso) => iso <= date).sort()
  const latestCharted = hereCharted[hereCharted.length - 1]
  const wardLabels = new Map(presence.map((row) => [wardKeyOf(row.floor, row.ward), wardLabelOf(row.floor, row.ward)]))

  const rows = []
  patients.forEach((patient, key) => {
    const doseDates = [...patient.doses.keys()].sort()
    // Course walk, calendar day by calendar day. A dose day counts. An off-day — on some chart
    // without Meronem, or absent while their ward charted — is held as pending; so is a day their
    // ward has no chart at all (Friday). At the next dose: at most one off-day in between is a
    // charting slip, forgiven and flagged; two or more mean the course ended, so restart at D1. Except a
    // transfer: when the next dose is on another ward, the days in between on no chart (up to TRANSFER_DAYS)
    // are not off-days, and they are left out of both wards' columns; the count still runs through them.
    const days = new Map() // iso -> { n, wardKey, missed }
    let start = null
    let currentWard = null
    let pending = []
    for (let day = toDay(doseDates[0]); day <= toDay(doseDates[doseDates.length - 1]); day += 1) {
      const iso = toIso(day)
      const doses = patient.doses.get(iso)
      if (doses) {
        const ward = (doses.find((dose) => dose.wardKey === here) || doses[0]).wardKey
        const moved = currentWard !== null && ward !== currentWard && pending.filter((entry) => !entry.seen).length <= TRANSFER_DAYS
        const counted = moved ? pending.filter((entry) => entry.seen) : pending
        const offDays = counted.filter((entry) => entry.off).length
        if (start === null || (offDays > 1 && pending.length >= gapDays)) start = day
        else counted.forEach((entry) => days.set(entry.iso, { n: entry.day - start + 1, start, wardKey: entry.wardKey, missed: entry.off }))
        pending = []
        currentWard = ward
        days.set(iso, { n: day - start + 1, start, wardKey: currentWard, missed: false })
      } else {
        const seen = patient.seen.has(iso)
        pending.push({ iso, day, wardKey: currentWard, off: seen || isCharted(currentWard, iso), seen })
      }
    }

    overrides.filter((override) => override.patientKey === key).forEach((override) => {
      const anchor = days.get(override.date)
      if (!anchor) return
      const shift = override.n - anchor.n
      const course = [...days].filter(([, entry]) => entry.start === anchor.start)
      // A number too low for the course's earlier days (D1 typed on the ward a readmitted patient came back to,
      // which the transfer rule had joined to their last stay) starts a new course there: the earlier days keep theirs.
      const split = course.some(([iso, entry]) => iso < override.date && entry.n + shift < 1)
      const newStart = `${anchor.start}|${override.date}`
      course.forEach(([iso, entry]) => {
        if (split && iso < override.date) return
        entry.n += shift
        if (split) entry.start = newStart
      })
    })

    const hereDoseDates = doseDates.filter((iso) => iso >= first && patient.doses.get(iso).some((dose) => dose.wardKey === here))
    if (!hereDoseDates.length) return
    const lastHere = hereDoseDates[hereDoseDates.length - 1]
    const shown = [...days].filter(([iso, entry]) => iso >= first && entry.wardKey === here)

    let status = { kind: 'active' }
    if (latestCharted && lastHere < latestCharted) {
      const next = hereCharted.find((iso) => iso > lastHere)
      const elsewhere = [...patient.seen].filter(([iso]) => iso > lastHere).sort(([a], [b]) => a.localeCompare(b))
        .map(([, wards]) => [...wards].find((wardKey) => wardKey !== here)).find(Boolean)
      if (patient.seen.get(next)?.has(here)) status = { kind: 'stopped' }
      else if (patient.patientId && elsewhere) status = { kind: 'transferred', to: wardLabels.get(elsewhere) }
      else status = { kind: 'left' }
    }

    rows.push({
      key,
      name: patient.name,
      patientId: patient.patientId,
      dose: patient.doses.get(lastHere).filter((dose) => dose.wardKey === here).map((dose) => dose.text).join(' + '),
      days: Object.fromEntries(shown.map(([iso, entry]) => [iso, entry.n])),
      missed: shown.filter(([, entry]) => entry.missed).map(([iso]) => iso),
      status,
      firstDay: hereDoseDates[0],
    })
  })
  rows.sort((a, b) => a.firstDay.localeCompare(b.firstDay) || a.name.localeCompare(b.name, 'ar'))
  return { patients: rows.map(({ firstDay: _firstDay, ...rest }) => rest) }
}

// The follow-up form: this month's rows, plus — when the month began fewer than ENDED_KEEP_DAYS ago — the courses that
// ended in last month's closing days, which the screen keeps folded for ENDED_KEEP_DAYS (src/screens/MeropenemScreen.jsx).
export const ENDED_KEEP_DAYS = 5
export const buildMeropenemFollowUp = (args) => {
  const form = buildMeropenemForm(args)
  const since = toIso(toDay(args.date) - ENDED_KEEP_DAYS)
  if (since >= monthStart(args.date)) return form
  const keys = new Set(form.patients.map((patient) => patient.key))
  const ended = buildMeropenemForm({ ...args, since }).patients.filter((patient) => patient.status.kind !== 'active' && !keys.has(patient.key))
  return { patients: [...form.patients, ...ended] }
}

// A patient's course day as of their latest shown day, 0 unless the course is still active.
export const activeCourseDay = (patient) => {
  if (patient.status.kind !== 'active') return 0
  const dates = Object.keys(patient.days).sort()
  return dates.length ? patient.days[dates[dates.length - 1]] : 0
}
