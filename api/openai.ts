import { handleOpenAIRequest } from '../src/server/openaiProxy'

/**
 * Vercel serverless function: POST /api/openai
 *
 * Keeps OPENAI_API_KEY on the server. Set it in the Vercel project's
 * Environment Variables (not prefixed with VITE_).
 */
export async function POST(request: Request): Promise<Response> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return Response.json(
      { code: 'bad_request', message: 'Request body must be valid JSON.' },
      { status: 400 }
    )
  }

  const result = await handleOpenAIRequest(body, process.env.OPENAI_API_KEY)
  return Response.json(result.body, { status: result.status })
}
