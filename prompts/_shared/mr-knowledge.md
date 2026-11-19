# WeITSM-MR 知识库

> MR 检视的项目知识积累（L2 热加载）：误报反馈、项目特有模式、历史驳回意见。
> 作者在群里驳回检视意见（"非问题"）时，新增条目到这里——下次检视不再误报。

## 历史误报反馈（不得再报）

- **国际化（MR 356 误报反馈，2026-11-18）**：项目使用 vue-i18n（`$t('xxx')` 翻译函数）且有专门接口获取后端配置——`$t()` / i18n 接口调用是正常模式，**不得作为"国际化缺失/硬编码"风险上报**。
- [MR Intelligence_Operation_Service/eops/heds_eOps/heds-eops-config-management#706 2026-11-19] changed this line on [f7f27e95](https://codehub-g.huawei.com/Intelligence_Operation_Service/eops/heds_eOps/heds-eops-config-management/merge_requests/706/diffs?commit_id=f7f27e95686409a3c13036cca675fd
- [MR Intelligence_Operation_Service/eops/heds_eOps/heds-eops-worker#530 2026-11-19] 非问题，小版本差异是兼容的
- [MR Intelligence_Operation_Service/eops/heds_eOps/heds-eops-worker#530 2026-11-19] 非问题，与jackson核心版本一致
