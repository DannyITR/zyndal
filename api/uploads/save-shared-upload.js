import { createStudentHandler } from '../_lib/studentHandler.js'
import { validateCourseGrade } from '../_lib/studentCourses.js'
import { supabase } from '../_lib/auth.js'
import { getForumMembership } from '../_lib/forumAuth.js'
import { screenUploadImages } from '../_lib/uploadSafety.js'
import { awardUploadNotesXp } from '../_lib/db.js'
import { storeSharedNoteFiles, removeSharedNoteFiles, STORABLE_MEDIA_TYPES } from '../_lib/sharedNotesStorage.js'
import { sanitizeString, sanitizeUuid } from '../_lib/sanitize.js'
import { SUBJECTS, LIGHT_ELECTIVE_SUBJECTS } from '../../src/lib/questions.js'
import { isValidTimeZone, DEFAULT_TIMEZONE, todayStr } from '../../src/lib/streak.js'

// Unlike sanitizeSubject (api/_lib/sanitize.js) — used broadly by grades/
// study-plans/practice-sessions, none of which a lighter elective's UI
// ever exposes a button for — this endpoint specifically needs to accept a
// lighter elective's subject too, since Shared Notes Calendar uploads are
// one of the few features that tier DOES get. Kept local rather than
// widening the shared helper, so those other, unrelated endpoints don't
// silently start accepting subjects their own UI never offers.
const SHARABLE_SUBJECT_IDS = new Set([...SUBJECTS, ...LIGHT_ELECTIVE_SUBJECTS].map((s) => s.id))
function sanitizeSharableSubject(value) {
  if (typeof value !== 'string') return null
  const cleaned = value.trim().toLowerCase()
  return SHARABLE_SUBJECT_IDS.has(cleaned) ? cleaned : null
}

// Deliberately NOT premium-gated (see save-upload.js's sibling assertPremium
// call, which this endpoint has no equivalent of) — per explicit product
// direction, no feature added during the current growth phase should gate
// on subscription status, and this is a brand-new endpoint rather than one
// inheriting older gating by accident.
//
// Sharing is offered only for Study Material uploads (worksheets/textbook
// pages/notes), never a graded test — showing a whole group one student's
// test grade would leak private academic performance data that nothing in
// the feature request asked for. document_type is restricted accordingly
// below as the server-side backstop; the client only ever offers the
// "share with group" checkbox when uploadType === 'study_material' in the
// first place (see UploadCaptureScreen.jsx).
const SHAREABLE_DOCUMENT_TYPES = ['worksheet', 'textbook', 'notes']
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
// Upload limits removed (no page cap for any user) — commented out, not
// deleted, so it can be re-enabled. The only remaining ceiling is Vercel's
// ~4.5MB request body, which encodeFilesWithinBudget (src/lib/imageUtils.js)
// handles client-side with its own specific UPLOAD_TOO_LARGE error.
// const MAX_PAGES = 10

function validate(body) {
  const courseGradeError = validateCourseGrade(body)
  if (courseGradeError) return courseGradeError

  const classId = sanitizeUuid(body.class_id)
  if (!classId) return { field: 'class_id', message: 'class_id must be a valid id.' }
  body.class_id = classId

  if (body.class_type !== 'group' && body.class_type !== 'class') {
    return { field: 'class_type', message: "class_type must be 'group' or 'class'." }
  }

  if (typeof body.shared_for_date !== 'string' || !DATE_PATTERN.test(body.shared_for_date)) {
    return { field: 'shared_for_date', message: 'shared_for_date is required and must be a YYYY-MM-DD date.' }
  }

  const subject = sanitizeSharableSubject(body.subject)
  if (!subject) return { field: 'subject', message: 'subject must be a valid subject.' }
  body.subject = subject

  const topic = sanitizeString(body.topic, 100)
  if (!topic) return { field: 'topic', message: 'topic is required and must be 1-100 characters.' }
  body.topic = topic

  // The AI's classification (see documentExtraction.js) sometimes calls a
  // study sheet with questions on it a "test". This endpoint never takes a
  // grade, so there's nothing private to leak: store it as a worksheet
  // rather than rejecting the whole upload.
  if (body.document_type === 'test') body.document_type = 'worksheet'
  if (!SHAREABLE_DOCUMENT_TYPES.includes(body.document_type)) {
    return { field: 'document_type', message: 'document_type must be one of worksheet, textbook, notes.' }
  }

  if (body.notes !== undefined && body.notes !== null && body.notes !== '') {
    body.notes = sanitizeString(body.notes, 500)
  }

  if (!Array.isArray(body.files) || body.files.length === 0) return { field: 'files', message: 'files must be a non-empty array.' }
  // if (body.files.length > MAX_PAGES) return { field: 'files', message: `files cannot exceed ${MAX_PAGES} pages.` }
  for (const file of body.files) {
    if (!file || typeof file.base64 !== 'string' || !file.base64) return { field: 'files', message: 'each file must include base64 data.' }
    if (!file.mediaType || typeof file.mediaType !== 'string') return { field: 'files', message: 'each file must include a mediaType.' }
    // These exact bytes get stored and served back to the whole class (see
    // storeSharedNoteFiles below), so the type is pinned to what the client
    // can actually produce (ACCEPTED_UPLOAD_TYPES in src/lib/imageUtils.js)
    // rather than trusted as an arbitrary Content-Type.
    if (!STORABLE_MEDIA_TYPES[file.mediaType]) return { field: 'files', message: 'each file must be a JPG, PNG, WEBP, or PDF.' }
  }

  return null
}

async function handle({ userId, body }) {
  const {
    class_type: classType,
    class_id: classId,
    shared_for_date: sharedForDate,
    subject,
    topic,
    notes,
    summary,
    key_concepts: keyConcepts,
    document_type: documentType,
    pages_count: pagesCount,
    files,
    timezone,
  } = body
  const newPages = pagesCount ?? 1

  const membership = await getForumMembership(userId, classType, classId)
  if (!membership.member) {
    const err = new Error("You're not a member of this group, so you can't share notes with it.")
    err.status = 403
    err.code = 'NOT_GROUP_MEMBER'
    throw err
  }

  // Authoritative, blocking check — never trust a client-reported "this
  // passed" flag for something images-based like this, matching
  // create-thread.js's own comment on why its profanity check is
  // re-verified server-side rather than trusted from the client. Nothing
  // is inserted at all if this flags the content.
  const { flagged, has_substantive_content: hasSubstantiveContent } = await screenUploadImages(files)
  if (flagged) {
    const err = new Error('This upload was flagged as inappropriate and was not shared.')
    err.status = 400
    err.code = 'INAPPROPRIATE_CONTENT'
    throw err
  }

  // The original pages themselves, so classmates can read the actual notes
  // and not only the AI summary — stored only now that the safety screen
  // above has passed, into a private bucket (see sharedNotesStorage.js).
  const sharedFiles = await storeSharedNoteFiles({ classType, classId, files })

  const { data, error } = await supabase
    .from('uploads')
    .insert({
      user_id: userId,
      course_grade: body.course_grade,
      document_type: documentType,
      subject,
      topic,
      notes: notes ?? null,
      summary: summary ?? null,
      key_concepts: keyConcepts ?? null,
      pages_count: newPages,
      shared_class_type: classType,
      shared_class_id: classId,
      shared_for_date: sharedForDate,
      shared_files: sharedFiles,
    })
    .select()
    .single()
  if (error) {
    await removeSharedNoteFiles(sharedFiles)
    throw error
  }

  // 1 XP per class per day, only for substantive content — never blocks the
  // save/response above, even on failure (see awardUploadNotesXp's own
  // best-effort comment).
  if (hasSubstantiveContent) {
    const tz = isValidTimeZone(timezone) ? timezone : DEFAULT_TIMEZONE
    await awardUploadNotesXp(userId, classType, classId, todayStr(new Date(), tz))
  }

  return data
}

export default createStudentHandler({ method: 'POST', validate, handle })
