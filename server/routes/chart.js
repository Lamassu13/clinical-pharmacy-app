import express from 'express'
import { pool, query } from '../db.js'
import { requireAdmin, requireAuth, requireManager } from '../auth.js'
import {
  ALLOWED_FLOORS, MAX_PATIENT_ROWS, MAX_CHART_COLUMNS, SPECIAL_WARDS, isKnownWard,
  canAccessLocation, clampInt, isIsoDate, cleanText,
  normalizeMedicineKey, medicineKeySql, DOSE_TIMES, USAGE_METHODS, MAX_NOTE_LENGTH, cleanName,
} from '../validation.js'
import { numberToArabicWords } from '../arabic-number.js'
import { memoizeByKey } from '../cache.js'
import { buildMeropenemForm, buildMeropenemFollowUp, activeCourseDay, monthStart, windowStart, doseText, strengthMg, wardKeyOf, MEROPENEM_SQL_PATTERN } from '../meropenem.js'
import { antibioticOf } from '../ddd.js'
import { DRUG_REQUESTS } from '../../shared/drug-requests.js'
import { notifyLater, todayInBaghdad, MANAGER_ROLES } from '../push.js'
import { recordChartChanges } from '../chart-history.js'
import { recordAudit } from '../audit.js'
import { medicineCatalogue } from '../medicine-catalogue.js'
import { foldName, foldedSql } from '../name-fold.js'
import { DAY_LOCKED, isDayLocked, tomorrowInBaghdad, isOutsideRecentDays, RECENT_DAYS } from '../day-lock.js'

const router = express.Router()

// What the last committed save wrote to chart_patients / chart_quantities, per chart. A save
// replaces both tables whole and used to read the old rows back (DELETE ... RETURNING) only to
// build the change history, which is most of what the database sends this app. When the chart
// is still at the version this memory describes, the rows are deleted without being sent back
// and the history diffs against this copy instead. It feeds the history and nothing else: the
// rows written come from the request. Only PUT /chart writes these two tables; chart_columns is
// not kept here because a medicine delete rewrites it behind a save (customNameByColumn needs
// the live row). A restart, or any version mismatch, just falls back to reading the rows.
const SAVED_CHARTS_MAX = 100
const savedCharts = new Map() // chartId -> { version, patients, quantities }
export const forgetSavedCharts = () => savedCharts.clear()
const rememberSavedChart = (chartId, version, patients, quantities) => {
  // Always the latest commit; no "newer wins" guard — a version that moved backwards (a restore)
  // must not keep a description of rows that are gone. A late older write just causes one miss.
  savedCharts.delete(chartId) // so the oldest insertion really is the oldest
  savedCharts.set(chartId, { version, patients, quantities })
  if (savedCharts.size > SAVED_CHARTS_MAX) savedCharts.delete(savedCharts.keys().next().value)
}

// A ward/day holds a 'main' chart and, optionally, an 'extra' one ("الجارت الإضافي").
export const CHART_SLOTS = ['main', 'extra']
export const readSlot = (value) => (CHART_SLOTS.includes(value) ? value : 'main')

// Per-session edit lock (chart_locks). A lock whose heartbeat has been silent this long is
// treated as free — the ~30s client heartbeat means 4 missed beats releases it.
const LOCK_TTL_SECONDS = 120

// The floor/ward/date/slot every chart-scoped route (chart, lock, order, pills) is addressed by,
// validated and access-checked. `source` is the query or the body. Returns { status, message }
// on rejection, { floor, wardName, chartDate, slot } otherwise.
export const readLocation = (source, user) => {
  const floor = source.floor ? clampInt(source.floor, 2, 10) : null
  const wardName = cleanText(source.ward, 120).trim()
  const chartDate = source.date
  if (source.floor && (floor === null || !ALLOWED_FLOORS.includes(floor))) return { status: 400, message: 'الطابق غير مسموح' }
  if (!wardName || !isIsoDate(chartDate)) return { status: 400, message: 'بيانات الردهة والتاريخ مطلوبة' }
  if (!isKnownWard(floor, wardName)) return { status: 400, message: 'الردهة غير معروفة' }
  if (!canAccessLocation(user, floor, wardName)) return { status: 403, message: 'لا تملك صلاحية لهذه الردهة' }
  return { floor, wardName, chartDate, slot: readSlot(source.slot) }
}

// readLocation for a write: also refuses any day but today outside management (../day-lock.js).
export const readWritableLocation = (source, user) => {
  const location = readLocation(source, user)
  if (location.status) return location
  return isDayLocked(user, location.chartDate) ? { status: 403, ...DAY_LOCKED } : location
}
// A refused readLocation / readWritableLocation as the response, keeping the day-lock flag.
export const refuse = (response, outcome) => response.status(outcome.status).json({ message: outcome.message, ...(outcome.dayLocked ? { dayLocked: true } : {}) })

// readLocation plus the ward_id the lock is keyed by — null when this ward has never been
// touched (no wards row yet).
const resolveLockTarget = async (source, user) => {
  const target = readLocation(source, user)
  if (target.status) return target
  const wardResult = await query('SELECT id FROM wards WHERE floor_number IS NOT DISTINCT FROM $1 AND name = $2 ORDER BY id LIMIT 1', [target.floor, target.wardName])
  return { ...target, wardId: wardResult.rows[0]?.id ?? null }
}

// ponytail: a brand-new special ward (floor_number IS NULL, no unique across NULLs) touched by
// two devices at the exact same first moment could create two wards rows and two locks. Rare,
// and self-healing — the next chart save resolves to one ward_id and the other lock TTLs out.
const ensureWardId = async (floor, wardName) => {
  const existing = await query('SELECT id FROM wards WHERE floor_number IS NOT DISTINCT FROM $1 AND name = $2 ORDER BY id LIMIT 1', [floor, wardName])
  if (existing.rows[0]) return existing.rows[0].id
  const created = await query('INSERT INTO wards (floor_number, name, is_special) VALUES ($1, $2, $3) RETURNING id', [floor, wardName, floor === null])
  return created.rows[0].id
}

const readLock = async (wardId, chartDate, slot) => {
  if (!wardId) return null
  // LOCK_TTL_SECONDS is a hardcoded integer constant, safe to inline.
  const result = await query(
    `SELECT holder_id, holder_name, acquired_at,
            (heartbeat_at > NOW() - make_interval(secs => ${LOCK_TTL_SECONDS})) AS fresh
     FROM chart_locks WHERE ward_id = $1 AND chart_date = $2 AND slot = $3`,
    [wardId, chartDate, slot],
  )
  return result.rows[0] || null
}

const lockView = (row, userId) => (row && row.fresh
  ? { held: true, mine: row.holder_id === userId, holder: { name: row.holder_name, since: row.acquired_at } }
  : { held: false, mine: false, holder: null })

// Look up the daily_charts row id for a (floor, ward, date, slot), or null if none exists.
// Exported because the pills routes in index.js still call it.
const resolveChartId = async (floor, wardName, chartDate, slot = 'main') => {
  const wardResult = await query('SELECT id FROM wards WHERE floor_number IS NOT DISTINCT FROM $1 AND name = $2 ORDER BY id LIMIT 1', [floor, wardName])
  if (!wardResult.rows[0]) return null
  const chartResult = await query('SELECT id FROM daily_charts WHERE ward_id = $1 AND chart_date = $2 AND slot = $3', [wardResult.rows[0].id, chartDate, readSlot(slot)])
  return chartResult.rows[0] ? chartResult.rows[0].id : null
}

// Bulk-delete charts (floor-management screen). Irreversible: dropping a daily_charts row
// cascades to its patients, columns, quantities and both pill tables. Admin-only (a supervisor
// must not be able to erase charts), and it
// only ever touches whole (ward, date) charts inside the given inclusive date range — either
// every ward (`all`) or a chosen set of numbered floors and/or special wards.
const purgeScope = (all, floors, wards) => (all ? 'كل الطوابق والردهات' : [...floors.map((floor) => `الطابق ${floor}`), ...wards].join('، '))
router.post('/charts/purge', requireAdmin, async (request, response) => {
  const { from, to } = request.body
  if (!isIsoDate(from) || !isIsoDate(to)) return response.status(400).json({ message: 'التاريخ مطلوب' })
  if (from > to) return response.status(400).json({ message: 'تاريخ البداية بعد تاريخ النهاية' })
  const all = request.body.all === true
  const floors = Array.isArray(request.body.floors) ? [...new Set(request.body.floors.map(Number).filter((n) => ALLOWED_FLOORS.includes(n)))] : []
  const wards = Array.isArray(request.body.wards) ? [...new Set(request.body.wards.filter((w) => SPECIAL_WARDS.includes(w)))] : []
  if (!all && floors.length === 0 && wards.length === 0) return response.status(400).json({ message: 'اختر طابقًا واحدًا على الأقل أو كل الطوابق' })

  // All the deletes or none: a failure half-way used to leave the charts gone, their notes and
  // forms (which name the same patients) kept, and no line in the audit log.
  const client = await pool.connect()
  let result
  try {
    await client.query('BEGIN')
    result = all
      ? await client.query('DELETE FROM daily_charts WHERE chart_date >= $1 AND chart_date <= $2', [from, to])
      : await client.query(
        `DELETE FROM daily_charts
         WHERE chart_date >= $1 AND chart_date <= $2
           AND ward_id IN (SELECT id FROM wards WHERE floor_number = ANY($3::int[]) OR (floor_number IS NULL AND name = ANY($4::text[])))`,
        [from, to, floors, wards],
      )
    // Handover notes are per ward/day like the charts, and may name patients, so they go too.
    await client.query(
      `DELETE FROM ward_notes WHERE note_date BETWEEN $1 AND $2
         AND ($3::boolean OR split_part(ward_key, '|', 1) = ANY($4::text[]) OR (split_part(ward_key, '|', 1) = '' AND split_part(ward_key, '|', 2) = ANY($5::text[])))`,
      [from, to, all, floors.map(String), wards],
    )
    // «استمارة الميرونيم» / «استمارة الالبومين» name the patient too, and belong to their ward/day the same way.
    await client.query(
      `DELETE FROM drug_requests WHERE request_date BETWEEN $1 AND $2
         AND ($3::boolean OR split_part(ward_key, '|', 1) = ANY($4::text[]) OR (split_part(ward_key, '|', 1) = '' AND split_part(ward_key, '|', 2) = ANY($5::text[])))`,
      [from, to, all, floors.map(String), wards],
    )
    // «استمارة صرف المضادات الحياتية» names the patient too: by the day it was begun.
    await client.query(
      `DELETE FROM antibiotic_forms WHERE form_date BETWEEN $1 AND $2
         AND ($3::boolean OR split_part(ward_key, '|', 1) = ANY($4::text[]) OR (split_part(ward_key, '|', 1) = '' AND split_part(ward_key, '|', 2) = ANY($5::text[])))`,
      [from, to, all, floors.map(String), wards],
    )
    // «Albumin follow up» sheets (one per day and floor) hold names and file numbers typed on them: they go with the floor's charts.
    await client.query(
      `DELETE FROM albumin_followups WHERE day BETWEEN $1 AND $2 AND ($3::boolean OR split_part(scope, ':', 2) = ANY($4::text[]))`,
      [from, to, all, floors.map(String)],
    )
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    console.error('charts purge failed, nothing was deleted:', error)
    return response.status(500).json({ message: 'تعذر الحذف — لم يُحذف شيء، حاول مرة أخرى.' })
  } finally { client.release() }
  clearCourseRows('purge')
  await recordAudit(request, 'charts.purged', purgeScope(all, floors, wards), `${from} ← ${to} · حُذف ${result.rowCount} جارت`)
  response.json({ deleted: result.rowCount })
})

// Clears pill forms only, leaving the charts (and the room numbers, which the chart shares) alone.
// kinds.regular: the per-chart pill form (pill_entries) of charts dated in the range.
// kinds.extra: «استمارات الحبوب الإضافية», by the Baghdad day they were made; they belong to
// floors 3/6/8/9 only, so special wards never match them.
router.post('/pills/purge', requireManager, async (request, response) => {
  const { from, to } = request.body
  if (!isIsoDate(from) || !isIsoDate(to)) return response.status(400).json({ message: 'التاريخ مطلوب' })
  if (from > to) return response.status(400).json({ message: 'تاريخ البداية بعد تاريخ النهاية' })
  const all = request.body.all === true
  const floors = Array.isArray(request.body.floors) ? [...new Set(request.body.floors.map(Number).filter((n) => ALLOWED_FLOORS.includes(n)))] : []
  const wards = Array.isArray(request.body.wards) ? [...new Set(request.body.wards.filter((w) => SPECIAL_WARDS.includes(w)))] : []
  if (!all && floors.length === 0 && wards.length === 0) return response.status(400).json({ message: 'اختر طابقًا واحدًا على الأقل أو كل الطوابق' })
  const regular = request.body.regular === true
  const extra = request.body.extra === true
  if (!regular && !extra) return response.status(400).json({ message: 'اختر نوع الاستمارات' })

  const deleted = { regular: 0, extra: 0 }
  if (regular) {
    deleted.regular = (await query(
      `DELETE FROM pill_entries WHERE chart_id IN (
         SELECT dc.id FROM daily_charts dc JOIN wards w ON w.id = dc.ward_id
         WHERE dc.chart_date BETWEEN $1 AND $2
           AND ($3::boolean OR w.floor_number = ANY($4::int[]) OR (w.floor_number IS NULL AND w.name = ANY($5::text[]))))`,
      [from, to, all, floors, wards],
    )).rowCount
  }
  if (extra) {
    deleted.extra = (await query(
      `DELETE FROM extra_pill_forms
       WHERE (created_at AT TIME ZONE 'Asia/Baghdad')::date BETWEEN $1 AND $2
         AND ($3::boolean OR floor_number = ANY($4::int[]))`,
      [from, to, all, floors],
    )).rowCount
  }
  await recordAudit(request, 'pills.purged', purgeScope(all, floors, wards), `${from} ← ${to} · ${[regular && `استمارات الحبوب: ${deleted.regular}`, extra && `الإضافية: ${deleted.extra}`].filter(Boolean).join(' · ')}`)
  response.json({ deleted })
})

// «ملاحظة التسليم»: today's note for the ward, plus the latest earlier one within three days (so
// a Friday with no chart still hands Thursday's note to Saturday). Same access as the chart.
const NOTE_LOOKBACK_DAYS = 3
router.get('/ward-note', requireAuth, async (request, response) => {
  const location = readLocation(request.query, request.session.user)
  if (location.status) return response.status(location.status).json({ message: location.message })
  const result = await query(
    `SELECT wn.note_date::text AS date, wn.body, u.full_name AS by, wn.updated_at AS at
     FROM ward_notes wn LEFT JOIN users u ON u.id = wn.updated_by
     WHERE wn.ward_key = $1 AND wn.note_date BETWEEN $2::date - $3::int AND $2::date
     ORDER BY wn.note_date DESC`,
    [wardKeyOf(location.floor, location.wardName), location.chartDate, NOTE_LOOKBACK_DAYS],
  )
  const today = result.rows.find((row) => row.date === location.chartDate) || null
  const previous = result.rows.find((row) => row.date < location.chartDate) || null
  response.json({ note: today, previous })
})

router.put('/ward-note', requireAuth, async (request, response) => {
  const location = readWritableLocation(request.body, request.session.user)
  if (location.status) return refuse(response, location)
  const body = cleanText(request.body.body, 2000).trim()
  const key = wardKeyOf(location.floor, location.wardName)
  if (!body) {
    await query('DELETE FROM ward_notes WHERE ward_key = $1 AND note_date = $2', [key, location.chartDate])
    return response.json({ note: null })
  }
  await query(
    `INSERT INTO ward_notes (ward_key, note_date, body, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (ward_key, note_date) DO UPDATE SET body = EXCLUDED.body, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [key, location.chartDate, body, request.session.user.id],
  )
  response.json({ note: { date: location.chartDate, body, by: request.session.user.fullName || '', at: new Date().toISOString() } })
})

// «متابعة الاستلام»: the day's named patients on the ward's main chart (the extra chart is left
// out) with their room, each with received true / false, or null while nobody has marked them. A mark is matched by name + ID, so
// one left behind by a renumbered or retyped row reads as unmarked.
router.get('/receipts', requireAuth, async (request, response) => {
  const location = readLocation(request.query, request.session.user)
  if (location.status) return response.status(location.status).json({ message: location.message })
  const result = await query(
    `/* receipts: list */ SELECT cp.row_number, btrim(cp.patient_name) AS name, cp.patient_id, pm.room_number, dr.received
     FROM daily_charts dc
     JOIN wards w ON w.id = dc.ward_id
     JOIN chart_patients cp ON cp.chart_id = dc.id AND btrim(cp.patient_name) <> ''
     LEFT JOIN pill_patient_meta pm ON pm.chart_id = dc.id AND pm.patient_row_number = cp.row_number
     LEFT JOIN dose_receipts dr ON dr.chart_id = dc.id AND dr.patient_name = btrim(cp.patient_name) AND dr.patient_id = cp.patient_id
     WHERE w.floor_number IS NOT DISTINCT FROM $1 AND w.name = $2 AND dc.chart_date = $3 AND dc.slot = 'main'
     ORDER BY cp.row_number`,
    [location.floor, location.wardName, location.chartDate],
  )
  response.json({ patients: result.rows.map((row) => ({ rowNumber: row.row_number, name: row.name, patientId: row.patient_id, room: row.room_number || '', received: row.received })) })
})

// Mark one main-chart patient: received true / false, or null to clear. `name` and `patientId` are as GET
// returned them. 409 when that patient is no longer on the chart (renamed, removed) — reload.
router.put('/receipts', requireAuth, async (request, response) => {
  const location = readWritableLocation(request.body, request.session.user)
  if (location.status) return refuse(response, location)
  // Compared exactly as GET sent it (btrim: spaces only). A JS trim would also strip a pasted tab
  // or NBSP, and that patient could then never be matched.
  const name = cleanText(request.body.name, 200)
  const patientId = String(request.body.patientId ?? '').replace(/\D/g, '').slice(0, 20)
  if (!name.trim()) return response.status(400).json({ message: 'اسم المريض مطلوب' })
  const { received } = request.body
  if (received !== true && received !== false && received !== null) return response.status(400).json({ message: 'حالة الاستلام غير صالحة' })
  const chartId = await resolveChartId(location.floor, location.wardName, location.chartDate, 'main')
  if (!chartId) return response.status(404).json({ message: 'لا يوجد جارت لهذا اليوم' })
  if (received === null) {
    await query('/* receipts: clear */ DELETE FROM dose_receipts WHERE chart_id = $1 AND patient_name = $2 AND patient_id = $3', [chartId, name, patientId])
    return response.json({ ok: true })
  }
  const saved = await query(
    `/* receipts: mark */ INSERT INTO dose_receipts (chart_id, patient_name, patient_id, received, updated_by)
     SELECT $1, $2, $3, $4, $5 WHERE EXISTS (SELECT 1 FROM chart_patients WHERE chart_id = $1 AND btrim(patient_name) = $2 AND patient_id = $3)
     ON CONFLICT (chart_id, patient_name, patient_id) DO UPDATE SET received = EXCLUDED.received, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [chartId, name, patientId, received, request.session.user.id],
  )
  if (!saved.rowCount) return response.status(409).json({ message: 'تغيّر الجارت — حدّث الصفحة', conflict: true })
  response.json({ ok: true })
})

// One consistent view for a multi-query read. The queries of a chart GET used to run on separate
// pooled connections, so a save committing between them returned old names beside new quantities.
// REPEATABLE READ pins every query to one snapshot.
const readSnapshot = async (run) => {
  const client = await pool.connect()
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    // `run` must await each statement before the next: one client runs one at a time, and pg 9 stops
    // queueing overlapping ones. Statements still in flight at ROLLBACK would outlive the release.
    const result = await run((sql, params) => client.query(sql, params))
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally { client.release() }
}

// What the read-only device's poll compares: every field a chart GET returns that is not
// versioned with the grid. Completing a chart and a room number are saved on their own routes and
// never bump `version`, so `version` alone would hide them from a device that is only watching.
// The chart id leads because a deleted-then-recreated chart can land on the same version number.
const chartToken = (chartId, chartRow, roomRows) => JSON.stringify([chartId, chartRow.version, chartRow.completed_at, chartRow.completed_by, roomRows.map((row) => [row.patient_row_number, row.room_number])])

// `since` (poll only): the token of the copy the caller already holds. When it still matches,
// answer with just the lock instead of re-reading and re-sending the whole grid — Neon bills the
// bytes the database sends the app, and a read-only device polls every 15 s.
const readChart = (allowSince) => async (request, response) => {
  const location = readLocation(request.query, request.session.user)
  if (location.status) return response.status(location.status).json({ message: location.message })
  const { floor, wardName, chartDate, slot } = location
  const wardResult = await query('SELECT id, floor_number, name FROM wards WHERE floor_number IS NOT DISTINCT FROM $1 AND name = $2 ORDER BY id LIMIT 1', [floor, wardName])
  const wardId = wardResult.rows[0]?.id ?? null
  // The read-only device polls this too, so the lock rides along on every GET.
  const lock = lockView(await readLock(wardId, chartDate, slot), request.session.user.id)
  if (!wardId) return response.json({ chart: null, lock })
  const chartResult = await query('SELECT id FROM daily_charts WHERE ward_id = $1 AND chart_date = $2 AND slot = $3', [wardId, chartDate, slot])
  if (!chartResult.rows[0]) return response.json({ chart: null, lock })
  const chartId = chartResult.rows[0].id
  const since = allowSince && typeof request.query.since === 'string' ? request.query.since : ''
  if (since) {
    const [versionRow, rooms] = await Promise.all([
      query('SELECT version, completed_at, completed_by FROM daily_charts WHERE id = $1', [chartId]),
      query("SELECT patient_row_number, room_number FROM pill_patient_meta WHERE chart_id = $1 AND room_number <> '' ORDER BY patient_row_number", [chartId]),
    ])
    if (versionRow.rows[0] && chartToken(chartId, versionRow.rows[0], rooms.rows) === since) return response.json({ unchanged: true, lock })
  }
  // In sequence (see readSnapshot); an array of awaits evaluates left to right.
  const [patients, columns, quantities, chartRow, roomRows] = await readSnapshot(async (q) => [
    await q('SELECT row_number, patient_name, patient_id FROM chart_patients WHERE chart_id = $1 ORDER BY row_number', [chartId]),
    await q('SELECT cc.column_number, cc.medicine_id, COALESCE(m.name, cc.custom_name) AS medicine_name FROM chart_columns cc LEFT JOIN medicines m ON m.id = cc.medicine_id WHERE cc.chart_id = $1 ORDER BY cc.column_number', [chartId]),
    await q('SELECT row_number, column_number, quantity FROM chart_quantities WHERE chart_id = $1', [chartId]),
    await q('SELECT dc.version, dc.completed_at, dc.completed_by, u.full_name AS completed_by_name FROM daily_charts dc LEFT JOIN users u ON u.id = dc.completed_by WHERE dc.id = $1', [chartId]),
    await q("SELECT patient_row_number, room_number FROM pill_patient_meta WHERE chart_id = $1 AND room_number <> '' ORDER BY patient_row_number", [chartId]),
  ])
  response.json({ chart: {
    token: chartToken(chartId, chartRow.rows[0], roomRows.rows),
    patients: patients.rows, columns: columns.rows, quantities: quantities.rows,
    rooms: Object.fromEntries(roomRows.rows.map((row) => [row.patient_row_number, row.room_number])),
    version: chartRow.rows[0].version,
    completedAt: chartRow.rows[0].completed_at, completedBy: chartRow.rows[0].completed_by, completedByName: chartRow.rows[0].completed_by_name,
  }, lock })
}
router.get('/chart', requireAuth, readChart(false))
// Patient IDs on this chart that are also on a chart of a DIFFERENT ward the same day — a
// transfer nobody recorded, or a mistyped ID. Only the other ward's label is returned (never its
// patient names), so a pharmacist learns "also on ward X", not X's chart. The same ward's main and
// extra charts are one place, so they never clash with each other.
router.get('/chart/id-clashes', requireAuth, async (request, response) => {
  const location = readLocation(request.query, request.session.user)
  if (location.status) return response.status(location.status).json({ message: location.message })
  const result = await query(
    `SELECT DISTINCT cp.patient_id, w2.floor_number AS floor, w2.name AS ward
     FROM daily_charts dc
     JOIN wards w ON w.id = dc.ward_id
     JOIN chart_patients cp ON cp.chart_id = dc.id AND cp.patient_id <> ''
     JOIN chart_patients cp2 ON cp2.patient_id = cp.patient_id AND cp2.chart_id <> dc.id
     JOIN daily_charts dc2 ON dc2.id = cp2.chart_id AND dc2.chart_date = dc.chart_date
     JOIN wards w2 ON w2.id = dc2.ward_id AND (w2.floor_number IS DISTINCT FROM w.floor_number OR w2.name <> w.name)
     WHERE w.floor_number IS NOT DISTINCT FROM $1 AND w.name = $2 AND dc.chart_date = $3 AND dc.slot = $4
     ORDER BY cp.patient_id, w2.floor_number NULLS LAST, w2.name`,
    [location.floor, location.wardName, location.chartDate, location.slot],
  )
  response.json({ clashes: result.rows.map((row) => ({ patientId: row.patient_id, floor: row.floor, ward: row.ward })) })
})
// «سجل التعديلات»: the last 30 saves that changed something, newest first, each capped at 200
// lines (the rest as a count) — a whole-grid wipe is one save with ~2000 changes.
router.get('/chart/history', requireAuth, async (request, response) => {
  const location = readLocation(request.query, request.session.user)
  if (location.status) return response.status(location.status).json({ message: location.message })
  const found = await query(
    `SELECT dc.id FROM daily_charts dc JOIN wards w ON w.id = dc.ward_id
     WHERE w.floor_number IS NOT DISTINCT FROM $1 AND w.name = $2 AND dc.chart_date = $3 AND dc.slot = $4`,
    [location.floor, location.wardName, location.chartDate, location.slot],
  )
  if (!found.rows[0]) return response.json({ saves: [] })
  const rows = await query(
    `SELECT * FROM (
       SELECT version, at, user_name, kind, row_number, column_number, patient, medicine, old_value, new_value,
              ROW_NUMBER() OVER (PARTITION BY version ORDER BY id) AS rn, COUNT(*) OVER (PARTITION BY version) AS total
       FROM chart_changes WHERE chart_id = $1 AND version IN (SELECT DISTINCT version FROM chart_changes WHERE chart_id = $1 ORDER BY version DESC LIMIT 30)
     ) c WHERE rn <= 200 ORDER BY version DESC, rn`,
    [found.rows[0].id],
  )
  const saves = []
  for (const row of rows.rows) {
    let save = saves[saves.length - 1]
    if (!save || save.version !== row.version) {
      save = { version: row.version, at: row.at, userName: row.user_name || '—', changes: [], more: Math.max(0, Number(row.total) - 200) }
      saves.push(save)
    }
    save.changes.push({ kind: row.kind, row: row.row_number, column: row.column_number, label: { patient: row.patient, medicine: row.medicine }, from: row.old_value, to: row.new_value })
  }
  response.json({ saves })
})
// Not in the service worker's cached API paths, so a poll's "unchanged" reply can never replace
// the offline copy of the full chart that GET /chart keeps.
router.get('/chart/poll', requireAuth, readChart(true))

// «رقم الغرفة» typed on the chart: the same per-row room the pills form uses (pill_patient_meta),
// saved on its own, one row at a time, so it never goes through the versioned chart save. An
// empty room clears the row. 404 when this day has no saved chart yet — the client retries once
// the chart's first save has created it.
router.put('/chart/room', requireAuth, async (request, response) => {
  const location = readWritableLocation(request.body, request.session.user)
  if (location.status) return refuse(response, location)
  const { floor, wardName, chartDate, slot } = location
  const rowNumber = clampInt(request.body.rowNumber, 1, MAX_PATIENT_ROWS)
  if (rowNumber === null) return response.status(400).json({ message: 'الصف مطلوب' })
  const room = cleanText(request.body.room, 40).trim()
  const chartId = await resolveChartId(floor, wardName, chartDate, slot)
  if (!chartId) return response.status(404).json({ message: 'لا يوجد جارت لهذا اليوم' })
  if (room) {
    await query(
      'INSERT INTO pill_patient_meta (chart_id, patient_row_number, room_number) VALUES ($1, $2, $3) ON CONFLICT (chart_id, patient_row_number) DO UPDATE SET room_number = EXCLUDED.room_number',
      [chartId, rowNumber, room],
    )
  } else {
    await query('DELETE FROM pill_patient_meta WHERE chart_id = $1 AND patient_row_number = $2', [chartId, rowNumber])
  }
  response.json({ ok: true })
})

// Acquire (or re-affirm) the edit lock. Granted when the chart is free, when the current
// lock has gone stale, or when it is already this user's. Otherwise 200 with { ok: false }
// and who holds it, so the client can drop into read-only.
// Also the heartbeat (PATCH): re-claiming a free lock matters there too. iPad Safari fires
// pagehide — which releases the lock — when it parks a tab in the back/forward cache, and a
// resumed tab whose heartbeat could only refresh an existing row stayed 'stale' for good while
// any other device was free to take the chart.
// Locks left behind by tabs that closed without releasing them: one row per ward/day/slot ever
// opened, never read again once stale. Swept once a day, piggybacking on a lock request so an
// idle API never wakes Neon — the same pattern as the history and audit prunes.
let lastLockSweep = 0
const sweepStaleLocks = async () => {
  if (Date.now() - lastLockSweep < 24 * 3600 * 1000) return
  lastLockSweep = Date.now()
  try { await query("DELETE FROM chart_locks WHERE heartbeat_at < NOW() - INTERVAL '1 day'") } catch (error) { console.error('stale lock sweep failed:', error.message) }
}
const acquireLock = async (request, response) => {
  const target = await resolveLockTarget(request.body, request.session.user)
  if (target.status) return response.status(target.status).json({ message: target.message })
  sweepStaleLocks()
  const wardId = target.wardId ?? await ensureWardId(target.floor, target.wardName)
  const user = request.session.user
  const granted = await query(
    `INSERT INTO chart_locks (ward_id, chart_date, slot, holder_id, holder_name)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (ward_id, chart_date, slot) DO UPDATE
       SET holder_id = EXCLUDED.holder_id, holder_name = EXCLUDED.holder_name,
           acquired_at = NOW(), heartbeat_at = NOW()
       WHERE chart_locks.holder_id = EXCLUDED.holder_id
          OR chart_locks.heartbeat_at < NOW() - make_interval(secs => ${LOCK_TTL_SECONDS})
     RETURNING holder_id`,
    [wardId, target.chartDate, target.slot, user.id, user.fullName],
  )
  if (granted.rows[0]) return response.json({ ok: true })
  response.json({ ok: false, ...lockView(await readLock(wardId, target.chartDate, target.slot), user.id) })
}
router.post('/chart/lock', requireAuth, acquireLock)
// Heartbeat. { ok: false } means another device holds a fresh lock; the client keeps editing
// locally and a save will 409 into the merge fallback.
router.patch('/chart/lock', requireAuth, acquireLock)

// Release — on back-out / tab-close. Idempotent.
router.delete('/chart/lock', requireAuth, async (request, response) => {
  const target = await resolveLockTarget(request.query, request.session.user)
  if (target.status) return response.status(target.status).json({ message: target.message })
  if (target.wardId) {
    await query('DELETE FROM chart_locks WHERE ward_id = $1 AND chart_date = $2 AND slot = $3 AND holder_id = $4', [target.wardId, target.chartDate, target.slot, request.session.user.id])
  }
  response.json({ ok: true })
})

// Status only — the read-only device's poll when it is not holding the lock.
router.get('/chart/lock', requireAuth, async (request, response) => {
  const target = await resolveLockTarget(request.query, request.session.user)
  if (target.status) return response.status(target.status).json({ message: target.message })
  response.json(lockView(await readLock(target.wardId, target.chartDate, target.slot), request.session.user.id))
})

// Manual "اكتمل الجارت" mark — a pharmacist's own signal, not inferred from chart content.
// Independent of PUT /chart's heavy patients/columns/quantities payload and its optimistic-
// concurrency version check on purpose: this is a small, low-frequency toggle, and keeping it
// out of that save path avoids touching the merge/conflict machinery it relies on.
router.patch('/chart/complete', requireAuth, async (request, response) => {
  const target = await resolveLockTarget(request.body, request.session.user)
  if (target.status) return response.status(target.status).json({ message: target.message })
  if (isDayLocked(request.session.user, target.chartDate)) return response.status(403).json(DAY_LOCKED)
  const completed = request.body.completed === true
  const wardId = target.wardId ?? await ensureWardId(target.floor, target.wardName)
  const user = request.session.user
  // No `version` touched here — it stays at the schema DEFAULT 0, so marking a brand-new
  // chart complete before its first real save still matches that first PUT's expectedVersion=0.
  const result = await query(
    `INSERT INTO daily_charts (ward_id, chart_date, slot, created_by, updated_by, completed_at, completed_by)
     VALUES ($1, $2, $3, $4, $4, $5, $6)
     ON CONFLICT (ward_id, chart_date, slot) DO UPDATE
       SET completed_at = $5, completed_by = $6
     RETURNING completed_at, completed_by`,
    [wardId, target.chartDate, target.slot, user.id, completed ? new Date() : null, completed ? user.id : null],
  )
  const row = result.rows[0]
  response.json({ ok: true, completedAt: row.completed_at, completedBy: row.completed_by, completedByName: completed ? user.fullName : null })
})

router.put('/chart', requireAuth, async (request, response) => {
  const location = readLocation(request.body, request.session.user)
  if (location.status) return response.status(location.status).json({ message: location.message })
  const { floor, wardName, chartDate, slot } = location

  const patients = (Array.isArray(request.body.patients) ? request.body.patients : [])
    .map((patient) => ({
      rowNumber: clampInt(patient?.rowNumber, 1, MAX_PATIENT_ROWS),
      name: cleanName(patient?.name, 200),
      // An integer ID, kept as its digits (a leading zero is part of a hospital number).
      patientId: String(patient?.patientId ?? '').replace(/\D/g, '').slice(0, 20),
    }))
    .filter((patient) => patient.rowNumber !== null)
  const columns = (Array.isArray(request.body.columns) ? request.body.columns : [])
    .map((column) => ({ columnNumber: clampInt(column?.columnNumber, 1, MAX_CHART_COLUMNS), medicineName: cleanText(column?.medicineName, 200).trim() }))
    .filter((column) => column.columnNumber !== null)
  const quantities = (Array.isArray(request.body.quantities) ? request.body.quantities : [])
    .map((entry) => ({ rowNumber: clampInt(entry?.rowNumber, 1, MAX_PATIENT_ROWS), columnNumber: clampInt(entry?.columnNumber, 1, MAX_CHART_COLUMNS), quantity: clampInt(entry?.quantity, 0, 1_000_000) }))
    .filter((entry) => entry.rowNumber !== null && entry.columnNumber !== null && entry.quantity !== null)
  // Only today's chart, outside management (../day-lock.js). One exception: «نسخ الأدوية إلى اليوم
  // التالي» on today's chart writes tomorrow's medicine columns, with no patient and no dose.
  const copyForward = chartDate === tomorrowInBaghdad() && patients.every((patient) => !patient.name.trim() && !patient.patientId)
    && quantities.every((entry) => !entry.quantity)
  if (isDayLocked(request.session.user, chartDate) && !copyForward) return response.status(403).json(DAY_LOCKED)
  // 0 means "I have no chart yet" — the correct baseline for a first save, since a plain
  // INSERT with no existing row always succeeds regardless of this value.
  const expectedVersion = clampInt(request.body.expectedVersion, 0, Number.MAX_SAFE_INTEGER) ?? 0

  // Loaded before a connection is taken: on a cold cache the load needs its own connection, and
  // ten saves each holding one while waiting for it would deadlock the pool. A failed load is
  // harmless — an empty list just sends every name through the database lookups below.
  const catalogue = await medicineCatalogue.get().catch(() => [])
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // Select-then-insert: ON CONFLICT (floor_number, name) never matches when
    // floor_number IS NULL (special wards), which would create duplicates.
    let wardRow = (await client.query('SELECT id FROM wards WHERE floor_number IS NOT DISTINCT FROM $1 AND name = $2 ORDER BY id LIMIT 1', [floor, wardName])).rows[0]
    if (!wardRow) {
      wardRow = (await client.query('INSERT INTO wards (floor_number, name, is_special) VALUES ($1, $2, $3) RETURNING id', [floor, wardName, floor === null])).rows[0]
    }
    // Optimistic concurrency: an UPDATE only applies (and only then does the WHERE let the
    // row through to RETURNING) when this client's expectedVersion still matches what's in
    // the database. A first-ever save for this ward/date hits the plain INSERT branch
    // instead — there's no existing row to conflict with, so it always succeeds. Losing the
    // race here rolls back before any of the patients/columns/quantities tables are touched.
    const chartResult = await client.query(
      `INSERT INTO daily_charts (ward_id, chart_date, slot, created_by, updated_by, version) VALUES ($1, $2, $5, $3, $3, 1)
       ON CONFLICT (ward_id, chart_date, slot) DO UPDATE
         SET updated_by = EXCLUDED.updated_by, updated_at = NOW(), version = daily_charts.version + 1
         WHERE daily_charts.version = $4
       RETURNING id, version, started_notified_at`,
      [wardRow.id, chartDate, request.session.user.id, expectedVersion, slot],
    )
    if (!chartResult.rows[0]) {
      await client.query('ROLLBACK')
      return response.status(409).json({ message: 'الجارت تغيّر من جهاز آخر، يجري تحديثه', conflict: true })
    }
    const chartId = chartResult.rows[0].id
    // A column preserved after its medicine was deleted from the catalogue carries the old
    // name as custom_name (see DELETE /api/medicines/:id) precisely so it survives being
    // reloaded and resaved. Read that out before the delete+reinsert below wipes it, so a
    // column whose text doesn't match anything in the *current* catalogue can still be told
    // apart from a genuinely bogus name: "this chart already had exactly this preserved name"
    // vs. "this text has never matched any medicine, drop it" (the backstop two lines down).
    // RETURNING hands back the rows being replaced — the "before" for the change history below.
    // A hit (see savedCharts) skips RETURNING for patients and quantities, the two big tables.
    const saved = savedCharts.get(chartId)
    const hit = saved !== undefined && saved.version === chartResult.rows[0].version - 1
    const replacedPatients = hit
      ? await client.query('DELETE FROM chart_patients WHERE chart_id = $1', [chartId])
      : await client.query('DELETE FROM chart_patients WHERE chart_id = $1 RETURNING row_number, patient_name, patient_id', [chartId])
    const replacedColumns = await client.query('DELETE FROM chart_columns WHERE chart_id = $1 RETURNING column_number, medicine_id, custom_name', [chartId])
    // (the preserved custom names read about above come from these same rows: nothing has been replaced yet)
    const customNameByColumn = new Map(replacedColumns.rows.filter((row) => row.custom_name !== null).map((row) => [row.column_number, row.custom_name]))
    const replacedQuantities = hit
      ? await client.query('DELETE FROM chart_quantities WHERE chart_id = $1', [chartId])
      : await client.query('DELETE FROM chart_quantities WHERE chart_id = $1 RETURNING row_number, column_number, quantity', [chartId])

    // Batched set-based inserts (UNNEST) instead of one query per row: a full
    // 36x51 chart is ~8 round-trips instead of ~2000, so the pooled connection
    // is held for milliseconds. De-dupe on the natural keys first so a single
    // repeated key in the payload can't abort the whole save.
    const patientByRow = new Map(patients.map((patient) => [patient.rowNumber, patient]))
    if (patientByRow.size) {
      const rows = [...patientByRow.values()]
      await client.query('INSERT INTO chart_patients (chart_id, row_number, patient_name, patient_id) SELECT $1, rn, name, pid FROM UNNEST($2::int[], $3::text[], $4::text[]) AS u(rn, name, pid)', [chartId, rows.map((row) => row.rowNumber), rows.map((row) => row.name), rows.map((row) => row.patientId)])
    }

    // A column may only name a medicine that already exists in the shared catalogue, matched
    // ignoring case and repeated spaces — "amoxicillin  cap" and "Amoxicillin Cap" are one
    // medicine to a pharmacist. A column whose text matches nothing in the catalogue is
    // dropped UNLESS it's exactly the custom_name this same column already carried (read
    // above) — that's not bogus input, it's a medicine deleted from the catalogue after this
    // chart used it, and the client is just resending what it loaded. Everything else — the
    // client rejects unknown names at the input — still gets dropped as the backstop against
    // typing in the chart ever introducing a medicine on its own.
    const medicineByColumn = new Map(columns.map((column) => [column.columnNumber, column.medicineName]))
    const wantedKeys = [...new Set([...medicineByColumn.values()].filter(Boolean).map(normalizeMedicineKey))]
    const idByKey = new Map()
    // The cached catalogue answers first. A catalogue predating the duplicate check can hold two
    // rows with one key; the oldest wins (ids arrive as strings, so compare them as numbers), so
    // the same typed column always links to the same row rather than alternating.
    for (const row of catalogue) {
      const key = normalizeMedicineKey(row.name)
      if (!idByKey.has(key) || Number(row.id) < Number(idByKey.get(key))) idByKey.set(key, row.id)
    }
    // Only a name the cache cannot place goes to the database (a medicine added behind the app's
    // back, or the cache failing to load) — never dropped on the cache's word alone.
    const unplaced = wantedKeys.filter((key) => !idByKey.has(key))
    if (unplaced.length) {
      const known = await client.query(`SELECT id, name FROM medicines WHERE ${medicineKeySql('name')} = ANY($1::text[]) ORDER BY id`, [unplaced])
      known.rows.forEach((row) => { const key = normalizeMedicineKey(row.name); if (!idByKey.has(key)) idByKey.set(key, row.id) })
    }
    const linkedColumns = [...medicineByColumn.keys()]
      .map((columnNumber) => {
        const medicineName = medicineByColumn.get(columnNumber)
        const medicineId = idByKey.get(normalizeMedicineKey(medicineName)) ?? null
        const preservedCustomName = medicineId === null && medicineName && customNameByColumn.get(columnNumber) === medicineName ? medicineName : null
        return { columnNumber, medicineId, customName: preservedCustomName }
      })
      .filter((entry) => entry.medicineId !== null || entry.customName !== null)
    if (linkedColumns.length) {
      await client.query(
        'INSERT INTO chart_columns (chart_id, column_number, medicine_id, custom_name) SELECT $1, cn, mid, cname FROM UNNEST($2::int[], $3::bigint[], $4::text[]) AS u(cn, mid, cname)',
        [chartId, linkedColumns.map((entry) => entry.columnNumber), linkedColumns.map((entry) => entry.medicineId), linkedColumns.map((entry) => entry.customName)],
      )
    }

    // A column with no linked medicine (blank, or a name outside the catalogue) never gets a
    // chart_columns row above — its quantities are dropped the same way, so a cleared column
    // can never leave orphaned numbers behind server-side regardless of what the client sent.
    const linkedColumnNumbers = new Set(linkedColumns.map((entry) => entry.columnNumber))
    const quantityByCell = new Map(quantities.map((entry) => [`${entry.rowNumber}:${entry.columnNumber}`, entry]))
    const quantityList = [...quantityByCell.values()].filter((entry) => linkedColumnNumbers.has(entry.columnNumber))
    if (quantityList.length) {
      await client.query('INSERT INTO chart_quantities (chart_id, row_number, column_number, quantity) SELECT $1, rn, cn, qty FROM UNNEST($2::int[], $3::int[], $4::int[]) AS u(rn, cn, qty)', [chartId, quantityList.map((entry) => entry.rowNumber), quantityList.map((entry) => entry.columnNumber), quantityList.map((entry) => entry.quantity)])
    }
    // «بدأ الجارت» for managers, once per chart: the dashboard's own rule for started (a named
    // patient and a quantity — opening a ward alone writes an empty row), and only for today's
    // chart, so copying a chart forward to tomorrow does not announce tomorrow's ward early.
    let startedNow = false
    if (!chartResult.rows[0].started_notified_at && chartDate === todayInBaghdad()
      && patients.some((patient) => patient.name.trim()) && quantityList.some((entry) => entry.quantity > 0)) {
      startedNow = (await client.query('UPDATE daily_charts SET started_notified_at = NOW() WHERE id = $1 AND started_notified_at IS NULL', [chartId])).rowCount === 1
    }
    // After the save is complete, so nothing here can change what was stored; it cannot fail the
    // save either (own savepoint, errors logged and swallowed).
    const savedPatients = [...patientByRow.values()]
    await recordChartChanges(client, {
      chartId, version: chartResult.rows[0].version, user: request.session.user, medicines: catalogue,
      oldState: {
        patients: hit ? saved.patients : replacedPatients.rows.map((row) => ({ rowNumber: row.row_number, name: row.patient_name, patientId: row.patient_id || '' })),
        columns: replacedColumns.rows.map((row) => ({ columnNumber: row.column_number, medicineId: row.medicine_id, customName: row.custom_name })),
        quantities: hit ? saved.quantities : replacedQuantities.rows.map((row) => ({ rowNumber: row.row_number, columnNumber: row.column_number, quantity: row.quantity })),
      },
      newState: { patients: savedPatients, columns: linkedColumns, quantities: quantityList },
    })
    await client.query('COMMIT')
    // Only after COMMIT: a rolled-back save must never leave a description of rows that were not stored.
    rememberSavedChart(chartId, chartResult.rows[0].version, savedPatients, quantityList)
    // Today's rows are always read fresh (loadCourseRows); only an earlier day's save stales the kept ones.
    if (chartDate < todayInBaghdad()) clearCourseRows('past-day save')
    response.json({ ok: true, chartId, version: chartResult.rows[0].version })
    if (startedNow) {
      const where = floor === null ? wardName : `الطابق ${floor} — ${wardName}`
      notifyLater({ roles: MANAGER_ROLES, body: `بدأ الجارت: ${where}${slot === 'extra' ? ' (الجارت الإضافي)' : ''}`, tag: `chart-${chartId}`, ttl: 3600 })
    }
  } catch (error) {
    // (A lost connection fails the ROLLBACK too: the answer below must still go out.)
    await client.query('ROLLBACK').catch(() => {})
    console.error('chart save failed:', error)
    // A foreign-key failure on a column's medicine means the cached catalogue named a medicine
    // deleted behind the app's back; drop it so the client's retry resolves against the table.
    if (error.code === '23503') medicineCatalogue.invalidate()
    response.status(saveFailureStatus(error)).json({ message: 'تعذر حفظ الجارت' })
  } finally { client.release() }
})

// What a failed save answers: 400 when Postgres refused the data itself (class 22 bad value, class 23
// broken constraint), 500 for everything else — a dropped connection, a timeout, a bug. Both are
// retried by the app; a 400 is reported to the admin at once as a refusal, a 500 only if it lasts.
export const saveFailureStatus = (error) => (/^2[23]/.test(error?.code || '') ? 400 : 500)

// Deleting a patient's name in the chart pulls every row below it up one. The pill form's
// dose times and room numbers are keyed by that row number and live only in the database, so
// without this they stay behind and reattach to whoever moves up into the row — a room number
// on the wrong patient's printed administration form. Reinsert rather than UPDATE ... - 1:
// the primary key is checked per row, so shifting rows in an unspecified order collides.
router.post('/chart/collapse-row', requireAuth, async (request, response) => {
  const location = readWritableLocation(request.body, request.session.user)
  if (location.status) return refuse(response, location)
  const { floor, wardName, chartDate, slot } = location
  const rowNumber = clampInt(request.body.rowNumber, 1, MAX_PATIENT_ROWS)
  if (rowNumber === null) return response.status(400).json({ message: 'الصف مطلوب' })
  const chartId = await resolveChartId(floor, wardName, chartDate, slot)
  // Nothing saved for this day yet, so there is no pill data to keep in step.
  if (!chartId) return response.json({ ok: true })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // The deleted row's own data goes back to the client, so an undo can put it back (expand-row).
    const removedEntries = await client.query('SELECT medicine_key, dose_time, usage_method, note, pill_qty, pill_name FROM pill_entries WHERE chart_id = $1 AND patient_row_number = $2', [chartId, rowNumber])
    const removedRoom = await client.query('SELECT room_number FROM pill_patient_meta WHERE chart_id = $1 AND patient_row_number = $2', [chartId, rowNumber])
    const entries = await client.query('SELECT patient_row_number, medicine_key, dose_time, usage_method, note, pill_qty, pill_name FROM pill_entries WHERE chart_id = $1 AND patient_row_number > $2 ORDER BY patient_row_number', [chartId, rowNumber])
    const rooms = await client.query('SELECT patient_row_number, room_number FROM pill_patient_meta WHERE chart_id = $1 AND patient_row_number > $2 ORDER BY patient_row_number', [chartId, rowNumber])
    await client.query('DELETE FROM pill_entries WHERE chart_id = $1 AND patient_row_number >= $2', [chartId, rowNumber])
    await client.query('DELETE FROM pill_patient_meta WHERE chart_id = $1 AND patient_row_number >= $2', [chartId, rowNumber])
    if (entries.rowCount) {
      await client.query(
        'INSERT INTO pill_entries (chart_id, patient_row_number, medicine_key, dose_time, usage_method, note, pill_qty, pill_name) SELECT $1, prn, mk, dt, um, nt, pq, pn FROM UNNEST($2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[]) AS u(prn, mk, dt, um, nt, pq, pn)',
        [chartId, entries.rows.map((row) => row.patient_row_number - 1), entries.rows.map((row) => row.medicine_key), entries.rows.map((row) => row.dose_time), entries.rows.map((row) => row.usage_method), entries.rows.map((row) => row.note), entries.rows.map((row) => row.pill_qty), entries.rows.map((row) => row.pill_name)],
      )
    }
    if (rooms.rowCount) {
      await client.query(
        'INSERT INTO pill_patient_meta (chart_id, patient_row_number, room_number) SELECT $1, prn, rn FROM UNNEST($2::int[], $3::text[]) AS u(prn, rn)',
        [chartId, rooms.rows.map((row) => row.patient_row_number - 1), rooms.rows.map((row) => row.room_number)],
      )
    }
    await client.query('COMMIT')
    response.json({ ok: true, removed: {
      entries: removedEntries.rows.map((row) => ({ medicineKey: row.medicine_key, doseTime: row.dose_time, usageMethod: row.usage_method, note: row.note, pillQty: row.pill_qty, pillName: row.pill_name })),
      room: removedRoom.rows[0]?.room_number || '',
    } })
  } catch (error) {
    await client.query('ROLLBACK')
    console.error('collapse row failed:', error)
    response.status(500).json({ message: 'تعذر إزاحة بيانات الحبوب' })
  } finally { client.release() }
})

// The undo of collapse-row: push every row from `rowNumber` down one again and put back the
// deleted row's pill data, which collapse-row handed to the client. Without it an undone row
// delete left each patient below it holding the dose times and room of the patient underneath.
router.post('/chart/expand-row', requireAuth, async (request, response) => {
  const location = readWritableLocation(request.body, request.session.user)
  if (location.status) return refuse(response, location)
  const { floor, wardName, chartDate, slot } = location
  const rowNumber = clampInt(request.body.rowNumber, 1, MAX_PATIENT_ROWS)
  if (rowNumber === null) return response.status(400).json({ message: 'الصف مطلوب' })
  const removed = request.body.removed && typeof request.body.removed === 'object' ? request.body.removed : {}
  const restored = (Array.isArray(removed.entries) ? removed.entries : [])
    .map((entry) => ({
      medicineKey: normalizeMedicineKey(cleanText(entry?.medicineKey, 200)),
      doseTime: DOSE_TIMES.includes(entry?.doseTime) ? entry.doseTime : '',
      usageMethod: USAGE_METHODS.includes(entry?.usageMethod) ? entry.usageMethod : '',
      note: cleanText(entry?.note, MAX_NOTE_LENGTH),
      pillQty: String(entry?.pillQty ?? '').replace(/\D/g, '').slice(0, 9),
      pillName: cleanText(entry?.pillName, 200).trim(),
    }))
    .filter((entry) => entry.medicineKey)
  const room = cleanText(removed.room, 40).trim()
  const chartId = await resolveChartId(floor, wardName, chartDate, slot)
  if (!chartId) return response.json({ ok: true })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const entries = await client.query('SELECT patient_row_number, medicine_key, dose_time, usage_method, note, pill_qty, pill_name FROM pill_entries WHERE chart_id = $1 AND patient_row_number >= $2 AND patient_row_number < $3', [chartId, rowNumber, MAX_PATIENT_ROWS])
    const rooms = await client.query('SELECT patient_row_number, room_number FROM pill_patient_meta WHERE chart_id = $1 AND patient_row_number >= $2 AND patient_row_number < $3', [chartId, rowNumber, MAX_PATIENT_ROWS])
    await client.query('DELETE FROM pill_entries WHERE chart_id = $1 AND patient_row_number >= $2', [chartId, rowNumber])
    await client.query('DELETE FROM pill_patient_meta WHERE chart_id = $1 AND patient_row_number >= $2', [chartId, rowNumber])
    const entryRows = [
      ...restored.map((entry) => ({ ...entry, row: rowNumber })),
      ...entries.rows.map((row) => ({ row: row.patient_row_number + 1, medicineKey: row.medicine_key, doseTime: row.dose_time, usageMethod: row.usage_method, note: row.note, pillQty: row.pill_qty, pillName: row.pill_name })),
    ]
    if (entryRows.length) {
      await client.query(
        'INSERT INTO pill_entries (chart_id, patient_row_number, medicine_key, dose_time, usage_method, note, pill_qty, pill_name) SELECT $1, prn, mk, dt, um, nt, pq, pn FROM UNNEST($2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[]) AS u(prn, mk, dt, um, nt, pq, pn) ON CONFLICT DO NOTHING',
        [chartId, entryRows.map((row) => row.row), entryRows.map((row) => row.medicineKey), entryRows.map((row) => row.doseTime), entryRows.map((row) => row.usageMethod), entryRows.map((row) => row.note), entryRows.map((row) => row.pillQty), entryRows.map((row) => row.pillName)],
      )
    }
    const roomRows = [...(room ? [{ row: rowNumber, room }] : []), ...rooms.rows.map((row) => ({ row: row.patient_row_number + 1, room: row.room_number }))]
    if (roomRows.length) {
      await client.query(
        'INSERT INTO pill_patient_meta (chart_id, patient_row_number, room_number) SELECT $1, prn, rn FROM UNNEST($2::int[], $3::text[]) AS u(prn, rn)',
        [chartId, roomRows.map((row) => row.row), roomRows.map((row) => row.room)],
      )
    }
    await client.query('COMMIT')
    response.json({ ok: true })
  } catch (error) {
    await client.query('ROLLBACK')
    console.error('expand row failed:', error)
    response.status(500).json({ message: 'تعذر إرجاع بيانات الحبوب' })
  } finally { client.release() }
})

// The requisition ("الطلبية"): one line per medicine on the ward's MAIN chart for the day,
// quantity summed across every patient, plus the same total spelled out in Arabic. Read-only
// and fully derived — nothing is stored.
router.get('/order', requireAuth, async (request, response) => {
  const location = readLocation(request.query, request.session.user)
  if (location.status) return response.status(location.status).json({ message: location.message })
  const { floor, wardName, chartDate, slot } = location
  const chartId = await resolveChartId(floor, wardName, chartDate, slot)
  // Thursday means a 2-day supply (Friday is the ward's day off) — the chart itself shows a
  // second "المجموع المضاعف" total alongside the normal one on Thursday; the requisition
  // mirrors that with a doubled quantity alongside the normal one, not in place of it.
  const isThursday = new Date(`${chartDate}T12:00:00`).getDay() === 4
  if (!chartId) return response.json({ order: { items: [], isThursday } })
  const rows = await query(
    `SELECT COALESCE(m.name, cc.custom_name) AS name, SUM(cq.quantity)::int AS quantity,
            bool_or(COALESCE(m.no_thursday_double, FALSE)) AS no_double
     FROM chart_columns cc
     JOIN chart_quantities cq ON cq.chart_id = cc.chart_id AND cq.column_number = cc.column_number
     LEFT JOIN medicines m ON m.id = cc.medicine_id
     WHERE cc.chart_id = $1
     GROUP BY COALESCE(m.name, cc.custom_name)
     HAVING COALESCE(m.name, cc.custom_name) <> '' AND SUM(cq.quantity) > 0
     ORDER BY MIN(cc.column_number)`,
    [chartId],
  )
  response.json({
    order: {
      isThursday,
      items: rows.rows.map((row) => ({
        name: row.name,
        quantity: row.quantity,
        quantityWords: numberToArabicWords(row.quantity),
        // A medicine ticked «لا يُضاعف يوم الخميس» repeats its normal quantity.
        // `doubled`: the screen shades the doubled cells of these lines so they stand apart from the ones that repeat.
        ...(isThursday ? { doubled: !row.no_double, doubledQuantity: row.quantity * (row.no_double ? 1 : 2), doubledQuantityWords: numberToArabicWords(row.quantity * (row.no_double ? 1 : 2)) } : {}),
      })),
    },
  })
})

// «طلبية الميرونيم»: who is on Meronem on the ward's MAIN chart for the day — name, ID (رقم الطبلة),
// the dose as the follow-up form words it, and the vial count charted. One line per patient per
// Meronem column (a 500 mg and a 1 g column are different doses). Read-only and fully derived.
router.get('/meropenem-order', requireAuth, async (request, response) => {
  const location = readLocation(request.query, request.session.user)
  if (location.status) return response.status(location.status).json({ message: location.message })
  const { floor, wardName, chartDate } = location
  const chartId = await resolveChartId(floor, wardName, chartDate, 'main')
  if (!chartId) return response.json({ order: { items: [] } })
  const rows = await query(
    `SELECT cp.patient_name AS name, cp.patient_id, COALESCE(m.name, cc.custom_name) AS medicine, cq.quantity
     FROM chart_patients cp
     JOIN chart_quantities cq ON cq.chart_id = cp.chart_id AND cq.row_number = cp.row_number
     JOIN chart_columns cc ON cc.chart_id = cp.chart_id AND cc.column_number = cq.column_number
     LEFT JOIN medicines m ON m.id = cc.medicine_id
     WHERE cp.chart_id = $1 AND cq.quantity > 0 AND COALESCE(m.name, cc.custom_name) ~* $2
       AND (btrim(cp.patient_name) <> '' OR cp.patient_id <> '')
     ORDER BY cp.row_number, cc.column_number`,
    [chartId, MEROPENEM_SQL_PATTERN],
  )
  // The course day (D1, D2 …) is the follow-up form's own number for that date, so an edited first
  // day and the forgiven-gap rules carry over; matched by ID, else by name.
  const form = buildMeropenemForm({ ...(await loadCourseRows(location, { pattern: MEROPENEM_SQL_PATTERN })), overrides: await loadOverrides('meropenem') })
  const dayOf = (row) => (form.patients.find((patient) => (row.patient_id ? patient.patientId === row.patient_id : patient.name === row.name)) || {}).days?.[chartDate] ?? null
  response.json({ order: { items: rows.rows.map((row) => ({ day: dayOf(row), name: row.name, patientId: row.patient_id, dose: doseText(row.medicine, row.quantity), strengthMg: strengthMg(row.medicine), count: row.quantity })) } })
})

// The saved-chart rows a course form is built from (see ../meropenem.js), for every medicine
// matching `pattern` (a regex) or named in `names`. Cells are read hospital-wide so a patient transferred in keeps counting
// from the ward they came from.
// Every course query covers the whole window (month start minus LOOKBACK_DAYS), hospital-wide: tens
// of thousands of rows for the antibiotics. Only today's charts change during the working day, so the
// days before today are kept and today onward is read on every open. The kept rows are cleared when a
// chart dated before today is saved, on a purge, and when a medicine is renamed or deleted
// (clearCourseRows); the 6-hour TTL only covers writes made outside the app (after a manual restore,
// restart the service). Each query is tagged (/* course: … */) so the traffic table shows it apart.
// Two caches: one for windows that end yesterday (today's forms: room for every ward's part) and a
// small one for a past date's window, so browsing old dates can neither evict nor bloat today's.
// ponytail: per-process memory, ~290 B a row. Measured at 24 wards x 96 days (the 60-day window; now ≤66 days, so less): ~48 MB for today's set,
// ~35 MB per past date browsed, so the past cache holds 6 entries (12 grew the heap to ~155 MB on a
// 512 MB instance; 6 holds ~105 MB). Raise it only with the memory to match; a restart empties both.
const keepFor = (max) => memoizeByKey((load, from, to) => load(from, to), { ttlMs: 6 * 3600_000, max })
const liveHistory = keepFor(60)
const pastHistory = keepFor(6)
// `why` only labels the log line: a cold load a few minutes after a clear is explained by it, one
// with no clear before it is the 6-hour expiry or a restart.
// Whether renaming a medicine from `before` to `after` changes the kept rows: a different name, and either one read into them —
// an antibiotic (read by name) or a drug a request form follows (read by its pattern: Meropenem, Tigecycline, Colistin, IVIG,
// albumin; a rename can move a name into or out of a pattern) — then the rows must go.
const keptPatterns = Object.values(DRUG_REQUESTS).map(({ sqlPattern }) => new RegExp(sqlPattern, 'i'))
export const renameTouchesCourses = (before, after) => before !== after
  && [before, after].some((name) => Boolean(antibioticOf(name)) || keptPatterns.some((pattern) => pattern.test(name)))
export const clearCourseRows = (why = 'unspecified') => { console.log(`course cache: cleared (${why})`); wardsById = new Map(); liveHistory.clear(); pastHistory.clear() }
// Ward text (floor, name) is sent once from here, not on every row of a 36-66 day read. Wards are
// only ever inserted (never renamed or deleted), so an id seen once keeps its text; an unknown id
// reloads the whole small table. Emptied with the course rows: a restore or reset can renumber wards.
let wardsById = new Map()
const knowWards = async (rowLists) => {
  if (!rowLists.every((rows) => rows.every((row) => wardsById.has(String(row.ward_id))))) {
    wardsById = new Map((await query('/* course: wards */ SELECT id, floor_number, name FROM wards')).rows.map((ward) => [String(ward.id), ward]))
  }
  return wardsById
}
// Module-level so a cached loader holds only its own arguments, not the request's.
const logged = (tag, load) => (...range) => { console.log(`course cache: cold ${tag} ${range.join('..')}`); return load(...range) }
const dayBefore = (iso) => new Date(Date.parse(`${iso}T00:00:00Z`) - 86400000).toISOString().slice(0, 10)
// [from, to] split at today: kept is the days before it, fresh the rest; either may be null.
const splitWindow = (from, to, today) => {
  const keptTo = to < today ? to : dayBefore(today)
  return { kept: from <= keptTo ? [from, keptTo] : null, fresh: to >= today ? [from > today ? from : today, to] : null }
}
const readRows = (range, load) => (range ? load(...range).then((result) => result.rows) : [])

// The loaders are built out here so a cached one holds only its own arguments, not the request's.
const cellsLoader = (pattern, names) => (start, end) => query(
  `/* course: cells */ SELECT dc.chart_date::text AS date, dc.ward_id, dc.slot = 'extra' AS extra, cp.patient_name AS name, cp.patient_id,
          COALESCE(m.name, cc.custom_name) AS medicine, cq.quantity
   FROM daily_charts dc
   JOIN chart_patients cp ON cp.chart_id = dc.id
   JOIN chart_quantities cq ON cq.chart_id = dc.id AND cq.row_number = cp.row_number
   JOIN chart_columns cc ON cc.chart_id = dc.id AND cc.column_number = cq.column_number
   LEFT JOIN medicines m ON m.id = cc.medicine_id
   WHERE dc.chart_date BETWEEN $1::date AND $2::date
     AND cq.quantity > 0 AND ${pattern ? 'COALESCE(m.name, cc.custom_name) ~* $3' : 'COALESCE(m.name, cc.custom_name) = ANY($3::text[])'}
     AND (btrim(cp.patient_name) <> '' OR cp.patient_id <> '')
   ORDER BY dc.chart_date, cp.row_number`,
  [start, end, pattern || names],
)
const presenceSql = (who) => `/* course: presence */ SELECT dc.chart_date::text AS date, dc.ward_id, cp.patient_name AS name, cp.patient_id
  FROM daily_charts dc
  JOIN wards w ON w.id = dc.ward_id
  JOIN chart_patients cp ON cp.chart_id = dc.id
  WHERE dc.chart_date BETWEEN $1::date AND $2::date
    AND (btrim(cp.patient_name) <> '' OR cp.patient_id <> '')
    AND ${who}`
const ON_WARD = '(w.floor_number IS NOT DISTINCT FROM $3 AND w.name = $4)'
const BY_ID = 'cp.patient_id = ANY($3::text[])'
const BY_ID_OR_NAME = "(cp.patient_id = ANY($3::text[]) OR regexp_replace(btrim(cp.patient_name), '\\s+', ' ', 'g') = ANY($4::text[]))"
const wardPresenceLoader = (floor, wardName) => (start, end) => query(presenceSql(ON_WARD), [start, end, floor, wardName])
const wardPresenceKey = (floor, wardName) => `presence-ward|${floor ?? ''}|${wardName}`
// A kept part of the window: read once per [from, to] into `history`; nothing when no day of the window is kept.
const keepIn = (history, kept) => (key, load) => (kept ? history.get(`${key}|${kept[0]}|${kept[1]}`, logged(key.split('|')[0], load), ...kept).then((result) => result.rows) : [])
const matchedPresenceLoader = (allWards, ids, names) => (start, end) => query(presenceSql(allWards ? BY_ID_OR_NAME : BY_ID), allWards ? [start, end, ids, names] : [start, end, ids])
const loadCharted = (start, end) => query(
  `/* course: charted */ SELECT DISTINCT dc.chart_date::text AS date, dc.ward_id
   FROM daily_charts dc
   WHERE dc.chart_date BETWEEN $1::date AND $2::date
     AND EXISTS (SELECT 1 FROM chart_patients cp WHERE cp.chart_id = dc.id AND (cp.patient_name <> '' OR cp.patient_id <> ''))`,
  [start, end],
)
const sortedSet = (values) => [...new Set(values.filter(Boolean))].sort()
// The kept cells' IDs, worked out once per kept array (the same array until the cache is cleared or expires), not on every form:
// collecting and sorting them again each time was a seventh of a form's CPU, on a server with a tenth of a core.
const keptIdsOf = new WeakMap()

// `keepIds`: IDs to follow from other wards although this ward's rows do not carry them (yet) — the
// patient a «does this need a form?» check asks about, who may have just arrived.
export const loadCourseRows = async ({ floor, wardName, chartDate }, { pattern, names, allWards = false, keepIds = [] }) => {
  const from = windowStart(chartDate)
  const today = todayInBaghdad()
  const { kept, fresh } = splitWindow(from, chartDate, today)
  const keep = keepIn(kept?.[1] === dayBefore(today) ? liveHistory : pastHistory, kept)
  const loadCells = cellsLoader(pattern, names)
  // Kept days come before fresh ones, so the cells stay in date order.
  const [keptCells, freshCells] = await Promise.all([keep(`cells|${pattern ? `p${pattern}` : [...names].sort().join('\u0001')}`, loadCells), readRows(fresh, loadCells)])
  const cellRows = [...keptCells, ...freshCells]
  const idsOf = (rows) => sortedSet(rows.map((row) => row.patient_id))
  const namesOf = (rows) => sortedSet(rows.map((row) => String(row.name).trim().replace(/\s+/g, ' ')))
  let keptIds = keptIdsOf.get(keptCells)
  if (!keptIds) { keptIds = idsOf(keptCells); keptIdsOf.set(keptCells, keptIds) }
  const ids = sortedSet([...keptIds, ...freshCells.map((row) => row.patient_id)])
  // allWards (the hospital-wide long-course list): presence is every row carrying a seen ID or a
  // seen name, on any ward, instead of one ward's whole chart.
  const cellNames = allWards ? namesOf(cellRows) : []

  // Who is on a chart each day: everyone on this ward, plus anyone anywhere carrying an ID that had
  // the drug — "still here without it?" and "turned up on another ward?". The kept days come in
  // parts: this ward's own rows (per ward), the rows of everyone who had the drug before today
  // (shared by every ward's form), and, uncached, the earlier rows of anyone who first had it today
  // (a handful). A row can arrive twice (on this ward and carrying a matched ID); the form collects
  // presence into sets and picks a name's ID by date, so neither the repeat nor the order matters.
  const keptNames = allWards ? namesOf(keptCells) : []
  const keptIdSet = new Set(keptIds)
  const keptNameSet = new Set(keptNames)
  const newIds = ids.filter((id) => !keptIdSet.has(id))
  const newNames = allWards ? cellNames.filter((name) => !keptNameSet.has(name)) : []
  const anyone = (idList, nameList) => idList.length > 0 || nameList.length > 0
  const [wardPart, matchedPart, newcomerPart, freshPresence, keptDays, freshDays] = await Promise.all([
    allWards ? [] : keep(wardPresenceKey(floor, wardName), wardPresenceLoader(floor, wardName)),
    anyone(keptIds, keptNames) ? keep(`presence-${allWards ? 'all' : 'ids'}|${keptIds.join(',')}|${keptNames.join('\u0001')}`, matchedPresenceLoader(allWards, keptIds, keptNames)) : [],
    anyone(newIds, newNames) ? readRows(kept, matchedPresenceLoader(allWards, newIds, newNames)) : [],
    readRows(fresh, (start, end) => query(
      presenceSql(allWards ? BY_ID_OR_NAME : `(${ON_WARD} OR cp.patient_id = ANY($5::text[]))`),
      allWards ? [start, end, ids, cellNames] : [start, end, floor, wardName, ids],
    )),
    // The days each ward has a chart at all — a day with no chart (Friday) never ends a course.
    // A patient typed by number alone counts, as in the presence rows above.
    keep('charted', loadCharted),
    readRows(fresh, loadCharted),
  ])
  const presenceRows = [...wardPart, ...matchedPart, ...newcomerPart, ...freshPresence]
  const chartedRows = [...keptDays, ...freshDays]
  const wards = await knowWards([cellRows, presenceRows, chartedRows])
  // (A ward id the table no longer has — only after a manual restore — leaves the row unplaced instead of failing every form.)
  const placed = (row) => { const ward = wards.get(String(row.ward_id)); return { date: row.date, floor: ward?.floor_number ?? null, ward: ward?.name ?? '' } }
  const toRow = (row) => ({ ...placed(row), name: row.name, patientId: row.patient_id })
  // One ward's form only walks the patients that can change its rows: those charted on this ward, and
  // anyone carrying an ID this ward has had (a transfer keeps counting from the ward they came from).
  // The rest of the hospital's rows — most of the ~200k a cold window holds — would only be walked
  // and thrown away: it was the seconds a follow-up form took to open. The answer is unchanged.
  let keepCell = () => true
  let keepPresence = keepCell
  if (!allWards) {
    let thisWard = null
    wards.forEach((ward, id) => { if ((ward.floor_number ?? null) === (floor ?? null) && ward.name === wardName) thisWard = id })
    if (thisWard !== null) {
      const onWard = (row) => String(row.ward_id) === thisWard
      const ids = new Set([...keepIds, ...[...cellRows, ...presenceRows].filter(onWard).map((row) => row.patient_id)].filter(Boolean))
      keepCell = (row) => onWard(row) || (row.patient_id && ids.has(row.patient_id))
      keepPresence = keepCell
    }
  }
  return {
    date: chartDate, floor, ward: wardName,
    // `extra`: the dose is on الجارت الإضافي (a boolean, not the slot's text: the kept windows hold ~200k of these rows). The course
    // rules count both charts; «استمارة صرف المضادات» lists the main chart's patients.
    cells: cellRows.filter(keepCell).map((row) => ({ ...toRow(row), extra: row.extra, medicine: row.medicine, quantity: row.quantity })),
    presence: presenceRows.filter(keepPresence).map(toRow),
    charted: chartedRows.map(placed),
  }
}

// Reads today's course window for the whole hospital once at start-up, so the first follow-up form a
// pharmacist opens is not the one that pays for it (a free instance restarts every time it wakes, and
// the kept rows are in memory). Only the parts every ward shares are kept by this; a ward's own rows
// are read when it is opened.
export const warmCourseRows = async () => {
  const started = Date.now()
  const where = { floor: null, wardName: '', chartDate: todayInBaghdad() }
  await Promise.all([
    loadCourseRows(where, { pattern: MEROPENEM_SQL_PATTERN }),
    antibioticNames().then((names) => loadCourseRows(where, { names })),
  ])
  console.log(`course cache: warmed in ${Date.now() - started} ms`)
}

// drug key -> its typed course days, for many drugs in one query (a ward's antibiotics, not one query each).
export const loadOverridesFor = async (drugKeys) => {
  const byDrug = new Map(drugKeys.map((key) => [key, []]))
  if (!drugKeys.length) return byDrug
  const { rows } = await query(
    'SELECT drug_key, patient_key, anchor_date::text AS date, n FROM course_day_overrides WHERE drug_key = ANY($1::text[]) ORDER BY updated_at',
    [drugKeys],
  )
  rows.forEach((row) => byDrug.get(row.drug_key).push({ patientKey: row.patient_key, date: row.date, n: row.n }))
  return byDrug
}
export const loadOverrides = async (drugKey) => (await loadOverridesFor([drugKey])).get(drugKey)

// «استمارة متابعة الميروبينيم»: every patient on Meronem this month on this ward (main and extra
// charts), each day's course number, and whether they are still on it. Read-only and fully derived.
router.get('/meropenem', requireAuth, async (request, response) => {
  const location = readLocation(request.query, request.session.user)
  if (location.status) return response.status(location.status).json({ message: location.message })
  const rows = await loadCourseRows(location, { pattern: MEROPENEM_SQL_PATTERN })
  const form = buildMeropenemFollowUp({ ...rows, overrides: await loadOverrides('meropenem') })
  response.json({ form: { patients: form.patients.map((patient) => ({ ...patient, drugKey: 'meropenem' })) } })
})

// Every name a chart column can carry: the catalogue, plus the names kept on columns whose
// medicine was later deleted from it (custom_name) — otherwise those courses vanished from the forms.
export const antibioticNames = async () => (await query(
  'SELECT name FROM medicines UNION SELECT custom_name FROM chart_columns WHERE custom_name IS NOT NULL',
)).rows.map((row) => row.name).filter(antibioticOf)

// «متابعة المضادات الحيوية»: the same form for every antibiotic and antifungal in ../ddd.js
// (Meropenem included), matched by generic name so brands and misspellings count — one course per
// patient per drug. Read-only and fully derived.
router.get('/antibiotics', requireAuth, async (request, response) => {
  const location = readLocation(request.query, request.session.user)
  if (location.status) return response.status(location.status).json({ message: location.message })
  const names = await antibioticNames()
  const rows = await loadCourseRows(location, { names })
  const byDrug = new Map()
  rows.cells.forEach((cell) => {
    const drug = antibioticOf(cell.medicine)
    if (!byDrug.has(drug.key)) byDrug.set(drug.key, { ...drug, cells: [] })
    byDrug.get(drug.key).cells.push(cell)
  })
  const overridesByDrug = await loadOverridesFor([...byDrug.keys()])
  const drugs = [...byDrug.values()]
    .map((drug) => ({ key: drug.key, label: drug.label, patients: buildMeropenemForm({ ...rows, cells: drug.cells, perDay: drug.perDay, overrides: overridesByDrug.get(drug.key) }).patients.map((patient) => ({ ...patient, drugKey: drug.key })) }))
    .filter((drug) => drug.patients.length)
    .sort((a, b) => a.label.localeCompare(b.label))
  response.json({ drugs })
})

// Patients on an antibiotic for more than LONG_COURSE_DAYS days as of `date`, hospital-wide, for the
// floor list's manager card. Each ward's form is built exactly as «متابعة المضادات الحيوية» builds
// it, so the day numbers (forgiven gaps, typed course days) always agree with that screen.
const LONG_COURSE_DAYS = 14
// Kept for 15 minutes per date, one shared copy (and one in-flight read) for every device. The card
// re-asked this ~90-day, ~15k-row read on every open of the floors/ward lists, which was most of
// the Neon network transfer. A course crossing the threshold only changes with the date or a chart
// edit, so a new name on the card can lag by up to 15 minutes.
// ponytail: per-process memory, so a restart empties it.
const LONG_COURSE_TTL_MS = 15 * 60_000
const longCourseCache = memoizeByKey((date) => computeLongCourses(date), { ttlMs: LONG_COURSE_TTL_MS, max: RECENT_DAYS + 3 })
export const clearLongCourses = () => longCourseCache.clear()
// Hospital-wide, computed once per date; a floor request is filtered from the same result.
export const longCourses = (date) => longCourseCache.get(date, date)
const computeLongCourses = async (date) => {
  const names = await antibioticNames()
  const rows = await loadCourseRows({ floor: null, wardName: '', chartDate: date }, { names, allWards: true })
  const byDrug = new Map()
  rows.cells.forEach((cell) => {
    const drug = antibioticOf(cell.medicine)
    if (!byDrug.has(drug.key)) byDrug.set(drug.key, { ...drug, cells: [] })
    byDrug.get(drug.key).cells.push(cell)
  })
  const first = monthStart(date)
  const patients = []
  const overridesByDrug = await loadOverridesFor([...byDrug.keys()])
  for (const drug of byDrug.values()) {
    const overrides = overridesByDrug.get(drug.key)
    const wards = new Map()
    drug.cells.filter((cell) => cell.date >= first).forEach((cell) => {
      const key = `${cell.floor ?? ''}|${cell.ward}`
      if (!wards.has(key)) wards.set(key, { floor: cell.floor, ward: cell.ward, ids: new Set() })
      if (cell.patientId) wards.get(key).ids.add(cell.patientId)
    })
    wards.forEach(({ floor, ward, ids }) => {
      // Only what can change this ward's patients: rows on this ward, or carrying one of their IDs
      // (a transfer). Building from the whole hospital for every ward and drug took ~40 s.
      const mine = (row) => (row.floor === floor && row.ward === ward) || (row.patientId && ids.has(row.patientId))
      buildMeropenemForm({ ...rows, floor, ward, cells: drug.cells.filter(mine), presence: rows.presence.filter(mine), perDay: drug.perDay, overrides }).patients.forEach((patient) => {
        const day = activeCourseDay(patient)
        if (day > LONG_COURSE_DAYS) patients.push({ floor, ward, name: patient.name, patientId: patient.patientId, drugKey: drug.key, drug: drug.label, day })
      })
    })
  }
  patients.sort((a, b) => b.day - a.day || a.name.localeCompare(b.name, 'ar'))
  return { threshold: LONG_COURSE_DAYS, patients }
}
// Managers read the whole hospital; anyone else (and a manager too, from a floor's ward page) reads
// one floor they have access to via ?floor=.
router.get('/antibiotics/long', requireAuth, async (request, response) => {
  const user = request.session.user
  const date = request.query.date
  const floor = request.query.floor ? clampInt(request.query.floor, 2, 10) : null
  if (!isIsoDate(date)) return response.status(400).json({ message: 'التاريخ مطلوب' })
  if (request.query.floor && (floor === null || !ALLOWED_FLOORS.includes(floor))) return response.status(400).json({ message: 'الطابق غير مسموح' })
  if (floor === null ? user.role !== 'admin' && user.role !== 'supervisor' : !canAccessLocation(user, floor, null)) return response.status(403).json({ message: 'لا تملك صلاحية لهذا الطابق' })
  if (isOutsideRecentDays(user, date)) return response.status(403).json({ message: `تُعرض هذه القائمة لآخر ${RECENT_DAYS} أيام فقط`, outOfRange: true })
  const body = await longCourses(date)
  response.json(floor === null ? body : { ...body, patients: body.patients.filter((patient) => patient.floor === floor) })
})

// A typed course day: "on `anchorDate` this patient is D`n`" (the form's first shown day for a
// course); the days after it count on from there. Shared by both forms through the drug key.
router.put('/course-day', requireAuth, async (request, response) => {
  const location = readWritableLocation(request.body, request.session.user)
  if (location.status) return refuse(response, location)
  const patientKey = cleanText(request.body.patientKey, 300).trim()
  const drugKey = cleanText(request.body.drugKey, 60).trim()
  const n = Number(request.body.n)
  if (!patientKey || !drugKey || !isIsoDate(request.body.anchorDate) || !Number.isInteger(n) || n < 1 || n > 365) return response.status(400).json({ message: 'بيانات غير صحيحة' })
  // The override is keyed by patient, not ward, so ward access alone let a pharmacist renumber a
  // course for any patient in the hospital. Outside management, the patient must be on this ward:
  // a name key carries its ward; an ID must appear on this ward's charts in the form's window.
  const user = request.session.user
  if (user.role !== 'admin' && user.role !== 'supervisor') {
    const { floor, wardName, chartDate } = location
    const onWard = patientKey.startsWith('name:')
      ? patientKey.startsWith(`name:${wardKeyOf(floor, wardName)}|`)
      : patientKey.startsWith('id:') && (await query(
        `SELECT 1 FROM chart_patients cp
         JOIN daily_charts dc ON dc.id = cp.chart_id
         JOIN wards w ON w.id = dc.ward_id
         WHERE cp.patient_id = $1 AND w.floor_number IS NOT DISTINCT FROM $2 AND w.name = $3
           AND dc.chart_date BETWEEN $4::date AND $5::date
         LIMIT 1`,
        [patientKey.slice(3), floor, wardName, windowStart(chartDate), chartDate],
      )).rows.length > 0
    if (!onWard) return response.status(403).json({ message: 'المريض ليس في هذه الردهة' })
  }
  await query(
    `INSERT INTO course_day_overrides (patient_key, drug_key, anchor_date, n) VALUES ($1, $2, $3::date, $4)
     ON CONFLICT (patient_key, drug_key, anchor_date) DO UPDATE SET n = EXCLUDED.n, updated_at = NOW()`,
    [patientKey, drugKey, request.body.anchorDate, n],
  )
  response.json({ ok: true })
})

// Patient search for one day: a pharmacist scans their floor's main and extra charts; a manager
// may leave `floor` out to scan the whole unit (every floor and special ward). Digits search the
// ID «رقم الطبلة» by prefix, anything else the name by substring.
router.get('/patients/search', requireAuth, async (request, response) => {
  const user = request.session.user
  const isManager = user.role === 'admin' || user.role === 'supervisor'
  const floor = request.query.floor ? clampInt(request.query.floor, 2, 10) : null
  const date = request.query.date
  const q = cleanText(request.query.q, 60).trim()
  if (request.query.floor && (floor === null || !ALLOWED_FLOORS.includes(floor))) return response.status(400).json({ message: 'الطابق غير مسموح' })
  if (!isIsoDate(date)) return response.status(400).json({ message: 'التاريخ مطلوب' })
  if (floor === null ? !isManager : !canAccessLocation(user, floor, null)) return response.status(403).json({ message: 'لا تملك صلاحية لهذا الطابق' })
  if (q.length < 2) return response.json({ patients: [] })
  const byId = /^\d+$/.test(q)
  // A name is matched with its spellings folded (name-fold.js): «احمد» finds «أحمد», a doubled space does not hide it.
  const pattern = byId ? `${q}%` : `%${foldName(q).replace(/[\\%_]/g, '\\$&')}%`
  const result = await query(
    `SELECT w.floor_number AS floor, w.name AS ward, dc.slot, cp.row_number, cp.patient_name AS name, cp.patient_id,
            COALESCE(json_agg(json_build_object('name', COALESCE(m.name, cc.custom_name), 'quantity', cq.quantity) ORDER BY cc.column_number)
              FILTER (WHERE cq.quantity > 0 AND COALESCE(m.name, cc.custom_name) <> ''), '[]') AS medicines
     FROM daily_charts dc
     JOIN wards w ON w.id = dc.ward_id
     JOIN chart_patients cp ON cp.chart_id = dc.id
     LEFT JOIN chart_quantities cq ON cq.chart_id = dc.id AND cq.row_number = cp.row_number
     LEFT JOIN chart_columns cc ON cc.chart_id = dc.id AND cc.column_number = cq.column_number
     LEFT JOIN medicines m ON m.id = cc.medicine_id
     WHERE dc.chart_date = $1::date
       AND ($2::int IS NULL OR w.floor_number = $2)
       AND ${byId ? 'cp.patient_id LIKE $3' : `${foldedSql('cp.patient_name')} LIKE $3`}
     GROUP BY w.floor_number, w.name, dc.slot, cp.row_number, cp.patient_name, cp.patient_id
     ORDER BY w.floor_number NULLS LAST, w.name, dc.slot = 'extra', cp.row_number
     LIMIT 30`,
    [date, floor, pattern],
  )
  response.json({ patients: result.rows.map((row) => ({
    floor: row.floor, ward: row.ward, slot: row.slot, rowNumber: row.row_number,
    name: row.name, patientId: row.patient_id, medicines: row.medicines,
  })) })
})

// One patient, day by day (managers only, like the all-dates search it opens from): for each charted
// date the ward(s) and every medicine with its quantity, newest first. Matched by ID, else by exact
// name. A day with no chart is simply absent — the client marks the gap so a Friday (no chart; Thursday
// holds its doses) never reads as a discharge.
const TIMELINE_DAYS = 120
router.get('/patients/timeline', requireAuth, async (request, response) => {
  const user = request.session.user
  if (user.role !== 'admin' && user.role !== 'supervisor') return response.status(403).json({ message: 'للمسؤولين فقط' })
  const patientId = String(request.query.id ?? '').replace(/\D/g, '').slice(0, 20)
  const name = cleanText(request.query.name, 200).trim()
  if (!patientId && !name) return response.status(400).json({ message: 'رقم الطبلة أو الاسم مطلوب' })
  const result = await query(
    `SELECT dc.chart_date::text AS date, w.floor_number AS floor, w.name AS ward, dc.slot,
            COALESCE(m.name, cc.custom_name) AS medicine, cq.quantity
     FROM chart_patients cp
     JOIN daily_charts dc ON dc.id = cp.chart_id
     JOIN wards w ON w.id = dc.ward_id
     LEFT JOIN chart_quantities cq ON cq.chart_id = dc.id AND cq.row_number = cp.row_number AND cq.quantity > 0
     LEFT JOIN chart_columns cc ON cc.chart_id = dc.id AND cc.column_number = cq.column_number
     LEFT JOIN medicines m ON m.id = cc.medicine_id
     WHERE ${patientId ? 'cp.patient_id = $1' : "btrim(cp.patient_name) = $1"}
     ORDER BY dc.chart_date DESC, w.floor_number NULLS LAST, w.name, dc.slot = 'extra', cc.column_number`,
    [patientId || name],
  )
  const days = []
  for (const row of result.rows) {
    let day = days[days.length - 1]
    if (!day || day.date !== row.date) {
      if (days.length === TIMELINE_DAYS) return response.json({ days, truncated: true })
      day = { date: row.date, entries: [] }
      days.push(day)
    }
    let entry = day.entries.find((item) => item.floor === row.floor && item.ward === row.ward && item.slot === row.slot)
    if (!entry) { entry = { floor: row.floor, ward: row.ward, slot: row.slot, medicines: [] }; day.entries.push(entry) }
    if (row.medicine && row.quantity) entry.medicines.push({ name: row.medicine, quantity: row.quantity })
  }
  response.json({ days, truncated: false })
})

// Patient search across every saved date — managers only, from the floor list's «كل التواريخ».
// One row per patient (by ID, else by name) with each ward stay's first and last charted date, so
// an old patient is found without knowing the day. Read-only; most recently seen first.
const HISTORY_LIMIT = 30
router.get('/patients/history', requireAuth, async (request, response) => {
  const user = request.session.user
  if (user.role !== 'admin' && user.role !== 'supervisor') return response.status(403).json({ message: 'للمسؤولين فقط' })
  const q = cleanText(request.query.q, 60).trim()
  const byId = /^\d+$/.test(q)
  // A name needs 3 characters: `%ab%` matches a large share of every chart ever saved. The 30
  // patients are picked in SQL (most recently seen first), so Neon never sends more than their
  // stays and medicines to the app, however common the term.
  if (q.length < (byId ? 2 : 3)) return response.json({ patients: [] })
  const pattern = byId ? `${q}%` : `%${foldName(q).replace(/[\\%_]/g, '\\$&')}%`
  const result = await query(
    `WITH hits AS (
       SELECT CASE WHEN cp.patient_id <> '' THEN 'id:' || cp.patient_id ELSE 'name:' || btrim(cp.patient_name) END AS key,
              cp.patient_name, cp.patient_id, w.floor_number AS floor, w.name AS ward, dc.slot, dc.chart_date
       FROM chart_patients cp
       JOIN daily_charts dc ON dc.id = cp.chart_id
       JOIN wards w ON w.id = dc.ward_id
       WHERE ${byId ? 'cp.patient_id LIKE $1' : `${foldedSql('cp.patient_name')} LIKE $1 AND btrim(cp.patient_name) <> ''`}
     ), top AS (
       SELECT key FROM hits GROUP BY key ORDER BY max(chart_date) DESC, key LIMIT ${HISTORY_LIMIT}
     )
     SELECT key, (array_agg(patient_name ORDER BY chart_date DESC))[1] AS name, max(patient_id) AS patient_id,
            floor, ward, slot,
            min(chart_date)::text AS first, max(chart_date)::text AS last, count(DISTINCT chart_date)::int AS days
     FROM hits WHERE key IN (SELECT key FROM top)
     GROUP BY key, floor, ward, slot`,
    [pattern],
  )
  const keys = [...new Set(result.rows.map((row) => row.key))]
  // Treatment per stay: each medicine's total charted quantity and the days it was charted (as
  // charted — Thursday already holds Friday's doses). The SAME match as above (the folded name: «فاطمه» finds «فاطمة»), one row
  // per medicine — matching the raw name against the folded pattern found the patient but none of their medicines.
  const treatment = await query(
    `SELECT CASE WHEN cp.patient_id <> '' THEN 'id:' || cp.patient_id ELSE 'name:' || btrim(cp.patient_name) END AS key,
            w.floor_number AS floor, w.name AS ward, dc.slot, COALESCE(m.name, cc.custom_name) AS medicine,
            sum(cq.quantity)::int AS quantity, count(DISTINCT dc.chart_date)::int AS days
     FROM chart_patients cp
     JOIN daily_charts dc ON dc.id = cp.chart_id
     JOIN wards w ON w.id = dc.ward_id
     JOIN chart_quantities cq ON cq.chart_id = dc.id AND cq.row_number = cp.row_number AND cq.quantity > 0
     JOIN chart_columns cc ON cc.chart_id = dc.id AND cc.column_number = cq.column_number
     LEFT JOIN medicines m ON m.id = cc.medicine_id
     WHERE ${byId ? 'cp.patient_id LIKE $1' : `${foldedSql('cp.patient_name')} LIKE $1 AND btrim(cp.patient_name) <> ''`}
       AND COALESCE(m.name, cc.custom_name, '') <> ''
       AND (CASE WHEN cp.patient_id <> '' THEN 'id:' || cp.patient_id ELSE 'name:' || btrim(cp.patient_name) END) = ANY($2::text[])
     GROUP BY 1, 2, 3, 4, 5
     ORDER BY 6 DESC, 5`,
    [pattern, keys],
  )
  const medicinesOf = new Map()
  treatment.rows.forEach((row) => {
    const stayKey = `${row.key}|${row.floor}|${row.ward}|${row.slot}`
    medicinesOf.set(stayKey, [...(medicinesOf.get(stayKey) || []), { name: row.medicine, quantity: row.quantity, days: row.days }])
  })
  const patients = new Map()
  result.rows.forEach((row) => {
    const patient = patients.get(row.key) || { name: '', patientId: row.patient_id, first: row.first, last: '', days: 0, stays: [] }
    if (row.last > patient.last) { patient.last = row.last; patient.name = row.name.trim() }
    if (row.first < patient.first) patient.first = row.first
    patient.days += row.days // a day on two wards counts twice — rare (a transfer day)
    patient.stays.push({ floor: row.floor, ward: row.ward, slot: row.slot, first: row.first, last: row.last, days: row.days,
      medicines: medicinesOf.get(`${row.key}|${row.floor}|${row.ward}|${row.slot}`) || [] })
    patients.set(row.key, patient)
  })
  response.json({ patients: [...patients.values()]
    .map((patient) => ({ ...patient, stays: patient.stays.sort((a, b) => b.last.localeCompare(a.last)) }))
    .sort((a, b) => b.last.localeCompare(a.last))
    .slice(0, HISTORY_LIMIT) })
})

export { resolveChartId }
export default router
