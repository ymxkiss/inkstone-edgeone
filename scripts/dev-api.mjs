// Local development API server. It imports the exact EdgeOne Makers Cloud
// Function and points it at a local directory, so `npm run dev` works without
// an EdgeOne account. Production keeps using EdgeOne Blob storage.
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const dataDir = process.env.INKSTONE_LOCAL_DATA_DIR || path.join(root, '.local-data')
const port = Number(process.env.INKSTONE_API_PORT || 8787)

const handlerUrl = pathToFileURL(path.join(root, 'cloud-functions', 'api', '[[default]].js')).href
const { onRequest } = await import(handlerUrl)

const server = http.createServer(async (req, res) => {
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && chunks.length > 0
    const url = new URL(req.url || '/', `http://${req.headers.host || `127.0.0.1:${port}`}`)
    const headers = new Headers()
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      headers.set(key, Array.isArray(value) ? value.join(', ') : value)
    }
    const request = new Request(url, {
      method: req.method,
      headers,
      body: hasBody ? Buffer.concat(chunks) : undefined,
    })
    const response = await onRequest({
      request,
      env: { INKSTONE_LOCAL_DATA_DIR: dataDir },
      params: {},
    })
    res.statusCode = response.status
    response.headers.forEach((value, key) => res.setHeader(key, value))
    res.end(Buffer.from(await response.arrayBuffer()))
  } catch (error) {
    res.statusCode = 500
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(JSON.stringify({ error: { code: 'dev_api_error', message: String(error?.message || error) } }))
  }
})

server.listen(port, '127.0.0.1', () => {
  console.log(`[dev-api] http://127.0.0.1:${port}  data: ${dataDir}`)
})
