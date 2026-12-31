# 超级助理对话组件

此目录是通过 [UI Stacks](https://uistacks.dev/) 官方 MCP 获取的 Pro 组件源码，供本应用内的超级助理聊天使用。各文件首行记录原组件地址。更新时按同名组件获取官方版本，逐项合并下表中的适配，保留来源标注。不要把这些源码发布为独立的组件包。

| 组件 | 在超级助理中的用途与适配 |
| --- | --- |
| `StarterCards`、`Suggestions` | 根据空间能力提供示例，浮窗用行，宽屏用卡片。选择只回填输入框。 |
| `Message` | 保留用户原文，助理正文和附件交给平台组件处理。 |
| `PromptComposerDocked` | 使用受控文本、附件和工具槽，沿用平台输入法、提交、停止与文件流程。省去独立上传、语音和发送队列。 |
| `ThinkingState` | 接收实际排队、执行或备用模型状态。计时表示当前等待界面已显示的时长。 |
| `ToolCall` | 展示执行中、成功、失败及已有回执字段。其他状态交给原有 `PluginCall`。 |
| `ApprovalRequest` | 平台提供核对内容和结果，只允许本次确认或取消。已失效时由平台提供取消入口。 |
| `CitationRow` | 只负责来源计数和展开，内容使用已有项目、任务及简报组件。 |
| `ContextMeter` | 在上下文弹层中使用分项容量条，沿用平台估算结果和缓存统计。 |

文字按需汉化，卡片和输入区使用 `.assistant-window` 内的主题变量。动效依赖 `motion/react`。对话以外的界面不引入本目录。接口、会话、草稿、权限和业务决策由 `../assistant-chat/` 及原有业务模块负责。维护时执行 `apps/web/src/ui-conventions.test.ts` 和 `../assistant-chat/assistant-chat.test.ts`，并在隔离预览中检查浅色、深色、窄屏、全屏和减少动态效果。
