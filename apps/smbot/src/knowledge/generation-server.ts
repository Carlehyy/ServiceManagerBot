import { withOperations } from "../operations/cloud.js"
import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { generationHandler, GenerationRouter } from "./generation.js"

function credential(file: string) {
  const secret = readFileSync("/run/secrets/" + file, "utf8").trim()
  if (secret.length < 24 || /\s/.test(secret)) throw Error("Invalid generation service credential")
  return secret
}
const router = new GenerationRouter({
  minimax: credential("minimax"), zhipu: credential("zhipu"),
  log: event => console.log(JSON.stringify(event)),
})
const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, withOperations(generationHandler(router, credential("generation")), router))
server.maxConnections = 32
server.listen(8186, "0.0.0.0")
process.once("SIGTERM", () => server.close())
