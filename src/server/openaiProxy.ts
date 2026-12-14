import OpenAI from 'openai'
import type { WritingMode } from '../types'
import {
  SYSTEM_PROMPTS,
  getAnalysisPrompt,
  getSuggestionsPrompt,
} from '../utils/prompts'

/**
 * Server-side OpenAI proxy.
 *
 * Runs only on the server (Vercel function in `api/openai.ts`, or the Vite dev
 * middleware in `vite.config.ts`), so the OpenAI API key never reaches the
 * browser bundle. The client sends `{ kind, text, mode }` and gets back the
 * model's raw JSON string as `{ content }`.
 */

export type ProxyRequestKind = 'analysis' | 'suggestions'

export interface ProxyRequestBody {
  kind: ProxyRequestKind
  text: string
  mode: WritingMode
}

export interface ProxySuccessBody {
  content: string
}

export interface ProxyErrorBody {
  code: string
  message: string
}

export interface ProxyResult {
  status: number
  body: ProxySuccessBody | ProxyErrorBody
}

/** Longest text the proxy accepts, to keep requests and costs bounded */
export const MAX_TEXT_LENGTH = 20_000

export const MODEL_CONFIG = {
  model: 'gpt-4o-mini',
  maxTokens: 2000,
  temperature: 0.7,
} as const

const KINDS: readonly ProxyRequestKind[] = ['analysis', 'suggestions']

function isWritingMode(value: unknown): value is WritingMode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(SYSTEM_PROMPTS, value)
}

function error(status: number, code: string, message: string): ProxyResult {
  return { status, body: { code, message } }
}

/**
 * Validate an incoming request body. Returns the parsed body, or an error result.
 */
export function validateRequestBody(body: unknown): ProxyRequestBody | ProxyResult {
  if (!body || typeof body !== 'object') {
    return error(400, 'bad_request', 'Request body must be a JSON object.')
  }

  const { kind, text, mode } = body as Record<string, unknown>

  if (!KINDS.includes(kind as ProxyRequestKind)) {
    return error(400, 'bad_request', `"kind" must be one of: ${KINDS.join(', ')}.`)
  }
  if (!isWritingMode(mode)) {
    return error(400, 'bad_request', '"mode" is not a supported writing mode.')
  }
  if (typeof text !== 'string' || text.trim().length === 0) {
    return error(400, 'bad_request', '"text" must be a non-empty string.')
  }
  if (text.length > MAX_TEXT_LENGTH) {
    return error(413, 'text_too_long', `Text must be at most ${MAX_TEXT_LENGTH} characters.`)
  }

  return { kind: kind as ProxyRequestKind, text, mode }
}

/**
 * Handle one proxy request.
 *
 * @param body - Parsed JSON request body (untrusted)
 * @param apiKey - OpenAI API key from the server environment
 * @param client - Optional OpenAI client (injected in tests)
 */
export async function handleOpenAIRequest(
  body: unknown,
  apiKey: string | undefined,
  client?: Pick<OpenAI, 'chat'>
): Promise<ProxyResult> {
  const parsed = validateRequestBody(body)
  if ('status' in parsed) {
    return parsed
  }

  if (!apiKey && !client) {
    return error(
      500,
      'missing_api_key',
      'OPENAI_API_KEY is not configured on the server.'
    )
  }

  const openai = client ?? new OpenAI({ apiKey })
  const userPrompt =
    parsed.kind === 'analysis'
      ? getAnalysisPrompt(parsed.text, parsed.mode)
      : getSuggestionsPrompt(parsed.text, parsed.mode)

  try {
    const completion = await openai.chat.completions.create({
      model: MODEL_CONFIG.model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPTS[parsed.mode] },
        { role: 'user', content: userPrompt },
      ],
      max_tokens: MODEL_CONFIG.maxTokens,
      temperature: MODEL_CONFIG.temperature,
      response_format: { type: 'json_object' },
    })

    return {
      status: 200,
      body: { content: completion.choices[0]?.message?.content ?? '' },
    }
  } catch (err) {
    if (err instanceof OpenAI.APIError) {
      if (err.status === 429) {
        return error(429, 'rate_limited', 'OpenAI rate limit exceeded.')
      }
      if (err.status === 401) {
        return error(401, 'invalid_api_key', 'The server OpenAI API key was rejected.')
      }
      return error(502, err.code ?? 'upstream_error', 'OpenAI request failed.')
    }
    return error(500, 'internal_error', 'Unexpected server error.')
  }
}
