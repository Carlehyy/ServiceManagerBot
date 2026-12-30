import { replyProbe } from "../../src/watchdog.js"
import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { silentLogger } from "../../src/log.js"
import { TurnRunner } from "../../src/turns.js"
import { hostInput } from "../../src/turn-host.js"

// A real child with an intentionally stubborn ACP adapter. It ignores EOF,
// so the guard must reap it if the worker itself disappears.
const adapter = `
const fs = require("node:fs")
const rl = require("node:readline").createInterface({input:process.stdin})
const mode={id:"mode",category:"mode",type:"select",currentValue:"agent-full-access",options:[{value:"agent-full-access"}]}
const send = data => console.log(JSON.stringify({jsonrpc:"2.0",...data}))
setInterval(()=>{},1000)
rl.on("line", line => {
 const {id,params,method} = JSON.parse(line)
 const result = value => send({id,result:value})
 if (method==="initialize") return result({protocolVersion:1,agentCapabilities:{loadSession:true}})
 if (method==="session/new" || method==="session/set_config_option")
   return result({sessionId:"fake-test",configOptions:[mode]})
 if (method==="session/cancel") {
   fs.appendFileSync("cancel","x")
   return send({id:global.promptId,result:{stopReason:"cancelled"}})
 }
 if (method==="session/prompt") {
   global.promptId=id
   fs.appendFileSync("prompt","x")
   if(fs.existsSync("nest")){
     const nested=require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore",detached:process.platform!=="win32"})
     fs.writeFileSync("nested",String(nested.pid))
   }
   fs.writeFileSync("pid",String(process.pid))
   const tick=setInterval(()=>{
     if(!fs.existsSync("finish")) return
     clearInterval(tick)
     send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"finished"}}}})
     result({stopReason:"end_turn"})
   },50)
 }
})`

if(process.connected) { process.on("message",replyProbe);process.channel?.unref() }
const input = await hostInput()
const home = input.frame.cwd
const runner = new TurnRunner({
  home,
  nodeId: "fake",
  log: silentLogger,
  capacity: () => 1,
  mode: () => "off",
  launch: async () => ({ file: process.execPath, args: ["-e", adapter], env: {} }),
  pairingGeneration: () => 1,
  turnControl: () => true,
  send: () => {},
  worker: {
    paired: () => !existsSync(join(home, "revoked")),
    guardArgs: ["--import", import.meta.resolve("tsx"), resolve("apps/smbot-daemon/src/main.ts")],
  },
})
try {
  await runner.runHosted(input)
} finally {
  runner.close()
}
