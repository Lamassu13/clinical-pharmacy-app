import hospitalLogo from '../assets/hospital-logo.png'
import { isoDate } from '../helpers.js'

// «استمارة متابعة الميروبينيم» — read-only, built by GET /api/meropenem from the ward's charts:
// every patient on Meronem in the chosen date's month, their dose, whether they are still on it,
// and one column per day they were, holding the course day (D1, D2 …; «D4؟» marks a day the
// chart skipped it but it carried on). Patients still on it fill the form; a course that ended in the
// last ENDED_KEEP_DAYS stays below it, folded, and is not printed. Same frame as the requisition (OrderScreen).
// The API adds last month's ended courses on the 1st–5th (buildMeropenemFollowUp, server/meropenem.js).
const dayMonth = (iso) => `${Number(iso.slice(8, 10))}/${Number(iso.slice(5, 7))}`
const ENDED_KEEP_DAYS = 5 // as ENDED_KEEP_DAYS in server/meropenem.js
// A course's first day on this form: the day before it does not hold the number before it (the month's first shown
// day, or a new course after a stop). Typing a number there renumbers that course only.
const dayBefore = (iso) => isoDate(new Date(`${iso}T12:00:00`).getTime() - 86400000)
const startsCourse = (patient, iso) => patient.days[dayBefore(iso)] !== patient.days[iso] - 1
const lastDay = (patient) => Object.keys(patient.days).sort().pop() || ''
const statusText = (status) => ({
  active: 'مستمر',
  stopped: 'أُوقف الميروبينيم',
  left: 'غادر الردهة',
  transferred: `نُقل إلى ${status.to || 'ردهة أخرى'}`,
}[status.kind] || '')

export default function MeropenemScreen({ header, footer, wardLabel, today, onBack, selectedDate, onChangeDate, loading, data, loadError, onPrint, onEditDay }) {
  const all = data?.patients || []
  const patients = all.filter((patient) => patient.status.kind === 'active')
  const keepFrom = isoDate(new Date(`${selectedDate}T12:00:00`).getTime() - ENDED_KEEP_DAYS * 86400000)
  const ended = all.filter((patient) => patient.status.kind !== 'active' && lastDay(patient) >= keepFrom)
  const firstOfMonth = `${selectedDate.slice(0, 8)}01`

  // Only the days some listed patient was on it — patients left out leave no empty columns behind.
  const table = (rows) => {
    const dates = [...new Set(rows.flatMap((patient) => Object.keys(patient.days)))].sort()
    return <div className="order-table-scroll">
      <table className="pill-table meropenem-table">
        <thead><tr>
          <th scope="col">إسم المريض</th><th scope="col">رقم الطبلة</th><th scope="col">الجرعة</th><th scope="col">الحالة</th>
          {dates.map((iso) => <th scope="col" key={iso} className="meropenem-day">{dayMonth(iso)}</th>)}
        </tr></thead>
        <tbody>{rows.map((patient) => <tr key={`${patient.patientId}|${patient.name}`}>
          <td>{patient.name}</td>
          <td className="meropenem-id">{patient.patientId}</td>
          <td className="meropenem-dose" lang="en" dir="ltr">{patient.dose}</td>
          <td className={`meropenem-status meropenem-status--${patient.status.kind}`}>{statusText(patient.status)}</td>
          {dates.map((iso) => {
            const n = patient.days[iso]
            const missed = patient.missed.includes(iso)
            const editable = n && onEditDay && iso >= firstOfMonth && startsCourse(patient, iso)
            return <td key={iso} className={`meropenem-day${missed ? ' meropenem-day--missed' : ''}`} title={missed ? 'غير مسجّل في الجارت هذا اليوم — تحقّق منه' : undefined}>{editable
              ? <label className="meropenem-day-edit" title="يمكن تعديل أول يوم في الكورس — الأيام التالية تتبعه">D<input type="number" min="1" max="365" inputMode="numeric" defaultValue={n} key={`${iso}|${n}`} onBlur={(event) => { const next = Number(event.target.value); if (Number.isInteger(next) && next >= 1 && next <= 365 && next !== n) onEditDay(patient, iso, next); else event.target.value = n }} onKeyDown={(event) => { if (event.key === 'Enter') event.target.blur() }} /></label>
              : n ? `D${n}${missed ? '؟' : ''}` : ''}</td>
          })}
        </tr>)}</tbody>
      </table>
    </div>
  }

  return <main className="app-shell">
    {header}

    <section className="order-page meropenem-page">
      <div className="chart-toolbar order-toolbar">
        <button className="back-button" onClick={onBack}>→ العودة للردهات</button>
        <div><p className="modal-kicker">استمارة متابعة الميروبينيم</p><h1 dir="ltr">Meropenem follow up : <bdi>{wardLabel}</bdi></h1></div>
        <div className="toolbar-actions">
          <label className="pills-date">التاريخ <input type="date" value={selectedDate} onChange={(event) => onChangeDate(event.target.value)} /></label>
          <button className="primary-button compact" disabled={!patients.length} onClick={onPrint}>طباعة</button>
        </div>
      </div>

      <div className="order-print-head">
        <img className="hospital-logo" width="40" height="40" src={hospitalLogo} alt="" />
        <div>
          <strong>مستشفى بغداد التعليمي — وحدة الصيدلة السريرية</strong>
          <span dir="ltr">Meropenem follow up : <bdi>{wardLabel}</bdi> — {today}</span>
        </div>
      </div>

      {loading ? <div className="empty-state"><span className="spinner" /><span>جارٍ تحميل الاستمارة…</span></div>
        : loadError ? <div className="empty-state"><strong>تعذّر تحميل الاستمارة</strong><span>حدّث الصفحة وحاول مجددًا.</span></div>
        : !all.length ? <div className="empty-state"><strong>لا يوجد مرضى على الميروبينيم هذا الشهر</strong><span>تُملأ الاستمارة تلقائيًا من الجارت عند إضافة Meronem لأي مريض.</span></div>
        : <>
            {patients.length ? table(patients) : <div className="empty-state"><strong>لا يوجد مريض على الميروبينيم حاليًا</strong><span>{ended.length ? 'المنتهية خلال آخر ' + ENDED_KEEP_DAYS + ' أيام مطوية أدناه، ولا تُطبع.' : 'تُعرض في الاستمارة الحالات المستمرة فقط.'}</span></div>}
            {ended.length > 0 && <details className="location-grid-done meropenem-ended">
              <summary>انتهى علاجهم خلال آخر {ENDED_KEEP_DAYS} أيام ({ended.length})</summary>
              {table(ended)}
            </details>}
          </>}
    </section>
    {footer}
  </main>
}
