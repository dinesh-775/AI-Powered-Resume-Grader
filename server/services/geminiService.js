import { SYSTEM_PROMPT, buildUserPrompt, scoreToGrade } from "./prompt.js";

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Guarantee a valid, well-typed result object regardless of model output. */
function normalizeResult(obj) {
  const isResume = obj?.isResume !== false; // default to true unless explicitly false
  const score = Math.max(0, Math.min(100, Math.round(Number(obj?.score) || 0)));
  const missingSkills = Array.isArray(obj?.missingSkills)
    ? obj.missingSkills.map(String).filter(Boolean)
    : [];
  const suggestions = Array.isArray(obj?.suggestions)
    ? obj.suggestions.map(String).filter(Boolean)
    : [];
  const feedback = typeof obj?.feedback === "string" ? obj.feedback.trim() : "";

  if (!isResume) {
    return {
      isResume: false,
      grade: "F",
      score: 0,
      missingSkills: [],
      feedback: feedback || "Give a proper resume",
      suggestions: [],
    };
  }

  return {
    isResume: true,
    grade: scoreToGrade(score),
    score,
    missingSkills,
    feedback,
    suggestions,
  };
}

function parseJsonLoose(text) {
  if (!text) return null;
  let t = String(text).trim();
  t = t.replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  try {
    return JSON.parse(t);
  } catch {
    const start = t.indexOf("{");
    const end = t.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(t.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function getModelChain() {
  const primary = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
  const fallbacks = (
    process.env.GEMINI_FALLBACK_MODELS ||
    "gemini-4-hydrogen,gemini-3.8-flash,gemini-3.6-flash,gemini-3.1-flash-lite"
  )
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);

  return [...new Set([primary, ...fallbacks])];
}

async function callModelOnce(model, apiKey, body) {
  const url = `${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (e) {
    const err = new Error(`Failed to reach Gemini API (${model}): ${e.message}`);
    err.status = 502;
    throw err;
  }

  if (!res.ok) {
    const detail = await res.text();
    const err = new Error(
      `Gemini API error (${res.status}) on ${model}: ${detail.slice(0, 300)}`
    );
    err.status = res.status;
    throw err;
  }

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") || "";
  const parsed = parseJsonLoose(text);

  if (!parsed) {
    const err = new Error(`Gemini (${model}) returned a response that could not be parsed as JSON.`);
    err.status = 502;
    throw err;
  }

  return normalizeResult(parsed);
}

/**
 * Analyze a resume against a job description using Google Gemini with
 * exponential backoff + jitter and automatic fallback across configured models.
 */
export async function analyzeWithGemini(
  resumeText,
  jobDescription,
  { maxRetriesPerModel = 2, baseDelayMs = 600, maxDelayMs = 3000 } = {}
) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    const err = new Error("GEMINI_API_KEY is not configured on the server.");
    err.status = 503;
    throw err;
  }

  const models = getModelChain();
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [
      { role: "user", parts: [{ text: buildUserPrompt(resumeText, jobDescription) }] },
    ],
    generationConfig: {
      temperature: 0.3,
      responseMimeType: "application/json",
    },
  };

  let lastError;

  for (const model of models) {
    for (let attempt = 0; attempt < maxRetriesPerModel; attempt++) {
      try {
        return await callModelOnce(model, apiKey, body);
      } catch (err) {
        lastError = err;
        const isRetryable = RETRYABLE_STATUSES.has(err?.status);

        if (isRetryable && attempt < maxRetriesPerModel - 1) {
          const expDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
          const jitterMs = Math.floor(Math.random() * 300);
          await sleep(expDelay + jitterMs);
          continue;
        }

        // Move to the next fallback model on non-retryable errors (such as 404)
        // or once retries on this model are exhausted.
        break;
      }
    }
  }

  const finalErr = new Error(
    lastError?.message || "All configured Gemini models failed after retries."
  );
  finalErr.status = RETRYABLE_STATUSES.has(lastError?.status) ? lastError.status : 502;
  throw finalErr;
}
