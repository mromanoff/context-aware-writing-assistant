import { describe, it, expect, vi } from 'vitest'
import OpenAI from 'openai'
import { handleOpenAIRequest, MAX_TEXT_LENGTH, MODEL_CONFIG } from '../openaiProxy'

function fakeClient(create: ReturnType<typeof vi.fn>) {
  return { chat: { completions: { create } } } as unknown as Pick<OpenAI, 'chat'>
}

const validBody = { kind: 'analysis', text: 'Some text to analyze.', mode: 'technical' }

describe('handleOpenAIRequest', () => {
  it('rejects a non-object body', async () => {
    const result = await handleOpenAIRequest(null, 'key')
    expect(result.status).toBe(400)
  })

  it('rejects an unknown kind', async () => {
    const result = await handleOpenAIRequest({ ...validBody, kind: 'chat' }, 'key')
    expect(result).toMatchObject({ status: 400, body: { code: 'bad_request' } })
  })

  it('rejects an unknown writing mode', async () => {
    const result = await handleOpenAIRequest({ ...validBody, mode: 'poetry' }, 'key')
    expect(result.status).toBe(400)
  })

  it('rejects a prototype key as writing mode', async () => {
    const result = await handleOpenAIRequest({ ...validBody, mode: 'toString' }, 'key')
    expect(result.status).toBe(400)
  })

  it('rejects empty text', async () => {
    const result = await handleOpenAIRequest({ ...validBody, text: '   ' }, 'key')
    expect(result.status).toBe(400)
  })

  it('rejects text over the length limit', async () => {
    const text = 'a'.repeat(MAX_TEXT_LENGTH + 1)
    const result = await handleOpenAIRequest({ ...validBody, text }, 'key')
    expect(result).toMatchObject({ status: 413, body: { code: 'text_too_long' } })
  })

  it('reports a missing server API key', async () => {
    const result = await handleOpenAIRequest(validBody, undefined)
    expect(result).toMatchObject({ status: 500, body: { code: 'missing_api_key' } })
  })

  it('returns the model content on success', async () => {
    const create = vi.fn().mockResolvedValue({
      choices: [{ message: { content: '{"tone":"formal"}' } }],
    })

    const result = await handleOpenAIRequest(validBody, undefined, fakeClient(create))

    expect(result).toEqual({ status: 200, body: { content: '{"tone":"formal"}' } })
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: MODEL_CONFIG.model,
        response_format: { type: 'json_object' },
      })
    )
  })

  it('builds the suggestions prompt for suggestions requests', async () => {
    const create = vi.fn().mockResolvedValue({ choices: [{ message: { content: '{}' } }] })

    await handleOpenAIRequest({ ...validBody, kind: 'suggestions' }, undefined, fakeClient(create))

    const [{ messages }] = create.mock.calls[0]
    expect(messages[1].content).toContain('Some text to analyze.')
  })

  it('maps an OpenAI rate limit to 429', async () => {
    const create = vi
      .fn()
      .mockRejectedValue(new OpenAI.APIError(429, { message: 'slow down' }, undefined, new Headers()))

    const result = await handleOpenAIRequest(validBody, undefined, fakeClient(create))
    expect(result).toMatchObject({ status: 429, body: { code: 'rate_limited' } })
  })

  it('maps a rejected key to 401 without leaking details', async () => {
    const create = vi
      .fn()
      .mockRejectedValue(new OpenAI.APIError(401, { message: 'bad key sk-123' }, undefined, new Headers()))

    const result = await handleOpenAIRequest(validBody, undefined, fakeClient(create))
    expect(result).toMatchObject({ status: 401, body: { code: 'invalid_api_key' } })
    expect(JSON.stringify(result.body)).not.toContain('sk-123')
  })

  it('maps other upstream failures to 502', async () => {
    const create = vi
      .fn()
      .mockRejectedValue(new OpenAI.APIError(500, { message: 'boom' }, undefined, new Headers()))

    const result = await handleOpenAIRequest(validBody, undefined, fakeClient(create))
    expect(result.status).toBe(502)
  })
})
