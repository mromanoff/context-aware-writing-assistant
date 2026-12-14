import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * Serves POST /api/openai during `npm run dev`, mirroring the Vercel function
 * in api/openai.ts, so the OpenAI key stays server-side in development too.
 */
function openaiDevProxy(apiKey: string | undefined): Plugin {
  return {
    name: 'openai-dev-proxy',
    configureServer(server) {
      server.middlewares.use('/api/openai', async (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.setHeader('Allow', 'POST')
          res.end()
          return
        }

        let raw = ''
        for await (const chunk of req) raw += chunk

        let body: unknown = null
        try {
          body = JSON.parse(raw)
        } catch {
          // handled by validation in handleOpenAIRequest
        }

        // Loaded through Vite so the shared server code stays out of the
        // config's TypeScript project
        const { handleOpenAIRequest } = (await server.ssrLoadModule(
          '/src/server/openaiProxy.ts'
        )) as {
          handleOpenAIRequest: (
            body: unknown,
            apiKey: string | undefined
          ) => Promise<{ status: number; body: unknown }>
        }
        const result = await handleOpenAIRequest(body, apiKey)
        res.statusCode = result.status
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(result.body))
      })
    },
  }
}

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  // Load all env vars (not just VITE_*) for server-side use only
  const env = loadEnv(mode, process.cwd(), '')

  return {
    plugins: [react(), openaiDevProxy(env.OPENAI_API_KEY)],
  }
})
