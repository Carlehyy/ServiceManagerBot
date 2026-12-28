import { expect, it } from "vitest"
import { mkdtemp, rm, mkdir, writeFile, link } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deliveryRefs, externalDelivery } from "../../smbot/src/agent/acp/deliveries.js"
import { beginDelivery } from "../src/deliveries.js"

it("历史回复只识别工作目录下的真实路径形式，过滤外链、代码围栏与越界", () => {
  expect(deliveryRefs("做好了。 /Users/demo/产品经理/每周工作计划.docx。\n[下载](./每周工作计划.docx)\n[附件](资料/方案%20A.pdf)", "/Users/demo/产品经理"))
    .toEqual(["每周工作计划.docx","资料/方案 A.pdf"])
  expect(deliveryRefs("已生成 `C:\\项目\\新建 文件.xlsx`", "C:\\项目")).toEqual(["新建 文件.xlsx"])
  expect(deliveryRefs("~~~\n[a](x.md)\n~~~\n[a](../x.md) [b](%2e%2e/x.md) [c](https://host/work/x.pdf) /work2/x.md /work/.env.txt [d](附件/a/test.pdf) /other/work/x.pdf", "/work")).toEqual([])
})

it("新建和修改的成果带摘要，排除附件、临时文件、硬链接、无关文件和已有文件", async () => {
  const root = await mkdtemp(join(tmpdir(), "delivery-"))
  try {
    const put = (file: string, text = "abc") => writeFile(join(root,file),text)
    await put("模板.docx")
    await put("旧.xlsx")
    const finish = await beginDelivery(root)
    await mkdir(join(root,"附件"))
    for (const name of ["附件/用户.pdf","~$草稿.docx","输出.pdf","预览.png",".env.txt","debug.log","副本.md"]) await put(name)
    await link(join(root,"副本.md"),join(root,"副本2.md"))
    await put("旧.xlsx","changed")
    const files = await finish("已生成 输出.pdf 和 副本.md，更新了表格", [{kind:"edit",status:"completed",files:["旧.xlsx"]}])
    expect(files.map(f => f.path).sort()).toEqual(["旧.xlsx","输出.pdf"])
    expect(files.find(f=>f.path==="输出.pdf")).toMatchObject({size:3,sha256:"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"})
    const a = await beginDelivery(root), b = await beginDelivery(root)
    await put("其他.docx")
    expect(await a("已完成",[])).toEqual([])
    expect(await b("已完成",[])).toEqual([])
    const c = await beginDelivery(root)
    await put("周报.docx")
    expect(await c("已经做好了",[])).toEqual([{path:"周报.docx",size:3}])
  } finally { await rm(root,{recursive:true,force:true}) }
})

it("仅新本人回复的明确交付链接可跨目录，分卷并逐段校验", () => {
  const text = "[下载文件](/Users/demo/资料/周报%20A.docx)\n[下载文件](/work/a.txt)"
  expect(deliveryRefs(text, "/work")).toEqual(["a.txt"])
  expect(deliveryRefs(text, "/work", true)).toEqual(["/Users/demo/资料/周报 A.docx","a.txt"])
  expect(deliveryRefs("[下载文件](D:\\资料\\周报.pdf)", "C:\\work", true)).toEqual(["D:/资料/周报.pdf"])
  expect(externalDelivery("D:/资料/周报.pdf")).toEqual({root:"D:\\",path:"资料/周报.pdf"})
  for (const path of ["//server/share/a.txt","/a/../b.txt","/a/%2e%2e/b.txt","/a/.ssh/id_rsa.txt","/b/eabot_config/key.txt","/b/account.pem","https://host/a.pdf","D:/notes/a.txt"])
    expect(deliveryRefs("[下载文件]("+path+")","/work",true)).toEqual([])
  expect(deliveryRefs("/other/a.pdf\n> [下载文件](/a/b.txt)\n~~~\n[下载文件](/a/c.txt)\n~~~","/work",true)).toEqual([])
})
