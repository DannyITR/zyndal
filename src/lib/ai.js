import { SUBJECTS } from './questions'
import { buildDemoStudyPlanDays, buildDemoStudyGuide } from './testPrepQuestionBank'
import { encodeFilesWithinBudget } from './imageUtils'
import { detectLanguageFromContent } from './languageDetection'
import { getSessionToken, notifyPremiumRequired } from './storage'

// ⚠️ TEMPORARY TESTING SWITCH — while true, generateStudyPlan and
// generateStudyGuide return hardcoded questions from testPrepQuestionBank.js
// instead of calling the API. Set back to false (and nothing else needs to
// change) to restore live AI generation.
const DEMO_MODE = true

function resolveSubjectId(nameOrId) {
  const byId = SUBJECTS.find((s) => s.id === nameOrId)
  if (byId) return byId.id
  const byName = SUBJECTS.find((s) => s.name.toLowerCase() === String(nameOrId).toLowerCase())
  return byName ? byName.id : nameOrId
}

// Every Claude call now goes through a Vercel serverless function under
// /api instead of the Anthropic SDK running in the browser — the API key
// lives only in that function's server-side environment (ANTHROPIC_API_KEY,
// no VITE_ prefix), never in the client bundle. See api/_lib/anthropic.js
// for the shared model/schema/prompt-running logic and api/generate-*.js
// for each endpoint. Locally this requires `vercel dev` (not just
// `vite dev`) so /api routes actually exist to call.
//
// X-Session-Token is required now — these four endpoints used to have no
// auth at all (createGenerateHandler only did CORS + rate limiting), which
// meant anyone could call them directly, logged in or not. They're
// createStudentHandler + assertPremium now (see each api/generate-*.js
// file's own comment), so a request with no/invalid token gets a normal
// 401 instead of silently working.
async function callGenerateApi(endpoint, body) {
  const token = getSessionToken()
  const response = await fetch(`/api/${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { 'X-Session-Token': token } : {}),
    },
    body: JSON.stringify(body),
  })
  const data = await response.json().catch(() => null)
  if (!response.ok) {
    if (data?.code === 'PREMIUM_REQUIRED') notifyPremiumRequired()
    const err = new Error(data?.error || `Request to ${endpoint} failed (${response.status}).`)
    if (data?.code) err.code = data.code
    if (data?.field) err.field = data.field
    if (response.status === 413 && !data?.code) err.code = 'UPLOAD_TOO_LARGE' // see callApi in storage.js
    throw err
  }
  return data
}

// Pure AI generation, curriculum-aligned only — the student's own uploaded
// questions (if they chose that source, or "mix") are merged in
// client-side afterward by questionSource.js, which keeps them verbatim
// instead of trusting the model not to paraphrase them.
export async function generateStudyPlan({ grade, subject, topic, daysAvailable, language = 'English' }) {
  if (DEMO_MODE) {
    return buildDemoStudyPlanDays({ subjectId: resolveSubjectId(subject), grade, topic, daysAvailable })
  }
  return callGenerateApi('generate-test-prep', { subject, grade, topic, days_available: daysAvailable, language })
}

// Daily fallback study guide: 5 questions for the student's grade on a
// subject that rotates deterministically per day.
export function getTodaysGuideSubject(date = new Date()) {
  const daysSinceEpoch = Math.floor(date.getTime() / 86400000)
  return SUBJECTS[daysSinceEpoch % SUBJECTS.length]
}

export async function generateStudyGuide({ grade, subjectName, language = 'English' }) {
  if (DEMO_MODE) {
    return buildDemoStudyGuide({ subjectId: resolveSubjectId(subjectName), grade })
  }
  return callGenerateApi('generate-study-guide', { subject: subjectName, grade, language })
}

// language: the language detected from this upload's own summary/key_concepts
// (see detectLanguageFromContent in languageDetection.js, computed by the
// caller in questionSource.js) — not the student's profile preference,
// since the point is to match whatever language THIS material is in.
export async function generateQuestionsFromUploadContent({ summary, keyConcepts, subject, grade, language = 'English' }) {
  return callGenerateApi('generate-from-upload', { subject, grade, summary, key_concepts: keyConcepts, language })
}

// Not gated by DEMO_MODE — there's no meaningful hardcoded stand-in for
// "read the content of this specific photo", so this always calls the API.
// uploadType: 'test' | 'study_material' — only used to phrase the prompt
// ("a test" vs "a study material"); the model's own document_type
// classification (test/worksheet/textbook/notes) is what gets returned.
// files: File objects (images and/or PDFs), all pages of one document,
// sent in one request (the server reads them in batches of 8 pages and
// merges the results — see api/_lib/documentExtraction.js).
export async function processUploadedDocument({ files, uploadType }) {
  const encodedFiles = await encodeFilesWithinBudget(files)

  const result = await callGenerateApi('generate-from-document', { uploadType, files: encodedFiles })
  // encodedFiles is included on the return value (additive — existing
  // callers just ignore it) so a caller sharing this upload with a group
  // (see UploadCaptureScreen.jsx's saveSharedUpload path) can reuse the
  // exact same encoded images for the server-side safety scan instead of
  // re-running the client-side resize pass a second time.
  return { ...result, encodedFiles }
}

// processUploadedDocument above only EXTRACTS questions already printed in
// the document, so plain notes (or a worksheet the model reads as prose)
// come back with none. A private upload gets its practice questions later,
// lazily, the first time its owner starts a practice session (see
// resolveUploadQuestionPool in questionSource.js) — but that path is scoped
// to the owner's own uploads, so a classmate opening shared notes would
// never trigger it and would only ever see the summary. This runs the same
// generation up front for an upload about to be shared, returning the
// questions in the extraction shape save-questions.js stores. Best-effort:
// any failure just leaves the upload question-less rather than blocking the
// share.
export async function ensurePracticeQuestions(aiResult, { subjectName, grade }) {
  if ((aiResult.questions || []).length > 0 || !aiResult.summary || !Number.isFinite(Number(grade))) return aiResult
  try {
    const generated = await generateQuestionsFromUploadContent({
      summary: aiResult.summary,
      keyConcepts: aiResult.key_concepts || [],
      subject: subjectName,
      grade: Number(grade),
      language: detectLanguageFromContent(aiResult.summary, aiResult.key_concepts || []),
    })
    const questions = (generated.questions || []).map((q) => ({
      question: q.question,
      correct_answer: q.options[q.correct],
      options: q.options,
      explanation: q.explanation,
      difficulty: 'medium',
    }))
    return { ...aiResult, questions }
  } catch (err) {
    console.error('[Uploads] practice question generation failed:', err)
    return aiResult
  }
}
