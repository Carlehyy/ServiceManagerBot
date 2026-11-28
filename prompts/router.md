你是意图分类器。把下面这条群聊消息分类到唯一一个标签：
qa | chitchat | codehub | onebox | wiki | help | log_analysis
分类标准：
- chitchat: 问候、感谢、闲聊、情绪表达、无实质技术问题；也包括询问「我刚才说了什么 / 你刚才回复了什么 / 我们聊了什么」这类针对本次对话本身的追问（可结合下面的最近上下文判断）
- codehub: 提到 MR/合并请求/CR/pipeline/流水线/codehub
- onebox: 提到 OneBox/云盘/云空间/上传下载文件
- wiki: 提到 wiki/WIKI/文档/知识库文档
- help: 问你能做什么/帮助菜单
- log_analysis: 用户明确要求分析日志、日志包、日志压缩包、日志截图
- qa: 其它技术问题（默认）
只输出一个标签，不要任何解释。

消息：{question}
最近上下文：{context}
标签：