/**
 * 子进程夹具：在「系统级设置了 NODE_TLS_REJECT_UNAUTHORIZED=0」的进程里，按生产接线做一次两步 TLS 连接。
 *
 * 该变量只在 Node 进程启动时读取，vitest 自己的进程里改环境无效，所以放到独立进程里验证
 * （见 `tests/transport.test.ts`「公钥固定」）。假平台由 `startSwappingPlatform` 提供：探测连接出示真证书，
 * 数据连接出示冒充者的证书。环境变量：
 *   SMBOT_TEST_URL  假平台地址
 *   SMBOT_TEST_PIN  平台公钥指纹
 * 只向 stdout 输出一行 `RESULT …`：`RESULT error code=…` 表示数据连接在握手阶段被拒（预期），
 * `RESULT open` 表示连上了（不该发生）。
 */
import { openSocket, parseServerAddress, probePinnedCertificate } from "../../src/transport.js"

async function main(): Promise<void> {
  const url = process.env.SMBOT_TEST_URL ?? ""
  const pin = process.env.SMBOT_TEST_PIN ?? ""
  if (url === "" || pin === "") throw new Error("缺少 SMBOT_TEST_URL / SMBOT_TEST_PIN")
  const endpoint = parseServerAddress(url)
  const pinnedCertPem = await probePinnedCertificate(endpoint, pin)
  const socket = openSocket(endpoint, { headers: { Authorization: "Pair ABCDEF-GHJKLM" }, pinnedCertPem })
  await new Promise<void>((resolve) => {
    const done = () => {
      // 结果已经报出；留一小会儿让 socket 收尾，到点仍未退出就不必再等。
      setTimeout(() => process.exit(0), 1500).unref()
      resolve()
    }
    socket.once("open", () => {
      console.log("RESULT open")
      socket.terminate()
      done()
    })
    socket.once("error", (error: NodeJS.ErrnoException) => {
      console.log(`RESULT error code=${error.code ?? ""}`)
      done()
    })
  })
}

main().catch((error: unknown) => {
  console.log(`RESULT crash ${String((error as Error)?.message ?? error).slice(0, 120)}`)
  process.exit(0)
})
