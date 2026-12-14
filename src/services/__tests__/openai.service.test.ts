import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { analyzeText, getSuggestions } from '../openai.service'
import { MISSING_API_KEY_MESSAGE, RATE_LIMIT_ERROR_MESSAGE } from '../../utils/prompts'

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('openai.service (proxy client)', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('posts to /api/openai and never sends an API key', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { content: '{"tone":"formal","readabilityScore":60}' }))

    const result = await analyzeText('Hello world, this is a test.', 'business')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/openai')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({
      kind: 'analysis',
      text: 'Hello world, this is a test.',
      mode: 'business',
    })
    expect(JSON.stringify(init.headers)).not.toMatch(/authorization/i)
    expect(result.tone).toBe('formal')
    expect(result.readabilityScore).toBe(60)
  })

  it('maps suggestions from the proxy response', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        content: JSON.stringify({ suggestions: [{ message: 'Be concise', originalText: 'very very' }] }),
      })
    )

    const suggestions = await getSuggestions('This is very very long.', 'casual')

    expect(suggestions).toHaveLength(1)
    expect(suggestions[0]).toMatchObject({
      message: 'Be concise',
      originalText: 'very very',
      category: 'style',
      severity: 'suggestion',
    })
  })

  it('does not retry a missing server key and returns a helpful message', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(500, { code: 'missing_api_key', message: 'not configured' })
    )

    await expect(analyzeText('Some text here.', 'technical', { maxRetries: 2 })).rejects.toMatchObject({
      code: 'missing_api_key',
      message: MISSING_API_KEY_MESSAGE,
      retryable: false,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('retries rate limits and then reports them', async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValue(jsonResponse(429, { code: 'rate_limited', message: 'slow' }))

    const promise = analyzeText('Some text here.', 'technical', { maxRetries: 1 })
    const assertion = expect(promise).rejects.toMatchObject({
      status: 429,
      message: RATE_LIMIT_ERROR_MESSAGE,
    })
    await vi.runAllTimersAsync()
    await assertion

    expect(fetchMock).toHaveBeenCalledTimes(2)
    vi.useRealTimers()
  })

  it('lets aborts propagate as AbortError', async () => {
    const controller = new AbortController()
    fetchMock.mockImplementation(() => {
      controller.abort()
      return Promise.reject(new DOMException('aborted', 'AbortError'))
    })

    await expect(
      analyzeText('Some text here.', 'technical', { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('returns no suggestions for empty text without calling the proxy', async () => {
    const suggestions = await getSuggestions('   ', 'casual')
    expect(suggestions).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
