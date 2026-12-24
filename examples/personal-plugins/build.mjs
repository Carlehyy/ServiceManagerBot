// From the repository root: node examples/personal-plugins/build.mjs
import { writeFileSync } from "node:fs"
import { strToU8, zipSync } from "fflate"

function pack(manifest, instructions) {
  const files = { "plugin.json": strToU8(JSON.stringify({ schemaVersion: 1, version: "1.0.0", ...manifest }, null, 2)) }
  if (instructions) files["SKILL.md"] = strToU8(instructions)
  writeFileSync(new URL(manifest.id + ".zip", import.meta.url), zipSync(files, { mtime: new Date(2025, 0, 1) }))
}

pack(
  {
    id: "weekly-report",
    name: "周报生成",
    description: "把工作记录整理成四段式周报",
    kind: "skill",
    skill: { file: "SKILL.md", requires: [] },
  },
  "# 周报生成\n用户要求写周报时，按本周成果、待解决问题、下周计划、所需支持四个小标题组织。先写结论，保留用户给出的数字和日期，缺失的内容标为待补充。",
)

pack({
  id: "notes-read",
  name: "笔记查询",
  description: "按标题查询我的笔记",
  kind: "mcp",
  service: "notes",
  tools: ["read"],
})

pack(
  {
    id: "weekly-notes",
    name: "笔记周报",
    description: "读取工作笔记，整理周报并按需保存",
    kind: "mcp-skill",
    service: "notes",
    tools: ["read", "save"],
    skill: { file: "SKILL.md", requires: ["read"] },
  },
  "# 笔记周报\n用户希望根据笔记生成周报时，先按指定标题读取笔记。找不到时请用户核对标题。按成果、风险、计划整理已有事实。只有用户明确要求保存才提议写入，并交由平台确认。",
)
