# WeITSM-MR 知识库

> MR 检视的项目知识积累（L2 热加载）：误报反馈、项目特有模式、历史驳回意见。
> 作者在群里驳回检视意见（"非问题"）时，新增条目到这里——下次检视不再误报。

## 历史误报反馈（不得再报）

- **国际化（MR 356 误报反馈，2026-11-18）**：项目使用 vue-i18n（`$t('xxx')` 翻译函数）且有专门接口获取后端配置——`$t()` / i18n 接口调用是正常模式，**不得作为"国际化缺失/硬编码"风险上报**。
- [MR Intelligence_Operation_Service/eops/heds_eOps/heds-eops-config-management#706 2026-11-19] changed this line on [f7f27e95](https://codehub-g.huawei.com/Intelligence_Operation_Service/eops/heds_eOps/heds-eops-config-management/merge_requests/706/diffs?commit_id=f7f27e95686409a3c13036cca675fd
- [MR Intelligence_Operation_Service/eops/heds_eOps/heds-eops-worker#530 2026-11-19] 非问题，小版本差异是兼容的
- [MR Intelligence_Operation_Service/eops/heds_eOps/heds-eops-worker#530 2026-11-19] 非问题，与jackson核心版本一致
- [MR IT_Environment_Control/engage-grc/orc-web-portal#357 2026-11-19] 非问题 复检
- [MR IT_Environment_Control/deploy/deployment-process#174 2026-11-20] 非问题，解析失败会有详细报错打印；日志补充listDetail会导致日志长度过长，万人场景入参过于多
- [MR IT_Environment_Control/deploy/deployment-process#174 2026-11-20] 非问题，前端最后保存仅有确认按钮一次触发。
- [MR IT_Environment_Control/Change_Control/change-xac#75 2026-11-20] trn是测试环境，一个环境分为灰度和正式，grey表示灰度，production是表示正式，非问题
- [MR IT_Environment_Control/Change_Control/change-xac#75 2026-11-20] 非问题
- [MR IT_Environment_Control/engage-grc/grc-xac#184 2026-11-20] 这个是生成的唯一性id字段，实际无业务限制
- [MR IT_Environment_Control/engage-grc/engage-grc-common#61 2026-11-20] 已验证过可以通过鉴权，不传的情况下是403.有对应请求头是200
- [MR IT_Environment_Control/engage-grc/grc-xac#184 2026-11-20] 我需要上传到代码仓然后随流水线出包测试
- [MR IT_Environment_Control/engage-grc/grc-xac#184 2026-11-20] 非问题
