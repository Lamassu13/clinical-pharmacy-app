import express from 'express'
import { query } from '../db.js'
import { dddLine, antibioticOf } from '../ddd.js'
import { antibioticNames, longCourses } from './chart.js'
import { requireManager } from '../auth.js'
import { memoizeByKey } from '../cache.js'
import { foldName } from '../name-fold.js'
import { MAX_BRIDGE_DAYS } from '../dashboard-bridge.js'
import { LOOKBACK_DAYS } from '../meropenem.js'
import { ALLOWED_FLOORS, FLOOR_WARDS, SPECIAL_WARDS, SUPPLY_MATCH, SUPPLY_EXCEPT, isIsoDate, cleanText } from '../validation.js'

const router = express.Router()

// التقارير: per-floor figures over a manager-chosen range. On demand only (no polling), and the
// range is capped like the dashboard's range table so one request can't read years of charts.
export const MAX_REPORT_DAYS = 120
const POLYPHARMACY_MIN = 10
const LONG_STAY_DAYS = 7
const READMIT_DAYS = 30 // a return after at most this many days off the ward counts as a readmission
const RESTART_DAYS = 7 // the same antibiotic again after at most this many days off it
const STAY_BUCKETS = [[1, 2], [3, 6], [7, 13], [14, Infinity]]
const median = (list) => { const sorted = [...list].sort((a, b) => a - b); const mid = sorted.length >> 1; return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2 }
const round1 = (value) => Math.round(value * 10) / 10

const DAY_MS = 86400000
const toDay = (iso) => Date.parse(`${iso}T00:00:00Z`) / DAY_MS
const toIso = (day) => new Date(day * DAY_MS).toISOString().slice(0, 10)
const wardKey = (floor, ward) => `${floor ?? ''}|${ward}`
// Same whitespace normalisation the dashboard's totalPatients uses, so one patient typed with a
// stray double space is still one patient.
const PATIENT_SQL = "btrim(regexp_replace(cp.patient_name, '\\s+', ' ', 'g'))"
// A column's medicine is a supply per the catalogue flag, or — for a column whose medicine was
// deleted from the catalogue (medicine_id NULL, name kept in custom_name) — per the default patterns.
const SUPPLY_SQL = 'COALESCE(m.is_supply, cc.custom_name ~* $4 AND cc.custom_name !~* $5, FALSE)'

// scope: 'all' or a comma-separated list of floor numbers / special-ward names. Returns the wards
// it covers, the SQL filter on `wards w` ($3 is the list of keys: a floor number or a ward name),
// or null when any entry is unknown.
const resolveScope = (scope) => {
  const everyWard = [...ALLOWED_FLOORS.flatMap((floor) => FLOOR_WARDS[floor].map((ward) => ({ floor, ward }))), ...SPECIAL_WARDS.map((ward) => ({ floor: null, ward }))]
  const keys = scope === 'all' ? [...ALLOWED_FLOORS.map(String), ...SPECIAL_WARDS] : [...new Set(scope.split(',').map((key) => key.trim()))]
  if (!keys.length || !keys.every((key) => ALLOWED_FLOORS.map(String).includes(key) || SPECIAL_WARDS.includes(key))) return null
  return { wards: everyWard.filter(({ floor, ward }) => keys.includes(String(floor ?? ward))), sql: 'COALESCE(w.floor_number::text, w.name) = ANY($3::text[])', value: keys }
}

// «أرقام الطبلة المكررة»: a patient ID (رقم الطبلة) charted for more than one patient name in the range —
// a mistyped ID, or two patients given the same one. One group per ID, with each name's floor/ward and
// the days it was charted — only when two different names sit on different floors (a special ward counts as
// its own place); two names on one floor are not listed. The same name on two wards is a transfer, not a clash, and
// neither is one name spelled two ways («احمد»/«أحمد», «علي»/«على»): names are compared with the alef, ya,
// ta-marbuta, harakat and tatweel variants folded away.
// `rows`: { floor, ward, date, patient, patient_id } per patient per ward per day.
export const sameIdGroups = (rows, from) => {
  const byId = new Map()
  rows.forEach((row) => {
    if (!row.patient_id || !row.patient || row.date < from) return
    const entries = byId.get(row.patient_id) || new Map()
    const key = `${foldName(row.patient)}|${row.floor ?? ''}|${row.ward}`
    const entry = entries.get(key) || { patient: row.patient, floor: row.floor, ward: row.ward, from: row.date, to: row.date, days: new Set() }
    entry.from = entry.from < row.date ? entry.from : row.date
    entry.to = entry.to > row.date ? entry.to : row.date
    entry.days.add(row.date)
    entries.set(key, entry)
    byId.set(row.patient_id, entries)
  })
  const place = (entry) => entry.floor ?? `ward:${entry.ward}`
  const clash = (entries) => entries.some((a) => entries.some((b) => foldName(a.patient) !== foldName(b.patient) && place(a) !== place(b)))
  return [...byId].filter(([, entries]) => clash([...entries.values()]))
    .map(([patientId, entries]) => ({ patientId, entries: [...entries.values()].map(({ days, ...entry }) => ({ ...entry, days: days.size })).sort((a, b) => a.from.localeCompare(b.from) || a.patient.localeCompare(b.patient, 'ar')) }))
    .sort((a, b) => a.patientId.localeCompare(b.patientId, undefined, { numeric: true }))
}

// The whole report for one range and scope. Reading and folding every chart row of the range is the
// app's heaviest request (~1.5 s and a few hundred MB of garbage at hospital scale), so it is built
// through reportCache below.
const buildReport = async (from, to, scope) => {
  const days = toDay(to) - toDay(from) + 1
  // The previous period of the same length, for ↑/↓ — and it also supplies "yesterday" for
  // day one's admissions and the start of any stay already running when the range begins.
  const previousFrom = toIso(toDay(from) - days)
  const previousTo = toIso(toDay(from) - 1)
  const params = [previousFrom, to, scope.value, SUPPLY_MATCH, SUPPLY_EXCEPT]
  // Antibiotic courses reach further back (as far as the follow-up forms look), so a course already
  // running on `from` keeps its real length; the charted days come from as far, for the bridging rule.
  const courseFrom = toIso(Math.min(toDay(previousFrom), toDay(from) - LOOKBACK_DAYS))

  const antibioticList = [...new Set((await antibioticNames()).map((name) => name.toLowerCase()))]
  const [patientRows, consumptionRows, chartRows, extraFormRows, antibioticRows, longCourseBody, staffRows, weeklyRows] = await Promise.all([
    // One row per patient per ward per day, main and extra charts merged, with how many distinct
    // non-supply medicines they had a quantity of that day.
    query(
      `SELECT w.floor_number AS floor, w.name AS ward, dc.chart_date::text AS date, ${PATIENT_SQL} AS patient, cp.patient_id,
              COUNT(DISTINCT CASE WHEN cq.quantity > 0 AND NOT ${SUPPLY_SQL} THEN lower(COALESCE(m.name, cc.custom_name)) END)::int AS medicines
       FROM chart_patients cp
       JOIN daily_charts dc ON dc.id = cp.chart_id
       JOIN wards w ON w.id = dc.ward_id
       LEFT JOIN chart_quantities cq ON cq.chart_id = cp.chart_id AND cq.row_number = cp.row_number
       LEFT JOIN chart_columns cc ON cc.chart_id = cq.chart_id AND cc.column_number = cq.column_number
       LEFT JOIN medicines m ON m.id = cc.medicine_id
       WHERE (${PATIENT_SQL} <> '' OR cp.patient_id <> '') AND dc.chart_date BETWEEN $1::date AND $2::date AND ${scope.sql}
       GROUP BY 1, 2, 3, 4, 5
       ORDER BY 3`,
      params,
    ),
    query(
      `SELECT w.floor_number AS floor, w.name AS ward, COALESCE(m.name, cc.custom_name) AS name,
              bool_or(${SUPPLY_SQL}) AS is_supply,
              COALESCE(SUM(cq.quantity) FILTER (WHERE dc.chart_date > $6::date), 0)::int AS quantity,
              COALESCE(SUM(cq.quantity) FILTER (WHERE dc.chart_date <= $6::date), 0)::int AS previous,
              -- What the ward actually gave: the range's own doses plus Friday's. Friday has no chart, its
              -- doses ride on Thursday's (the same rule as the requisition: a medicine ticked «لا يُضاعف» repeats
              -- its normal quantity). Only a Friday that the patient-days bridge counts: the ward's next charted
              -- day is 2..1+MAX_BRIDGE_DAYS away, so a Thursday ending the range, or still waiting for its Saturday
              -- chart, adds nothing. A Thursday on the day before the range still owes its Friday, inside it.
              -- ponytail: every Thursday patient doubles, also one discharged that day; per-patient only if that skews DDD.
              (COALESCE(SUM(cq.quantity) FILTER (WHERE dc.chart_date > $6::date), 0)
               + COALESCE(SUM(cq.quantity) FILTER (WHERE EXTRACT(DOW FROM dc.chart_date) = 4 AND dc.chart_date >= $6::date
                            AND nx.next_date - dc.chart_date BETWEEN 2 AND 1 + $7::int
                            AND NOT COALESCE(m.no_thursday_double, FALSE)), 0))::int AS given
       FROM chart_quantities cq
       JOIN chart_columns cc ON cc.chart_id = cq.chart_id AND cc.column_number = cq.column_number
       JOIN daily_charts dc ON dc.id = cq.chart_id
       JOIN wards w ON w.id = dc.ward_id
       LEFT JOIN medicines m ON m.id = cc.medicine_id
       LEFT JOIN (SELECT ward_id, chart_date, LEAD(chart_date) OVER (PARTITION BY ward_id ORDER BY chart_date) AS next_date
                  FROM (SELECT DISTINCT f.ward_id, f.chart_date FROM daily_charts f
                        WHERE f.chart_date BETWEEN $1::date AND $2::date
                          AND EXISTS (SELECT 1 FROM chart_quantities fq WHERE fq.chart_id = f.id AND fq.quantity > 0)) known) nx
              ON nx.ward_id = dc.ward_id AND nx.chart_date = dc.chart_date
       WHERE cq.quantity > 0 AND dc.chart_date BETWEEN $1::date AND $2::date AND ${scope.sql}
       GROUP BY 1, 2, 3`,
      [...params, previousTo, MAX_BRIDGE_DAYS],
    ),
    // "Charted": a patient (by name or by ID alone) and a quantity. From the start of the course
    // window, so a return whose absence began before the range — or a course — can be checked.
    query(
      `SELECT w.floor_number AS floor, w.name AS ward, dc.chart_date::text AS date, dc.slot,
              dc.completed_at IS NOT NULL AS completed,
              (EXISTS (SELECT 1 FROM chart_patients cp WHERE cp.chart_id = dc.id AND (cp.patient_name <> '' OR cp.patient_id <> ''))
               AND EXISTS (SELECT 1 FROM chart_quantities cq WHERE cq.chart_id = dc.id AND cq.quantity > 0)) AS started
       FROM daily_charts dc
       JOIN wards w ON w.id = dc.ward_id
       WHERE dc.chart_date BETWEEN $1::date AND $2::date AND ${scope.sql}`,
      [courseFrom, to, scope.value],
    ),
    // extra_pill_forms carries its own floor/ward (no wards row), so it's filtered directly. Its
    // timestamp is bucketed by the hospital's day (Baghdad, UTC+3), not the database's UTC one,
    // or a form made between midnight and 3 am counted toward the day before.
    query(
      `SELECT floor_number AS floor, ward, COUNT(*)::int AS count
       FROM extra_pill_forms
       WHERE (created_at AT TIME ZONE 'Asia/Baghdad')::date BETWEEN $1::date AND $2::date
         AND COALESCE(floor_number::text, ward) = ANY($3::text[])
       GROUP BY 1, 2`,
      [from, to, scope.value],
    ),
    // Antibiotic cells per patient per day, for the stewardship tables below — from courseFrom.
    antibioticList.length ? query(
      `SELECT w.floor_number AS floor, w.name AS ward, dc.chart_date::text AS date, ${PATIENT_SQL} AS patient, cp.patient_id,
              COALESCE(m.name, cc.custom_name) AS name
       FROM chart_quantities cq
       JOIN chart_patients cp ON cp.chart_id = cq.chart_id AND cp.row_number = cq.row_number
       JOIN chart_columns cc ON cc.chart_id = cq.chart_id AND cc.column_number = cq.column_number
       JOIN daily_charts dc ON dc.id = cq.chart_id
       JOIN wards w ON w.id = dc.ward_id
       LEFT JOIN medicines m ON m.id = cc.medicine_id
       WHERE cq.quantity > 0 AND (${PATIENT_SQL} <> '' OR cp.patient_id <> '')
         AND dc.chart_date BETWEEN $1::date AND $2::date AND ${scope.sql}
         AND lower(COALESCE(m.name, cc.custom_name)) = ANY($4::text[])
       GROUP BY 1, 2, 3, 4, 5, 6
       ORDER BY 3`,
      [courseFrom, to, scope.value, antibioticList],
    ) : { rows: [] },
    longCourses(to),
    // Who did what, per user, on the charts dated in the range (main and extra). There is no
    // audit log, so a chart only knows who created it, who marked it complete and who saved it last.
    query(
      `WITH charts AS (
         SELECT dc.created_by, dc.completed_by, dc.updated_by FROM daily_charts dc JOIN wards w ON w.id = dc.ward_id
         WHERE dc.chart_date BETWEEN $1::date AND $2::date AND ${scope.sql}
       )
       SELECT u.id::int AS "userId", u.full_name AS name, SUM(started)::int AS started, SUM(completed)::int AS completed,
              SUM(last_edited)::int AS "lastEdited", SUM(extra)::int AS "extraForms"
       FROM (
         SELECT created_by AS user_id, 1 AS started, 0 AS completed, 0 AS last_edited, 0 AS extra FROM charts
         UNION ALL SELECT completed_by, 0, 1, 0, 0 FROM charts WHERE completed_by IS NOT NULL
         UNION ALL SELECT updated_by, 0, 0, 1, 0 FROM charts
         UNION ALL SELECT created_by, 0, 0, 0, 1 FROM extra_pill_forms
           WHERE created_by IS NOT NULL AND (created_at AT TIME ZONE 'Asia/Baghdad')::date BETWEEN $1::date AND $2::date
             AND COALESCE(floor_number::text, ward) = ANY($3::text[])
       ) activity JOIN users u ON u.id = activity.user_id
       GROUP BY u.id, u.full_name`,
      [from, to, scope.value],
    ),
    // Weekly quantity per medicine (week 0 starts on `from`), for the trend table.
    query(
      `SELECT COALESCE(m.name, cc.custom_name) AS name, ((dc.chart_date - $1::date) / 7)::int AS week, SUM(cq.quantity)::int AS quantity
       FROM chart_quantities cq
       JOIN chart_columns cc ON cc.chart_id = cq.chart_id AND cc.column_number = cq.column_number
       JOIN daily_charts dc ON dc.id = cq.chart_id
       JOIN wards w ON w.id = dc.ward_id
       LEFT JOIN medicines m ON m.id = cc.medicine_id
       WHERE cq.quantity > 0 AND dc.chart_date BETWEEN $1::date AND $2::date AND ${scope.sql}
       GROUP BY 1, 2`,
      [from, to, scope.value],
    ),
  ])

  const inRange = (date) => date >= from && date <= to
  const rangeDates = Array.from({ length: days }, (_, i) => toIso(toDay(from) + i))

  // Who is one patient: the patient ID (رقم الطبلة) when the row has one; else the ID the same
  // name carries on another day on the same ward (typed on day 1, the ID added on day 2); else
  // the name. Two patients sharing a name but with different IDs are two patients.
  const idByWardName = new Map()
  patientRows.rows.forEach((row) => {
    if (row.patient_id && row.patient) idByWardName.set(`${wardKey(row.floor, row.ward)}|${row.patient}`, row.patient_id)
  })
  const labels = new Map() // patient key -> { name, patientId } for the tables; rows are date-ordered, so the latest wins
  const patientKeyOf = (row) => {
    const id = row.patient_id || idByWardName.get(`${wardKey(row.floor, row.ward)}|${row.patient}`) || ''
    const key = id ? `id:${id}` : `name:${row.patient}`
    labels.set(key, { name: row.patient || labels.get(key)?.name || '', patientId: id })
    return key
  }
  // wardKey -> date -> Map(patient key -> medicines)
  const byWard = new Map()
  patientRows.rows.forEach((row) => {
    const key = wardKey(row.floor, row.ward)
    if (!byWard.has(key)) byWard.set(key, new Map())
    const dates = byWard.get(key)
    if (!dates.has(row.date)) dates.set(row.date, new Map())
    const patients = dates.get(row.date)
    const patient = patientKeyOf(row)
    // The same patient on the main and extra chart, one row with the ID and one without: keep the larger count.
    patients.set(patient, Math.max(patients.get(patient) || 0, row.medicines))
  })
  const labelOf = (patient) => ({ patient: labels.get(patient)?.name || labels.get(patient)?.patientId || '', patientId: labels.get(patient)?.patientId || '' })
  const charted = new Map() // wardKey -> Set(date), main chart started
  const completed = new Map()
  const extraCharted = new Map()
  const addTo = (map, key, date) => { if (!map.has(key)) map.set(key, new Set()); map.get(key).add(date) }
  chartRows.rows.forEach((row) => {
    const key = wardKey(row.floor, row.ward)
    if (row.slot === 'extra') { if (row.started && inRange(row.date)) addTo(extraCharted, key, row.date); return }
    if (row.started) addTo(charted, key, row.date)
    if (row.completed && inRange(row.date)) addTo(completed, key, row.date)
  })
  const extraForms = new Map(extraFormRows.rows.map((row) => [wardKey(row.floor, row.ward), row.count]))

  const daily = new Map(rangeDates.map((date) => [date, { date, patients: 0, admissions: 0, discharges: 0 }]))
  const longStays = []
  const stayRows = [] // per ward: stay lengths in days
  const readmissions = []
  const knownByWard = new Map() // wardKey -> Set(day number) with a chart or a patient row
  const polypharmacy = new Map() // `${wardKey}|${patient}` -> entry
  const allPatients = new Set()
  const allPreviousPatients = new Set()
  let medicineSum = 0
  let stayCount = 0
  let staySum = 0

  const wards = scope.wards.map(({ floor, ward }) => {
    const key = wardKey(floor, ward)
    const charts = byWard.get(key) || new Map()
    const namesOn = (date) => charts.get(date) || new Map()
    const chartedDays = charted.get(key) || new Set()
    // Days this ward said anything about; any other day (Friday) is a gap with no information.
    const known = new Set([...chartedDays, ...charts.keys()].map(toDay))
    knownByWard.set(key, known)
    const knownDays = [...known].sort((a, b) => a - b)
    // `dates`: the charted days plus the bridged gaps (see MAX_BRIDGE_DAYS), each bridged day
    // holding the patients on both sides with the earlier day's medicine count.
    const dates = new Map(charts)
    knownDays.forEach((day, index) => {
      const next = knownDays[index + 1]
      if (next === undefined || next - day - 1 < 1 || next - day - 1 > MAX_BRIDGE_DAYS) return
      const before = namesOn(toIso(day))
      const after = namesOn(toIso(next))
      for (let gap = day + 1; gap < next; gap += 1) {
        const bridged = new Map([...before].filter(([patient]) => after.has(patient)))
        if (bridged.size) dates.set(toIso(gap), bridged)
      }
    })
    let patientDays = 0
    let previousPatientDays = 0
    let admissions = 0
    let discharges = 0
    const distinct = new Set()
    const previousDistinct = new Set()
    dates.forEach((patients, date) => {
      if (inRange(date)) {
        patientDays += patients.size
        daily.get(date).patients += patients.size
        patients.forEach((medicines, patient) => {
          distinct.add(patient); allPatients.add(patient)
          medicineSum += medicines
          if (medicines < POLYPHARMACY_MIN) return
          const entryKey = `${key}|${patient}`
          const current = polypharmacy.get(entryKey)
          if (!current || medicines > current.maxMedicines) polypharmacy.set(entryKey, { floor, ward, ...labelOf(patient), maxMedicines: medicines, date })
        })
      } else if (date >= previousFrom && date <= previousTo) {
        previousPatientDays += patients.size
        patients.forEach((_, patient) => { previousDistinct.add(patient); allPreviousPatients.add(patient) })
      }
    })
    // Admissions/discharges: each charted day against the previous charted day, across a bridged
    // gap (Saturday against Thursday). A longer silence is skipped — it would otherwise read as
    // every patient discharged, then re-admitted.
    rangeDates.forEach((date) => {
      if (!chartedDays.has(date)) return
      let previous = toDay(date) - 1
      while (previous >= toDay(date) - 1 - MAX_BRIDGE_DAYS && !chartedDays.has(toIso(previous))) previous -= 1
      if (!chartedDays.has(toIso(previous))) return
      const today = namesOn(date)
      const before = namesOn(toIso(previous))
      let admitted = 0
      let discharged = 0
      today.forEach((_, patient) => { if (!before.has(patient)) admitted += 1 })
      before.forEach((_, patient) => { if (!today.has(patient)) discharged += 1 })
      admissions += admitted; discharges += discharged
      daily.get(date).admissions += admitted
      daily.get(date).discharges += discharged
    })
    // Stays: runs of consecutive days (bridged gaps included) with the same patient on this ward.
    // The fetched window starts a full period early, so a stay already running on `from` keeps
    // its earlier days. Still there "at the end" = on the ward's last charted day up to `to`.
    const lastKnown = knownDays.filter((day) => day <= toDay(to)).pop()
    // ponytail: a transfer to another ward starts a new stay there; matching patients across
    // wards (same name, adjacent days) is the upgrade if that ever matters.
    const daysByPatient = new Map()
    dates.forEach((patients, date) => patients.forEach((_, patient) => {
      if (!daysByPatient.has(patient)) daysByPatient.set(patient, [])
      daysByPatient.get(patient).push(toDay(date))
    }))
    let wardStays = 0
    const lengths = []
    let wardStaySum = 0
    daysByPatient.forEach((dayList, patient) => {
      dayList.sort((a, b) => a - b)
      let start = dayList[0]
      const runs = []
      dayList.forEach((day, index) => {
        const next = dayList[index + 1]
        if (next === day + 1) return
        const length = day - start + 1
        runs.push([start, day])
        // Only stays that overlap the report range count.
        if (day >= toDay(from)) {
          wardStays += 1; wardStaySum += length; lengths.push(length)
          if (day === lastKnown && length >= LONG_STAY_DAYS) longStays.push({ floor, ward, ...labelOf(patient), days: length, since: toIso(start) })
        }
        start = next
      })
      // Back on this ward after a real absence: the gap had charted days without the patient, and
      // no stretch of it longer than MAX_BRIDGE_DAYS went uncharted (where nothing is known).
      const absent = (first, last) => {
        let silent = 0
        for (let day = first; day <= last; day += 1) {
          if (known.has(day)) silent = 0
          else if ((silent += 1) > MAX_BRIDGE_DAYS) return false
        }
        return true
      }
      const returns = runs.slice(1).map(([back], i) => ({ back, gap: back - runs[i][1] - 1, left: runs[i][1] }))
        .filter(({ back, gap, left }) => back >= toDay(from) && gap <= READMIT_DAYS && absent(left + 1, back - 1))
      if (returns.length) readmissions.push({ floor, ward, ...labelOf(patient), count: returns.length, returns: returns.map(({ back, gap }) => ({ date: toIso(back), gap })) })
    })
    if (lengths.length) {
      stayRows.push({ floor, ward, stays: lengths.length, median: median(lengths), max: Math.max(...lengths), average: round1(lengths.reduce((a, b) => a + b, 0) / lengths.length),
        buckets: STAY_BUCKETS.map(([low, high]) => lengths.filter((length) => length >= low && length <= high).length) })
    }
    stayCount += wardStays; staySum += wardStaySum
    const chartedInRange = rangeDates.filter((date) => chartedDays.has(date))
    return {
      floor, ward, patientDays, previousPatientDays,
      distinctPatients: distinct.size, previousDistinctPatients: previousDistinct.size,
      admissions, discharges,
      averageStay: wardStays ? Math.round((wardStaySum / wardStays) * 10) / 10 : null,
      chartedDays: chartedInRange.length,
      completedDays: (completed.get(key) || new Set()).size,
      missedDates: rangeDates.filter((date) => !chartedDays.has(date)),
      extraChartDays: (extraCharted.get(key) || new Set()).size,
      extraPillForms: extraForms.get(key) || 0,
    }
  })

  // Consumption over the whole scope, one line per medicine (names matched ignoring case/spaces).
  const medicines = new Map()
  const dosesByWard = new Map()
  consumptionRows.rows.forEach((row) => {
    if (!row.name) return
    const key = row.name.trim().replace(/\s+/g, ' ').toLowerCase()
    const line = medicines.get(key) || { name: row.name, isSupply: row.is_supply, quantity: 0, previous: 0, given: 0 }
    line.quantity += row.quantity; line.previous += row.previous; line.given += row.given
    medicines.set(key, line)
    if (!row.is_supply) dosesByWard.set(wardKey(row.floor, row.ward), (dosesByWard.get(wardKey(row.floor, row.ward)) || 0) + row.quantity)
  })
  const change = (now, before) => (before ? Math.round(((now - before) / before) * 100) : null)
  const consumption = [...medicines.values()]
    .filter((line) => line.quantity > 0 || line.previous > 0)
    .map((line) => ({ ...line, change: change(line.quantity, line.previous) }))
    .sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name))

  // Floor comparison: numbered floors summed across their wards, each special ward on its own.
  const floorsMap = new Map()
  wards.forEach((row) => {
    const key = row.floor ?? row.ward
    const entry = floorsMap.get(key) || { floor: row.floor, ward: row.floor === null ? row.ward : null, patientDays: 0, doses: 0 }
    entry.patientDays += row.patientDays
    entry.doses += dosesByWard.get(wardKey(row.floor, row.ward)) || 0
    floorsMap.set(key, entry)
  })
  const floors = [...floorsMap.values()].map((entry) => ({
    ...entry, dosesPerPatient: entry.patientDays ? Math.round((entry.doses / entry.patientDays) * 10) / 10 : null,
  }))

  // Weekly trend: one row per medicine (supplies included), quantities by week since `from`.
  const weekCount = Math.ceil(days / 7)
  const trendMap = new Map()
  weeklyRows.rows.forEach((row) => {
    const key = row.name.trim().replace(/\s+/g, ' ').toLowerCase()
    const line = trendMap.get(key) || { name: row.name, weeks: Array(weekCount).fill(0) }
    line.weeks[row.week] += row.quantity
    trendMap.set(key, line)
  })
  const trend = {
    weeks: Array.from({ length: weekCount }, (_, i) => ({ from: toIso(toDay(from) + i * 7), to: toIso(Math.min(toDay(from) + i * 7 + 6, toDay(to))) })),
    medicines: [...trendMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
  }

  const sum = (field) => wards.reduce((total, row) => total + row[field], 0)
  const patientDays = sum('patientDays')

  // Stewardship. Per patient (same identity as the rest of the report): the antibiotics given each
  // day, then who was on three or more at once and who received a Reserve-class (AWaRe) drug.
  const awareOf = new Map()
  const awareFor = (name) => { if (!awareOf.has(name)) awareOf.set(name, dddLine(name, 1)?.aware || null); return awareOf.get(name) }
  const antibioticPatients = new Map() // `${wardKey}|${patient}` -> { floor, ward, patient, days: Map(date -> Set(drug label)), reserve: Map(drug label -> Set(date)) }
  const antibacterial = new Map() // drug label -> false for an antifungal
  antibioticRows.rows.forEach((row) => {
    const patient = patientKeyOf(row)
    const key = `${wardKey(row.floor, row.ward)}|${patient}`
    const entry = antibioticPatients.get(key) || { floor: row.floor, ward: row.ward, ...labelOf(patient), days: new Map(), reserve: new Map() }
    const { label: drug, antibacterial: isAntibacterial } = antibioticOf(row.name)
    antibacterial.set(drug, isAntibacterial)
    if (!entry.days.has(row.date)) entry.days.set(row.date, new Set())
    entry.days.get(row.date).add(drug)
    // The days before `from` are only there for course lengths; every other table is the range's.
    if (inRange(row.date) && awareFor(row.name) === 'Reserve') {
      if (!entry.reserve.has(drug)) entry.reserve.set(drug, new Set())
      entry.reserve.get(drug).add(row.date)
    }
    antibioticPatients.set(key, entry)
  })
  const multiple = []
  const reserve = []
  antibioticPatients.forEach(({ days: byDay, reserve: reserveDrugs, ...who }) => {
    const crowded = [...byDay].filter(([date, drugs]) => inRange(date) && drugs.size > 2).map(([, drugs]) => drugs)
    if (crowded.length) multiple.push({ ...who, maxConcurrent: Math.max(...crowded.map((drugs) => drugs.size)), days: crowded.length, drugs: [...new Set(crowded.flatMap((drugs) => [...drugs]))].sort() })
    reserveDrugs.forEach((dates, drug) => reserve.push({ ...who, drug, days: dates.size }))
  })
  // Courses: per patient per drug, runs of consecutive days. Only runs still going on or after `from`
  // count, each at its full length (from courseFrom at the earliest).
  const courseDays = new Map() // drug -> Map(entryKey -> sorted day numbers)
  const courseOwner = new Map()
  antibioticPatients.forEach((entry, key) => entry.days.forEach((drugs, date) => drugs.forEach((drug) => {
    if (!courseDays.has(drug)) courseDays.set(drug, new Map())
    if (!courseDays.get(drug).has(key)) courseDays.get(drug).set(key, [])
    courseDays.get(drug).get(key).push(toDay(date))
    courseOwner.set(key, entry)
  })))
  const courseStats = []
  const restarts = []
  const longRuns = [] // every antibacterial course longer than the threshold, ended or not
  const lastKnownOf = new Map() // wardKey -> the ward's latest charted day up to `to`
  const dotByWard = new Map() // wardKey -> days of therapy in the range
  const dotByDrug = new Map() // drug label -> { days, previous }
  courseDays.forEach((patients, drug) => {
    const lengths = []
    patients.forEach((dayList, key) => {
      const { floor, ward, patient, patientId } = courseOwner.get(key)
      const known = knownByWard.get(wardKey(floor, ward)) || new Set()
      if (!lastKnownOf.has(wardKey(floor, ward))) lastKnownOf.set(wardKey(floor, ward), Math.max(...[...known].filter((day) => day <= toDay(to))))
      // Same course across a gap of uncharted days only (Friday), as the follow-up forms count it.
      const bridged = (last, day) => { for (let gap = last + 1; gap < day; gap += 1) if (known.has(gap)) return false; return day - last - 1 <= MAX_BRIDGE_DAYS }
      dayList.sort((a, b) => a - b)
      const runs = []
      dayList.forEach((day, i) => { if (i && bridged(dayList[i - 1], day)) runs[runs.length - 1][1] = day; else runs.push([day, day]) })
      runs.forEach(([start, end]) => {
        // Days of therapy: every day of the run inside the range (and the previous period, for ↑/↓), Friday gaps
        // included, a patient on two drugs counting twice. Antifungals count too, the same drug set as the DDD.
        const inside = (a, b) => Math.max(0, Math.min(end, b) - Math.max(start, a) + 1)
        const now = inside(toDay(from), toDay(to))
        const before = inside(toDay(previousFrom), toDay(previousTo))
        dotByWard.set(wardKey(floor, ward), (dotByWard.get(wardKey(floor, ward)) || 0) + now)
        const drugDot = dotByDrug.get(drug) || { days: 0, previous: 0 }
        dotByDrug.set(drug, { days: drugDot.days + now, previous: drugDot.previous + before })
        if (end < toDay(from)) return
        const length = end - start + 1
        lengths.push(length)
        if (length > longCourseBody.threshold && antibacterial.get(drug)) {
          longRuns.push({ floor, ward, patient, patientId, drug, from: toIso(start), to: toIso(end), days: length, ongoing: end === lastKnownOf.get(wardKey(floor, ward)) })
        }
      })
      runs.slice(1).forEach(([start], i) => {
        const gap = start - runs[i][1] - 1
        if (start >= toDay(from) && gap <= RESTART_DAYS) restarts.push({ floor, ward, patient, patientId, drug, stoppedOn: toIso(runs[i][1]), restartedOn: toIso(start), gap })
      })
    })
    if (!lengths.length) return // only courses that ended before the range
    courseStats.push({ drug, courses: lengths.length, average: round1(lengths.reduce((a, b) => a + b, 0) / lengths.length), median: median(lengths), max: Math.max(...lengths), long: lengths.filter((length) => length > longCourseBody.threshold).length })
  })
  courseStats.sort((a, b) => b.courses - a.courses || a.drug.localeCompare(b.drug))
  restarts.sort((a, b) => a.gap - b.gap || a.patient.localeCompare(b.patient, 'ar'))
  longRuns.sort((a, b) => b.days - a.days || a.patient.localeCompare(b.patient, 'ar') || a.drug.localeCompare(b.drug))

  const per1000 = (days, patientDaysIn) => (patientDaysIn ? Math.round((days / patientDaysIn) * 10000) / 10 : null)
  // DDD per 100 patient-days, and each AWaRe group's share of the DDDs, over a set of wards.
  const antibioticSummary = (group) => {
    const inGroup = (row) => group.some((ward) => row.floor === ward.floor && row.ward === ward.ward)
    const lines = consumptionRows.rows.filter((row) => row.name && !row.is_supply && inGroup(row))
      .map((row) => dddLine(row.name, row.given)).filter((line) => line?.ddds !== undefined)
    const ddds = lines.reduce((total, line) => total + line.ddds, 0)
    const patientDaysIn = group.reduce((total, ward) => total + ward.patientDays, 0)
    const share = (aware) => (ddds ? Math.round((lines.filter((line) => line.aware === aware).reduce((total, line) => total + line.ddds, 0) / ddds) * 100) : null)
    const dot = group.reduce((total, ward) => total + (dotByWard.get(wardKey(ward.floor, ward.ward)) || 0), 0)
    return { patientDays: patientDaysIn, ddds: round1(ddds), dddPer100: patientDaysIn ? Math.round((ddds / patientDaysIn) * 1000) / 10 : null, dot, dotPer1000: per1000(dot, patientDaysIn), aware: { Access: share('Access'), Watch: share('Watch'), Reserve: share('Reserve') } }
  }
  const byDddPer100 = (a, b) => (b.dddPer100 ?? -1) - (a.dddPer100 ?? -1)
  const antibioticByWard = wards.map((ward) => ({ floor: ward.floor, ward: ward.ward, ...antibioticSummary([ward]) }))
    .filter((row) => row.ddds > 0).sort(byDddPer100)
  // The same per floor: a numbered floor's wards together, each special ward on its own.
  const wardsByFloor = new Map()
  wards.forEach((ward) => wardsByFloor.set(ward.floor ?? ward.ward, [...(wardsByFloor.get(ward.floor ?? ward.ward) || []), ward]))
  const antibioticByFloor = [...wardsByFloor.values()].map((group) => ({ floor: group[0].floor, ward: group[0].floor === null ? group[0].ward : null, ...antibioticSummary(group) }))
    .filter((row) => row.ddds > 0).sort(byDddPer100)

  const byName = (a, b) => a.patient.localeCompare(b.patient, 'ar')
  multiple.sort((a, b) => b.maxConcurrent - a.maxConcurrent || b.days - a.days || byName(a, b))
  reserve.sort((a, b) => b.days - a.days || byName(a, b))
  const inScope = (row) => scope.value.includes(String(row.floor ?? row.ward))
  const longCoursePatients = longCourseBody.patients.filter(inScope)

  // Antibiotic consumption in WHO DDDs per 100 patient-days (../ddd.js), with the AWaRe split.
  // Lines whose DDDs can't be worked out from the name are listed, not guessed.
  const antibioticLines = consumption.filter((line) => line.quantity > 0 && !line.isSupply)
    .map((line) => ({ name: line.name, quantity: line.given, ...dddLine(line.name, line.given) }))
    .filter((line) => line.atc)
  const per100 = (ddds) => (patientDays ? Math.round((ddds / patientDays) * 1000) / 10 : null)
  const counted = antibioticLines.filter((line) => line.ddds !== undefined)
  const totalDdds = counted.reduce((total, line) => total + line.ddds, 0)
  const dotDays = [...dotByDrug.values()].reduce((total, row) => total + row.days, 0)
  const dotPrevious = [...dotByDrug.values()].reduce((total, row) => total + row.previous, 0)
  const antibiotics = {
    lines: counted.map((line) => ({ ...line, amount: Math.round(line.amount * 100) / 100, ddds: Math.round(line.ddds * 10) / 10, dddPer100: per100(line.ddds) }))
      .sort((a, b) => b.ddds - a.ddds || a.name.localeCompare(b.name)),
    notCounted: antibioticLines.filter((line) => line.ddds === undefined).map(({ name, quantity, reason }) => ({ name, quantity, reason })),
    totalDdds: Math.round(totalDdds * 10) / 10,
    dddPer100: per100(totalDdds),
    dot: {
      days: dotDays, per1000: per1000(dotDays, patientDays), previousPer1000: per1000(dotPrevious, sum('previousPatientDays')),
      byDrug: [...dotByDrug].filter(([, row]) => row.days > 0).map(([drug, row]) => ({ drug, days: row.days, per1000: per1000(row.days, patientDays) }))
        .sort((a, b) => b.days - a.days || a.drug.localeCompare(b.drug)).slice(0, 15),
    },
    longCourseDays: longCourseBody.threshold, longCourses: longCoursePatients, longRuns, multiple, reserve, courseStats, restarts, restartDays: RESTART_DAYS,
    byWard: antibioticByWard, byFloor: antibioticByFloor,
    aware: Object.fromEntries(['Access', 'Watch', 'Reserve'].map((group) => [group,
      totalDdds ? Math.round((counted.filter((line) => line.aware === group).reduce((total, line) => total + line.ddds, 0) / totalDdds) * 100) : null])),
  }

  const polypharmacyPatients = [...polypharmacy.values()].sort((a, b) => b.maxMedicines - a.maxMedicines || a.patient.localeCompare(b.patient, 'ar'))

  return {
    range: { from, to, days, previousFrom, previousTo },
    thresholds: { polypharmacy: POLYPHARMACY_MIN, longStay: LONG_STAY_DAYS, readmit: READMIT_DAYS },
    summary: {
      patientDays, previousPatientDays: sum('previousPatientDays'),
      distinctPatients: allPatients.size, previousDistinctPatients: allPreviousPatients.size,
      admissions: sum('admissions'), discharges: sum('discharges'),
      averageStay: stayCount ? Math.round((staySum / stayCount) * 10) / 10 : null,
      averageMedicines: patientDays ? Math.round((medicineSum / patientDays) * 10) / 10 : null,
      polypharmacyPatients: polypharmacyPatients.length,
      // Distinct medicines used, supplies and fluids included — the breadth of what the unit dispensed.
      medicineTypes: consumption.filter((line) => line.quantity > 0).length,
      previousMedicineTypes: consumption.filter((line) => line.previous > 0).length,
      chartedDays: sum('chartedDays'), possibleChartDays: wards.length * days,
      completedDays: sum('completedDays'),
      extraChartDays: sum('extraChartDays'), extraPillForms: sum('extraPillForms'),
    },
    wards,
    floors,
    daily: [...daily.values()],
    longStays: longStays.sort((a, b) => b.days - a.days),
    polypharmacy: polypharmacyPatients,
    staff: staffRows.rows.sort((a, b) => (b.started + b.completed + b.lastEdited + b.extraForms) - (a.started + a.completed + a.lastEdited + a.extraForms) || a.name.localeCompare(b.name, 'ar')),
    consumption,
    trend,
    stayRows: stayRows.sort((a, b) => b.median - a.median || b.max - a.max),
    stayBuckets: STAY_BUCKETS.map(([low, high]) => (high === Infinity ? `${low}+` : low === high ? `${low}` : `${low}–${high}`)),
    sameIds: sameIdGroups(patientRows.rows, from),
    readmissions: readmissions.sort((a, b) => b.count - a.count || a.patient.localeCompare(b.patient, 'ar')),
    antibiotics,
  }
}

// 60 s, per (range, scope), shared by every manager: a second tap, a second device or the same range
// reopened costs nothing, and simultaneous requests share one build. The report is a look back, so
// a minute of staleness is harmless; a restore or manual SQL edit shows within the minute too.
// ponytail: no invalidation on chart writes — add reportCache.clear() there if live numbers matter.
const reportCache = memoizeByKey(buildReport, { ttlMs: 60_000, max: 8 })
export const clearReports = reportCache.clear // tests reset the database under it

router.get('/reports', requireManager, async (request, response) => {
  const { from, to } = request.query
  if (!isIsoDate(from) || !isIsoDate(to)) return response.status(400).json({ message: 'التاريخ مطلوب' })
  if (from > to) return response.status(400).json({ message: 'تاريخ البداية بعد تاريخ النهاية' })
  if (toDay(to) - toDay(from) + 1 > MAX_REPORT_DAYS) return response.status(400).json({ message: `المدة القصوى ${MAX_REPORT_DAYS} يومًا` })
  const scope = resolveScope(String(request.query.scope || 'all'))
  if (!scope) return response.status(400).json({ message: 'الطابق أو الردهة غير معروفة' })
  response.json(await reportCache.get(`${from}|${to}|${[...scope.value].sort().join(',')}`, from, to, scope))
})

// «مرضى دواء»: who got a medicine (name or Arabic name contains `q`) in the range — one row per patient
// (ID when typed, else the normalised name) and medicine name, main and extra charts both. Quantities are
// as charted: Thursday's chart already holds Friday's doses, so no Friday bridging here.
const DRUG_PATIENTS_CAP = 500
router.get('/reports/drug-patients', requireManager, async (request, response) => {
  const { from, to } = request.query
  if (!isIsoDate(from) || !isIsoDate(to)) return response.status(400).json({ message: 'التاريخ مطلوب' })
  if (from > to) return response.status(400).json({ message: 'تاريخ البداية بعد تاريخ النهاية' })
  if (toDay(to) - toDay(from) + 1 > MAX_REPORT_DAYS) return response.status(400).json({ message: `المدة القصوى ${MAX_REPORT_DAYS} يومًا` })
  const scope = resolveScope(String(request.query.scope || 'all'))
  if (!scope) return response.status(400).json({ message: 'الطابق أو الردهة غير معروفة' })
  const q = cleanText(request.query.q, 60).trim()
  if (q.length < 2) return response.status(400).json({ message: 'اكتب حرفين على الأقل من اسم الدواء' })
  const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`
  // One patient = the main report's patientKeyOf: the row's ID, else the latest ID the same name carries on
  // the same ward in the range (name typed on day 1, ID added on day 2), else the name.
  const ID_SQL = "COALESCE(NULLIF(cp.patient_id, ''), ids.patient_id, '')"
  const { rows } = await query(
    `WITH ids AS (
       SELECT DISTINCT ON (dc.ward_id, ${PATIENT_SQL}) dc.ward_id, ${PATIENT_SQL} AS name, cp.patient_id
       FROM chart_patients cp JOIN daily_charts dc ON dc.id = cp.chart_id
       WHERE cp.patient_id <> '' AND ${PATIENT_SQL} <> '' AND dc.chart_date BETWEEN $1::date AND $2::date
       ORDER BY dc.ward_id, ${PATIENT_SQL}, dc.chart_date DESC
     )
     SELECT COALESCE(NULLIF(${ID_SQL}, ''), ${PATIENT_SQL}) AS key, COALESCE(m.name, cc.custom_name) AS medicine,
            COALESCE((array_agg(${PATIENT_SQL} ORDER BY dc.chart_date DESC) FILTER (WHERE ${PATIENT_SQL} <> ''))[1], '') AS patient,
            (array_agg(${ID_SQL} ORDER BY dc.chart_date DESC))[1] AS patient_id,
            jsonb_agg(DISTINCT jsonb_build_object('floor', w.floor_number, 'ward', w.name)) AS wards,
            MIN(dc.chart_date)::text AS first, MAX(dc.chart_date)::text AS last,
            COUNT(DISTINCT dc.chart_date)::int AS days, SUM(cq.quantity)::int AS quantity
     FROM chart_quantities cq
     JOIN chart_patients cp ON cp.chart_id = cq.chart_id AND cp.row_number = cq.row_number
     JOIN chart_columns cc ON cc.chart_id = cq.chart_id AND cc.column_number = cq.column_number
     JOIN daily_charts dc ON dc.id = cq.chart_id
     JOIN wards w ON w.id = dc.ward_id
     LEFT JOIN medicines m ON m.id = cc.medicine_id
     LEFT JOIN ids ON cp.patient_id = '' AND ids.ward_id = dc.ward_id AND ids.name = ${PATIENT_SQL}
     WHERE cq.quantity > 0 AND (${PATIENT_SQL} <> '' OR cp.patient_id <> '')
       AND dc.chart_date BETWEEN $1::date AND $2::date AND ${scope.sql}
       AND (COALESCE(m.name, cc.custom_name) ILIKE $4 OR m.arabic_name ILIKE $4)
     GROUP BY 1, 2
     ORDER BY 2, 7 DESC, 3
     LIMIT ${DRUG_PATIENTS_CAP + 1}`,
    [from, to, scope.value, pattern],
  )
  const truncated = rows.length > DRUG_PATIENTS_CAP
  const patients = rows.slice(0, DRUG_PATIENTS_CAP).map((row) => ({
    patient: row.patient, patientId: row.patient_id, medicine: row.medicine,
    wards: row.wards.sort((a, b) => (a.floor ?? 99) - (b.floor ?? 99) || a.ward.localeCompare(b.ward, 'ar')),
    first: row.first, last: row.last, days: row.days, quantity: row.quantity,
  })).sort((a, b) => a.medicine.localeCompare(b.medicine) || b.last.localeCompare(a.last) || a.patient.localeCompare(b.patient, 'ar'))
  response.json({ q, range: { from, to }, medicines: [...new Set(patients.map((row) => row.medicine))].sort(), patients, truncated })
})

export default router
