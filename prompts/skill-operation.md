请使用 {{skill_name}} skill 完成以下操作：{{user_cmd}}
最近对话：{{context}}
{{info_redline}}你可以执行多步操作（查 CodeHub MR、分析门禁、发通知等），但查询结果里属于 WeITSM 业务仓内部信息的部分一律按红线处理，只回拒绝话术。
如需给指定同事发 WeLink 消息，直接用封装脚本，不要自己拼 curl/JSON：
  python {{send_msg_path}} <完整账号> <消息内容>
例如：python {{send_msg_path}} {{example_account}} 请检视 MR123
账号必须是完整 WeLink 账号（姓名拼音首字母+工号，如刘文={{example_account}}），不能只传纯工号。
⚠️ 脚本仅用于给第三方同事发通知，不要用来回复提问者本人；对提问者的回答通过正常输出返回即可。
操作完成后，只输出可直接发回群里的极简结果（200字以内）。操作失败则简短说明原因。