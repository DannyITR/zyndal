import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SUBJECTS, getSubject } from '../../../lib/questions'
import { todayStr, addDaysStr, formatLongDate } from '../../../lib/streak'
import { validateUploadFile } from '../../../lib/imageUtils'
// import { MAX_UPLOAD_PAGES } from '../../../lib/uploads' — page cap removed, see src/lib/uploads.js
import { processUploadedDocument, ensurePracticeQuestions } from '../../../lib/ai'
import { saveUpload, saveSharedUpload, addPagesToUpload, getUploadDetail } from '../../../lib/storage'
import { getErrorMessage } from '../../../lib/errors'
import TopBar from '../../shared/TopBar'

const TYPE_LABEL = { test: 'Test', study_material: 'Study Material' }

// How far back the "which day are these notes for?" dropdown reaches —
// catching up on a missed day is the point of the feature, not browsing a
// whole semester's history, so this is deliberately short.
const SHARE_DAY_OPTIONS_COUNT = 14

function buildRecentDayOptions(today, count) {
  const options = []
  for (let i = 0; i < count; i++) {
    const date = addDaysStr(today, -i)
    options.push({ value: date, label: formatLongDate(date) })
  }
  return options
}

// A shared upload is always Study Material (the student picked that, and
// the share option never appears for a Test), but the AI's document_type
// is its own guess and calls a review sheet with questions on it "test",
// which save-shared-upload.js won't accept. Keep the AI's more specific
// study-material type when it has one, else worksheet.
const SHAREABLE_DOCUMENT_TYPES = ['worksheet', 'textbook', 'notes']
function sharedDocumentType(aiType) {
  return SHAREABLE_DOCUMENT_TYPES.includes(aiType) ? aiType : 'worksheet'
}

// existingUpload: when set, this screen is in "Add Pages" mode — no subject
// / topic / grade fields (those already exist on the upload), just capture
// more pages and merge their extracted questions into the same upload.
//
// classContext: { classType, classId, className } when this screen was
// opened from a Class Card — either an unclaimed group or a teacher-claimed
// class (see StudentFlow.jsx) — else null. Only ever offers the "share with
// class" checkbox for Study Material — never a graded Test, which would
// leak one student's grade to the whole class — see save-shared-upload.js's
// own comment on this same restriction, enforced there again server-side.
//
// presetSharedForDate: set only when this screen was reached via the "Upload
// notes" button on a specific day of the Group Notes Calendar (see
// GroupUploadsDayDetailScreen.jsx / StudentFlow.jsx's uploadPresetDate) —
// the student already chose that exact day by tapping it, so sharing is
// locked on and the day is shown read-only instead of asking them to
// re-confirm both via the checkbox+dropdown below. Reaching this screen any
// other way (the plain "Upload" button) leaves presetSharedForDate null and
// falls back to that opt-in checkbox + editable dropdown exactly as before.
export default function UploadCaptureScreen({
  user,
  uploadType,
  lockedSubjectId,
  existingUpload,
  classContext,
  presetSharedForDate,
  onSaved,
  onBack,
  onLogout,
  onLogoClick,
}) {
  const { t } = useTranslation()
  const [pages, setPages] = useState([]) // [{ id, file, previewUrl }]
  const [subjectId, setSubjectId] = useState(lockedSubjectId || 'math')
  const [topic, setTopic] = useState('')
  const [gradeReceived, setGradeReceived] = useState('')
  const [testDate, setTestDate] = useState('')
  const [notes, setNotes] = useState('')
  const [shareWithClass, setShareWithClass] = useState(Boolean(presetSharedForDate))
  const [sharedForDate, setSharedForDate] = useState(presetSharedForDate || todayStr())
  const [processing, setProcessing] = useState(false)
  const [error, setError] = useState('')

  // Set synchronously, unlike `processing`, so a double tap can't start a
  // second (billed) extraction before React re-renders the disabled button.
  const submittingRef = useRef(false)
  // { pagesKey, aiResult, sharedAiResult } from the last successful AI pass
  // over exactly these pages. If the save after it fails, submitting again
  // retries only the save instead of paying to read the same pages twice.
  const extractedRef = useRef(null)

  const cameraInputRef = useRef(null)
  const libraryInputRef = useRef(null)

  // Revoke every page's object URL on unmount.
  useEffect(() => {
    return () => {
      pages.forEach((p) => p.previewUrl && URL.revokeObjectURL(p.previewUrl))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function addFiles(fileList) {
    setError('')
    const incoming = Array.from(fileList)
    // Page cap removed — commented out, not deleted, so it can be re-enabled.
    // const remainingSlots = MAX_UPLOAD_PAGES - pages.length
    const accepted = []
    // let skipped = 0

    for (const file of incoming) {
      // if (accepted.length >= remainingSlots) {
      //   skipped++
      //   continue
      // }
      const validationError = validateUploadFile(file)
      if (validationError) {
        setError(validationError)
        continue
      }
      accepted.push({
        id: `${Date.now()}-${Math.random()}`,
        file,
        previewUrl: file.type === 'application/pdf' ? null : URL.createObjectURL(file),
      })
    }

    if (accepted.length > 0) setPages((prev) => [...prev, ...accepted])
    // if (skipped > 0) setError(`Only ${MAX_UPLOAD_PAGES} pages allowed per upload — ${skipped} file${skipped === 1 ? '' : 's'} not added.`)
  }

  function removePage(id) {
    setPages((prev) => {
      const target = prev.find((p) => p.id === id)
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl)
      return prev.filter((p) => p.id !== id)
    })
  }

  const isTest = uploadType === 'test'
  const isAddingPages = Boolean(existingUpload)
  // Only ever offered for a brand-new Study Material upload made from
  // inside a Class Card's page (group or class) — never while adding pages
  // to an existing upload (which may already be shared or private from when
  // it was first created, not something to flip here), and never for a Test.
  const canShareWithClass = Boolean(classContext) && !isTest && !isAddingPages
  const shareDayOptions = canShareWithClass ? buildRecentDayOptions(todayStr(), SHARE_DAY_OPTIONS_COUNT) : []
  const canSubmit =
    pages.length > 0 &&
    !processing &&
    (isAddingPages || (topic.trim() && (!isTest || (gradeReceived !== '' && Number(gradeReceived) >= 0 && Number(gradeReceived) <= 100 && testDate)))) &&
    (!shareWithClass || sharedForDate)

  async function handleSubmit(e) {
    e.preventDefault()
    if (!canSubmit || submittingRef.current) return
    submittingRef.current = true
    setProcessing(true)
    setError('')
    try {
      const files = pages.map((p) => p.file)
      const pagesKey = `${uploadType}:${pages.map((p) => p.id).join('|')}`
      if (extractedRef.current?.pagesKey !== pagesKey) {
        extractedRef.current = { pagesKey, aiResult: await processUploadedDocument({ files, uploadType }) }
      }
      const { aiResult } = extractedRef.current

      if (isAddingPages) {
        await addPagesToUpload({ uploadId: existingUpload.id, questions: aiResult.questions, pagesAdded: files.length })
        const refreshed = await getUploadDetail(existingUpload.id)
        onSaved(refreshed)
      } else if (canShareWithClass && shareWithClass) {
        if (!extractedRef.current.sharedAiResult) {
          extractedRef.current.sharedAiResult = await ensurePracticeQuestions(aiResult, { subjectName: getSubject(subjectId)?.name || subjectId, grade: user.grade })
        }
        const { sharedAiResult } = extractedRef.current
        const saved = await saveSharedUpload({
          classType: classContext.classType,
          classId: classContext.classId,
          sharedForDate,
          subject: subjectId,
          topic: topic.trim(),
          notes: notes.trim() || null,
          aiResult: { ...sharedAiResult, document_type: sharedDocumentType(sharedAiResult.document_type) },
          encodedFiles: aiResult.encodedFiles,
          pagesCount: files.length,
          courseGrade: user.courseGrade,
        })
        onSaved(saved)
      } else {
        const saved = await saveUpload({
          userId: user.id,
          documentType: aiResult.document_type || (isTest ? 'test' : 'worksheet'),
          subject: subjectId,
          topic: topic.trim(),
          gradeReceived: isTest ? Math.round(Number(gradeReceived)) : null,
          testDate: isTest ? testDate : null,
          notes: notes.trim() || null,
          aiResult,
          pagesCount: files.length,
          courseGrade: user.courseGrade,
        })
        onSaved(saved)
      }
    } catch (err) {
      console.error('[Uploads] processing failed:', err)
      setError(getErrorMessage(err, t))
      submittingRef.current = false
      setProcessing(false)
    }
  }

  const canAddMore = true
  // const canAddMore = pages.length < MAX_UPLOAD_PAGES

  return (
    <div className="screen student-screen">
      <TopBar
        title={isAddingPages ? '📄 Add Pages' : `📄 Upload ${TYPE_LABEL[uploadType]}`}
        subtitle={isAddingPages ? `${existingUpload.topic}` : 'Take a photo or choose a file'}
        username={user.username}
        onBack={onBack}
        onLogout={onLogout}
        onLogoClick={onLogoClick}
        subscriptionStatus={user.subscription_status}
        daysRemainingInTrial={user.days_remaining_in_trial}
      />

      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="upload-hidden-input"
        onChange={(e) => {
          if (e.target.files.length) addFiles(e.target.files)
          e.target.value = ''
        }}
      />
      <input
        ref={libraryInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,application/pdf"
        multiple
        className="upload-hidden-input"
        onChange={(e) => {
          if (e.target.files.length) addFiles(e.target.files)
          e.target.value = ''
        }}
      />

      <form className="auth-form" onSubmit={handleSubmit}>
        <p className="upload-pages-counter">
          {pages.length} page{pages.length === 1 ? '' : 's'} selected
          {/* {pages.length}/{MAX_UPLOAD_PAGES} pages selected */}
        </p>

        {pages.length > 0 && (
          <div className="upload-pages-grid">
            {pages.map((page, i) => (
              <div key={page.id} className="upload-page-thumb">
                {page.previewUrl ? (
                  <img src={page.previewUrl} alt={`Page ${i + 1}`} />
                ) : (
                  <div className="upload-page-thumb-file">
                    <span className="upload-preview-file-icon">📄</span>
                    <span className="upload-preview-file-name">{page.file.name}</span>
                  </div>
                )}
                <span className="upload-page-number">{i + 1}</span>
                <button
                  type="button"
                  className="upload-page-remove"
                  disabled={processing}
                  onClick={() => removePage(page.id)}
                  aria-label={`Remove page ${i + 1}`}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}

        {canAddMore && (
          <div className="upload-picker-actions">
            <button type="button" className="btn btn-primary btn-block" disabled={processing} onClick={() => cameraInputRef.current.click()}>
              📷 {pages.length === 0 ? 'Take Photo' : 'Take Another Photo'}
            </button>
            <button type="button" className="btn btn-secondary btn-block" disabled={processing} onClick={() => libraryInputRef.current.click()}>
              🖼️ Choose File{pages.length === 0 ? 's' : ' / Add More'}
            </button>
            <p className="field-hint">JPG, PNG, WEBP, or PDF</p>
            {/* <p className="field-hint">JPG, PNG, WEBP, or PDF — up to {MAX_UPLOAD_PAGES} pages</p> */}
          </div>
        )}

        {!isAddingPages && (
          <>
            <div className="field">
              <label htmlFor="upload-subject">Subject</label>
              {lockedSubjectId ? (
                <p className="field-static">
                  {getSubject(lockedSubjectId)?.icon} {getSubject(lockedSubjectId)?.name}
                </p>
              ) : (
                <select
                  id="upload-subject"
                  value={subjectId}
                  onChange={(e) => setSubjectId(e.target.value)}
                >
                  {SUBJECTS.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.icon} {s.name}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div className="field">
              <label htmlFor="upload-topic">Topic / Chapter</label>
              <input
                id="upload-topic"
                value={topic}
                onChange={(e) => setTopic(e.target.value)}
                placeholder="e.g. Quadratic equations"
              />
            </div>

            {isTest && (
              <>
                <div className="field">
                  <label htmlFor="upload-grade">Grade received (%)</label>
                  <input
                    id="upload-grade"
                    type="number"
                    min="0"
                    max="100"
                    value={gradeReceived}
                    onChange={(e) => setGradeReceived(e.target.value)}
                    placeholder="e.g. 78"
                  />
                </div>
                <div className="field">
                  <label htmlFor="upload-test-date">Test date</label>
                  <input
                    id="upload-test-date"
                    type="date"
                    max={todayStr()}
                    value={testDate}
                    onChange={(e) => setTestDate(e.target.value)}
                  />
                </div>
              </>
            )}

            <div className="field">
              <label htmlFor="upload-notes">Notes (optional)</label>
              <textarea
                id="upload-notes"
                rows={3}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Anything you want to remember about this one"
              />
            </div>

            {canShareWithClass && presetSharedForDate && (
              <div className="field">
                <p className="field-hint">{t('groupUploads.sharingLockedHint', { className: classContext.className, date: formatLongDate(presetSharedForDate) })}</p>
              </div>
            )}

            {canShareWithClass && !presetSharedForDate && (
              <div className="field">
                <label className="checkbox-field">
                  <input type="checkbox" checked={shareWithClass} onChange={(e) => setShareWithClass(e.target.checked)} />
                  <span>{t('groupUploads.shareCheckboxLabel')}</span>
                </label>
                <p className="field-hint">{t('groupUploads.shareCheckboxHint', { className: classContext.className })}</p>

                {shareWithClass && (
                  <div className="field">
                    <label htmlFor="upload-shared-for-date">{t('groupUploads.sharedForDateLabel')}</label>
                    <select id="upload-shared-for-date" value={sharedForDate} onChange={(e) => setSharedForDate(e.target.value)}>
                      {shareDayOptions.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {error && <p className="form-error">{error}</p>}

        <button type="submit" className="btn btn-primary btn-block" disabled={!canSubmit}>
          {processing ? 'Reading your document… (this can take a minute)' : isAddingPages ? 'Add Pages' : 'Save Upload'}
        </button>
      </form>
    </div>
  )
}
