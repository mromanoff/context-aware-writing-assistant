import type { WritingMode } from '../types'
import type {
  AnalysisResult,
  ApiError,
  ApiRequestOptions,
  WritingSuggestion,
} from '../types/api'
import {
  RATE_LIMIT_ERROR_MESSAGE,
  NETWORK_ERROR_MESSAGE,
  API_ERROR_MESSAGE,
  MISSING_API_KEY_MESSAGE,
} from '../utils/prompts'

/**
 * OpenAI Service Configuration
 *
 * The browser never talks to OpenAI directly. Requests go to the server-side
 * proxy at /api/openai (see src/server/openaiProxy.ts), which holds the key.
 */
const CONFIG = {
  endpoint: '/api/openai',
  maxRetries: 3,
  retryDelay: 1000, // Initial delay in ms
  timeout: 30000, // 30 seconds
}

type ProxyRequestKind = 'analysis' | 'suggestions'

/**
 * Error returned by the /api/openai proxy
 */
class ProxyHttpError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ProxyHttpError'
    this.status = status
    this.code = code
  }
}

function isAbortError(error: unknown): boolean {
  // DOMException is not an Error subclass in every environment, so check the name
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'AbortError'
  )
}

/**
 * Call the server-side proxy and return the model's raw response content
 */
async function callProxy(
  kind: ProxyRequestKind,
  text: string,
  mode: WritingMode,
  signal?: AbortSignal
): Promise<string> {
  const response = await fetch(CONFIG.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, text, mode }),
    signal,
  })

  const payload = (await response.json().catch(() => ({}))) as {
    content?: string
    code?: string
    message?: string
  }

  if (!response.ok) {
    throw new ProxyHttpError(
      response.status,
      payload.code ?? 'API_ERROR',
      payload.message ?? API_ERROR_MESSAGE
    )
  }

  return payload.content ?? ''
}

/**
 * Sleep utility for retry delays
 *
 * @param ms - Number of milliseconds to wait
 * @returns Promise that resolves after the specified delay
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Calculate exponential backoff delay
 *
 * @param attempt - Current retry attempt number (0-based)
 * @param baseDelay - Base delay in milliseconds
 * @returns Calculated delay in milliseconds using exponential backoff
 */
function getBackoffDelay(attempt: number, baseDelay: number): number {
  return baseDelay * Math.pow(2, attempt)
}

/**
 * Convert a thrown error into an ApiError
 */
function createApiError(error: unknown): ApiError {
  if (error instanceof ProxyHttpError) {
    const isRateLimit = error.status === 429
    const isMissingKey = error.code === 'missing_api_key'
    const isServerError = error.status >= 500 && !isMissingKey

    return {
      code: error.code,
      message: isRateLimit
        ? RATE_LIMIT_ERROR_MESSAGE
        : isMissingKey
          ? MISSING_API_KEY_MESSAGE
          : error.message || API_ERROR_MESSAGE,
      status: error.status,
      retryable: isRateLimit || isServerError,
    }
  }

  if (error instanceof Error) {
    const isNetworkError =
      error instanceof TypeError ||
      error.message.includes('fetch') ||
      error.message.includes('network')

    return {
      code: 'NETWORK_ERROR',
      message: isNetworkError ? NETWORK_ERROR_MESSAGE : error.message,
      retryable: isNetworkError,
    }
  }

  return {
    code: 'UNKNOWN_ERROR',
    message: API_ERROR_MESSAGE,
    retryable: false,
  }
}

/**
 * Make API request with retry logic and exponential backoff
 *
 * @template T - Type of the expected response
 * @param requestFn - Async function that makes the API request
 * @param options - Optional configuration for retries and timeout
 * @returns Promise that resolves with the API response
 * @throws {ApiError} When request fails after all retries
 */
async function makeRequestWithRetry<T>(
  requestFn: () => Promise<T>,
  options: ApiRequestOptions = {}
): Promise<T> {
  const { maxRetries = CONFIG.maxRetries, timeout = CONFIG.timeout } = options
  let lastError: ApiError | null = null

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      // Add timeout to request
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Request timeout')), timeout)
      )

      const result = await Promise.race([requestFn(), timeoutPromise])
      return result
    } catch (error) {
      // Let cancellations propagate untouched so callers can ignore them
      if (isAbortError(error)) {
        throw error
      }

      lastError = createApiError(error)

      // Don't retry if not retryable or last attempt
      if (!lastError.retryable || attempt === maxRetries) {
        break
      }

      // Calculate backoff delay
      const delay = getBackoffDelay(attempt, CONFIG.retryDelay)
      await sleep(delay)

      if (options.signal?.aborted) {
        throw new DOMException('The request was aborted.', 'AbortError')
      }
    }
  }

  throw lastError
}

/**
 * Parse JSON response safely, extracting from markdown code blocks if present
 *
 * @template T - Type of the expected parsed object
 * @param content - Raw content string that may contain JSON or markdown-wrapped JSON
 * @param fallback - Fallback value to return if parsing fails
 * @returns Parsed object of type T or the fallback value
 */
function parseJsonResponse<T>(content: string, fallback: T): T {
  try {
    // Extract JSON from markdown code blocks if present
    const jsonMatch = content.match(/```json\n([\s\S]*?)\n```/)
    const jsonString = jsonMatch ? jsonMatch[1] : content

    return JSON.parse(jsonString) as T
  } catch {
    return fallback
  }
}

/**
 * Analyze text with OpenAI to get comprehensive writing analysis
 *
 * @param text - The text to analyze (must not be empty)
 * @param mode - Writing mode context (creative, technical, professional, casual)
 * @param options - Optional API request configuration (maxRetries, timeout)
 * @returns Promise resolving to detailed analysis including tone, readability, suggestions
 * @throws {Error} When text is empty
 * @throws {ApiError} When API request fails after all retries
 */
export async function analyzeText(
  text: string,
  mode: WritingMode,
  options?: ApiRequestOptions
): Promise<AnalysisResult> {
  if (!text || text.trim().length === 0) {
    throw new Error('Text cannot be empty')
  }

  return makeRequestWithRetry(async () => {
    const content =
      (await callProxy('analysis', text, mode, options?.signal)) || '{}'

    // Parse the response with fallback
    const result = parseJsonResponse<Partial<AnalysisResult>>(content, {})

    // Add IDs to suggestions and ensure proper structure
    const suggestions: WritingSuggestion[] =
      result.suggestions?.map((s, index) => ({
        id: `suggestion-${Date.now()}-${index}`,
        category: s.category || 'style',
        severity: s.severity || 'suggestion',
        message: s.message || '',
        originalText: s.originalText || '',
        suggestedText: s.suggestedText,
        alternatives: s.alternatives,
        position: s.position || { start: 0, end: 0 },
        explanation: s.explanation,
      })) || []

    return {
      tone: result.tone || 'neutral',
      readabilityScore: result.readabilityScore || 0,
      gradeLevel: result.gradeLevel || 0,
      sentiment: result.sentiment,
      themes: result.themes || [],
      strengths: result.strengths || [],
      improvements: result.improvements || [],
      suggestions,
    }
  }, options)
}

/**
 * Get writing suggestions from OpenAI for the provided text
 *
 * @param text - The text to get suggestions for (returns empty array if empty)
 * @param mode - Writing mode context (creative, technical, professional, casual)
 * @param options - Optional API request configuration (maxRetries, timeout)
 * @returns Promise resolving to array of writing suggestions with improvements
 * @throws {ApiError} When API request fails after all retries
 */
export async function getSuggestions(
  text: string,
  mode: WritingMode,
  options?: ApiRequestOptions
): Promise<WritingSuggestion[]> {
  if (!text || text.trim().length === 0) {
    return []
  }

  return makeRequestWithRetry(async () => {
    const content =
      (await callProxy('suggestions', text, mode, options?.signal)) ||
      '{"suggestions":[]}'
    const response = parseJsonResponse<{ suggestions?: Partial<WritingSuggestion>[] }>(
      content,
      { suggestions: [] }
    )

    const suggestions = response.suggestions || []

    return suggestions.map((s, index) => ({
      id: `suggestion-${Date.now()}-${index}`,
      category: s.category || 'style',
      severity: s.severity || 'suggestion',
      message: s.message || '',
      originalText: s.originalText || '',
      suggestedText: s.suggestedText,
      alternatives: s.alternatives,
      position: s.position || { start: 0, end: 0 },
      explanation: s.explanation,
    }))
  }, options)
}
