# WeITSM-MR 知识库

> MR 检视的项目知识积累（L2 热加载）：误报反馈、项目特有模式、历史驳回意见。
> 作者在群里驳回检视意见（"非问题"）时，新增条目到这里——下次检视不再误报。

## 历史误报反馈（不得再报）

- **国际化（MR 356 误报反馈，2026-11-18）**：项目使用 vue-i18n（`$t('xxx')` 翻译函数）且有专门接口获取后端配置——`$t()` / i18n 接口调用是正常模式，**不得作为"国际化缺失/硬编码"风险上报**。


- [误报] [Intelligence_Operation_Service/eops/heds_eOps/heds-eops-config-management#706 pom.xml:92#22f816eb3bf1a52440616655ce59b7be7d70c195]（medium）pom.xml:92
  - MR链接：https://codehub-g.huawei.com/Intelligence_Operation_Service/eops/heds_eOps/heds-eops-config-management/merge_requests/706
  - 检视意见链接：https://codehub-g.huawei.com/Intelligence_Operation_Service/eops/heds_eOps/heds-eops-config-management/merge_requests/706#note_22f816eb3bf1a52440616655ce59b7be7d70c195
  - 问题：⚠️ 🟡 medium risk **问题位置：** pom.xml:92 **问题描述：** 变更后 pom.xml 中 jackson.version=2.21.7（第92行）、jackson-databind.version=2.21
  - 代码：`（读取失败）`
  - 意见：⚠️ 🟡 medium risk **问题位置：** pom.xml:92 **问题描述：** 变更后 pom.xml 中 jackson.version=2.21.7（第92行）、jackson-databind.version=2.21
  - 作者回复：changed this line on [f7f27e95](https://codehub-g.huawei.com/Intelligence_Operation_Service/eops/heds_eOps/heds-eops-con
  - 更新：2026-11-19

- [误报] [Intelligence_Operation_Service/eops/heds_eOps/heds-eops-worker#530 pom.xml:61#248f387999f907693ec25348c5e88fd582fa4ae4]（medium）pom.xml:61
  - MR链接：https://codehub-g.huawei.com/Intelligence_Operation_Service/eops/heds_eOps/heds-eops-worker/merge_requests/530
  - 检视意见链接：https://codehub-g.huawei.com/Intelligence_Operation_Service/eops/heds_eOps/heds-eops-worker/merge_requests/530#note_248f387999f907693ec25348c5e88fd582fa4ae4
  - 问题：⚠️ 🟡 medium risk **问题位置：** pom.xml:61 **问题描述：** 本次新增 jackson-databind.version=2.21.8（pom.xml:61），并在 dependencyManagement
  - 代码：`（读取失败）`
  - 意见：⚠️ 🟡 medium risk **问题位置：** pom.xml:61 **问题描述：** 本次新增 jackson-databind.version=2.21.8（pom.xml:61），并在 dependencyManagement
  - 作者回复：非问题，小版本差异是兼容的
  - 更新：2026-11-19

- [误报] [Intelligence_Operation_Service/eops/heds_eOps/heds-eops-worker#530 pom.xml:404#18aff317f9076b149f8a8612716b90e8fb0d3dc4]（medium）pom.xml:404
  - MR链接：https://codehub-g.huawei.com/Intelligence_Operation_Service/eops/heds_eOps/heds-eops-worker/merge_requests/530
  - 检视意见链接：https://codehub-g.huawei.com/Intelligence_Operation_Service/eops/heds_eOps/heds-eops-worker/merge_requests/530#note_18aff317f9076b149f8a8612716b90e8fb0d3dc4
  - 问题：⚠️ 🟡 medium risk **问题位置：** pom.xml:404 **问题描述：** 原 jackson.module.version=2.18.4 被删除，jackson-module-jakarta-xmlbind-anno
  - 代码：`（读取失败）`
  - 意见：⚠️ 🟡 medium risk **问题位置：** pom.xml:404 **问题描述：** 原 jackson.module.version=2.18.4 被删除，jackson-module-jakarta-xmlbind-anno
  - 作者回复：非问题，与jackson核心版本一致
  - 更新：2026-11-19

- [误报] [IT_Environment_Control/engage-grc/orc-web-portal#357 src/plugins/autotestid.js:135#ed32563a83fcb50c210de3a20014d7a52674f04e]（medium）src/plugins/autotestid.js:135
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/engage-grc/orc-web-portal/merge_requests/357
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/engage-grc/orc-web-portal/merge_requests/357#note_ed32563a83fcb50c210de3a20014d7a52674f04e
  - 问题：⚠️ 🟡 medium risk **问题位置：** src/plugins/autotestid.js:135 **问题描述：** main.js 通过 app.use(autoTestId) 无条件注册插件，插件内部执行 app.mix
  - 代码：`（读取失败）`
  - 意见：⚠️ 🟡 medium risk **问题位置：** src/plugins/autotestid.js:135 **问题描述：** main.js 通过 app.use(autoTestId) 无条件注册插件，插件内部执行 app.mix
  - 作者回复：非问题 复检
  - 更新：2026-11-19

- [误报] [IT_Environment_Control/deploy/deployment-process#174 src/main/java/com/huawei/deployment/rules/service/impl/UserSearchServiceImpl.java:324#1e12b79fa05f8437585224abc0af83e5acbfadb6]（medium）src/main/java/com/huawei/deployment/rules/service/impl/UserSearchServiceImpl.java:324
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/deploy/deployment-process/merge_requests/174
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/deploy/deployment-process/merge_requests/174#note_1e12b79fa05f8437585224abc0af83e5acbfadb6
  - 问题：⚠️ 🟡 medium risk **问题位置：** src/main/java/com/huawei/deployment/rules/service/impl/UserSearchServiceImpl.java:324 **问题描述：
  - 代码：`（读取失败）`
  - 意见：⚠️ 🟡 medium risk **问题位置：** src/main/java/com/huawei/deployment/rules/service/impl/UserSearchServiceImpl.java:324 **问题描述：
  - 作者回复：非问题，解析失败会有详细报错打印；日志补充listDetail会导致日志长度过长，万人场景入参过于多
  - 更新：2026-11-20

- [误报] [IT_Environment_Control/deploy/deployment-process#174 src/main/java/com/huawei/deployment/rules/service/impl/UserSearchServiceImpl.java:324#04cea97cb9ad3c3705fbcca2b30d7b1f40700701]（medium）src/main/java/com/huawei/deployment/rules/service/impl/UserSearchServiceImpl.java:324
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/deploy/deployment-process/merge_requests/174
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/deploy/deployment-process/merge_requests/174#note_04cea97cb9ad3c3705fbcca2b30d7b1f40700701
  - 问题：⚠️ 🟡 medium risk **问题位置：** src/main/java/com/huawei/deployment/rules/service/impl/UserSearchServiceImpl.java:324 **问题描述：
  - 代码：`（读取失败）`
  - 意见：⚠️ 🟡 medium risk **问题位置：** src/main/java/com/huawei/deployment/rules/service/impl/UserSearchServiceImpl.java:324 **问题描述：
  - 作者回复：非问题，前端最后保存仅有确认按钮一次触发。
  - 更新：2026-11-20

- [误报] [IT_Environment_Control/Change_Control/change-xac#75 his-change-261129/change-service-261129/specs/trn-production/input.yaml:66#8be4a3ae4374142a3e0e5558ea7968ac2282df3f]（medium）his-change-261129/change-service-261129/specs/trn-production/input.yaml:66
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/Change_Control/change-xac/merge_requests/75
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/Change_Control/change-xac/merge_requests/75#note_8be4a3ae4374142a3e0e5558ea7968ac2282df3f
  - 问题：⚠️ 🟡 medium risk **问题位置：** his-change-261129/change-service-261129/specs/trn-production/input.yaml:66 **问题描述：** trn-prod
  - 代码：`（读取失败）`
  - 意见：⚠️ 🟡 medium risk **问题位置：** his-change-261129/change-service-261129/specs/trn-production/input.yaml:66 **问题描述：** trn-prod
  - 作者回复：trn是测试环境，一个环境分为灰度和正式，grey表示灰度，production是表示正式，非问题
  - 更新：2026-11-20

- [误报] [IT_Environment_Control/Change_Control/change-xac#75 his-change-261129/change-service-261129/templates/main.yaml:5#1b708d23fcd58a796888b524bdb1905f084f315b]（high）his-change-261129/change-service-261129/templates/main.yaml:5
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/Change_Control/change-xac/merge_requests/75
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/Change_Control/change-xac/merge_requests/75#note_1b708d23fcd58a796888b524bdb1905f084f315b
  - 问题：⚠️ 🔴 high risk **问题位置：** his-change-261129/change-service-261129/templates/main.yaml:5 **问题描述：** 本 MR 将 templates/applic
  - 代码：`（读取失败）`
  - 意见：⚠️ 🔴 high risk **问题位置：** his-change-261129/change-service-261129/templates/main.yaml:5 **问题描述：** 本 MR 将 templates/applic
  - 作者回复：非问题
  - 更新：2026-11-20

- [误报] [IT_Environment_Control/engage-grc/grc-xac#184 his-I25.3.0.0/grc-20261129/grc-task-service/templates/apiIntegration/attachments/integration/apiMall/api/data1.json:1#74c378c8aa2174c7d6ea239c22d7c6ed0abfe511]（medium）his-I25.3.0.0/grc-20261129/grc-task-service/templates/apiIntegration/attachments/integration/apiMall/api/data1.json:1
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/engage-grc/grc-xac/merge_requests/184
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/engage-grc/grc-xac/merge_requests/184#note_74c378c8aa2174c7d6ea239c22d7c6ed0abfe511
  - 问题：⚠️ 🟡 medium risk **问题位置：** his-I25.3.0.0/grc-20261129/grc-task-service/templates/apiIntegration/attachments/integration/
  - 代码：`（读取失败）`
  - 意见：⚠️ 🟡 medium risk **问题位置：** his-I25.3.0.0/grc-20261129/grc-task-service/templates/apiIntegration/attachments/integration/
  - 作者回复：这个是生成的唯一性id字段，实际无业务限制
  - 更新：2026-11-20

- [误报] [IT_Environment_Control/engage-grc/grc-xac#184 his-I25.3.0.0/grc-20261129/grc-common-yaml/30_i18n.yaml:1#609308b3c5beba74ff2a570cf560744425eb2c59]（medium）his-I25.3.0.0/grc-20261129/grc-common-yaml/30_i18n.yaml:1
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/engage-grc/grc-xac/merge_requests/184
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/engage-grc/grc-xac/merge_requests/184#note_609308b3c5beba74ff2a570cf560744425eb2c59
  - 问题：⚠️ 🟡 medium risk **问题位置：** his-I25.3.0.0/grc-20261129/grc-common-yaml/30_i18n.yaml:1 **问题描述：** 30_i18n.yaml 新增 test.i18n
  - 代码：`（读取失败）`
  - 意见：⚠️ 🟡 medium risk **问题位置：** his-I25.3.0.0/grc-20261129/grc-common-yaml/30_i18n.yaml:1 **问题描述：** 30_i18n.yaml 新增 test.i18n
  - 作者回复：我需要上传到代码仓然后随流水线出包测试
  - 更新：2026-11-20

- [误报] [IT_Environment_Control/engage-grc/grc-xac#184 his-I25.3.0.0/grc-20261129/grc-task-service/templates/api_mall/attachments/integration/apig/api-20260111_1.yaml:14#ae164eb3726425e966a2d9d10441280747966a4a]（medium）his-I25.3.0.0/grc-20261129/grc-task-service/templates/api_mall/attachments/integration/apig/api-20260111_1.yaml:14
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/engage-grc/grc-xac/merge_requests/184
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/engage-grc/grc-xac/merge_requests/184#note_ae164eb3726425e966a2d9d10441280747966a4a
  - 问题：⚠️ 🟡 medium risk **问题位置：** his-I25.3.0.0/grc-20261129/grc-task-service/templates/api_mall/attachments/integration/apig/a
  - 代码：`（读取失败）`
  - 意见：⚠️ 🟡 medium risk **问题位置：** his-I25.3.0.0/grc-20261129/grc-task-service/templates/api_mall/attachments/integration/apig/a
  - 作者回复：非问题
  - 更新：2026-11-20

- [误报] [IT_Environment_Control/engage-grc/engage-grc-common#61 pom.xml:181#3c4987fd0f4f404d6f9a9adc6f79aa4c80f1470a]（medium）pom.xml:181
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/engage-grc/engage-grc-common/merge_requests/61
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/engage-grc/engage-grc-common/merge_requests/61#note_3c4987fd0f4f404d6f9a9adc6f79aa4c80f1470a
  - 问题：⚠️ 🟡 medium risk **问题位置：** pom.xml:181 **问题描述：** 本次把 jalor-apiauth-sgov-provider-his3 替换为 jalor-webservice-support-sgov，
  - 代码：`（读取失败）`
  - 意见：⚠️ 🟡 medium risk **问题位置：** pom.xml:181 **问题描述：** 本次把 jalor-apiauth-sgov-provider-his3 替换为 jalor-webservice-support-sgov，
  - 作者回复：已验证过可以通过鉴权，不传的情况下是403.有对应请求头是200
  - 更新：2026-11-20

- [误报] [IT_Environment_Control/deploy/deployment-process#175 src/main/java/com/huawei/deployment/rules/service/impl/UserSearchServiceImpl.java:251#b1f7aa63906b8ac424ec851b50b493e2e6072043]（medium）src/main/java/com/huawei/deployment/rules/service/impl/UserSearchServiceImpl.java:251
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/deploy/deployment-process/merge_requests/175
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/deploy/deployment-process/merge_requests/175#note_b1f7aa63906b8ac424ec851b50b493e2e6072043
  - 问题：⚠️ 🟡 medium risk **问题位置：** src/main/java/com/huawei/deployment/rules/service/impl/UserSearchServiceImpl.java:251 **问题描述：
  - 代码：`Map<Integer, Map<Integer,Object>> rowMap = new HashMap<>();`
  - 意见：⚠️ 🟡 medium risk **问题位置：** src/main/java/com/huawei/deployment/rules/service/impl/UserSearchServiceImpl.java:251 **问题描述：
  - 作者回复：非问题
  - 更新：2026-11-20

- [误报] [IT_Environment_Control/engage-grc/itsm-wecode#893 src/views/access/onlineAccess.vue:134#539035ae2f08738da81f44c314656f396c0aceba]（medium）src/views/access/onlineAccess.vue:134
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/engage-grc/itsm-wecode/merge_requests/893
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/engage-grc/itsm-wecode/merge_requests/893#note_539035ae2f08738da81f44c314656f396c0aceba
  - 问题：⚠️ 🟡 medium risk **问题位置：** src/views/access/onlineAccess.vue:134 **问题描述：** 『您不是当前审批人，暂不支持查看』触发条件由旧版 !editable.value 改为 !
  - 代码：`（读取失败）`
  - 意见：⚠️ 🟡 medium risk **问题位置：** src/views/access/onlineAccess.vue:134 **问题描述：** 『您不是当前审批人，暂不支持查看』触发条件由旧版 !editable.value 改为 !
  - 作者回复：非问题 不在 ActiveApprovableNode 的判断条件中的阶段暂时无法在移动端处理，显示异常提示是合理的
  - 更新：2026-11-20

- [误报] [IT_Environment_Control/deploy/deploy-ui#192 src/views/index.vue:193#5b6945fce5a3c14e85dfa4c4d5fde9b3549bb141]（medium）src/views/index.vue:193
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/deploy/deploy-ui/merge_requests/192
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/deploy/deploy-ui/merge_requests/192#note_5b6945fce5a3c14e85dfa4c4d5fde9b3549bb141
  - 问题：⚠️ 🟡 medium risk **问题位置：** src/views/index.vue:193 **问题描述：** 功能性风险（三要素不全，触发依赖接口数据形态）：queryProductInfoAppid 返回 prodTreeLe
  - 代码：`flex-direction: column;`
  - 意见：⚠️ 🟡 medium risk **问题位置：** src/views/index.vue:193 **问题描述：** 功能性风险（三要素不全，触发依赖接口数据形态）：queryProductInfoAppid 返回 prodTreeLe
  - 作者回复：非问题
  - 更新：2026-11-20

- [误报] [IT_Environment_Control/deploy/deploy-ui#192 src/views/index.vue:206#7d55299d3f77d53d1379e466e6fd596af2075b86]（medium）src/views/index.vue:206
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/deploy/deploy-ui/merge_requests/192
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/deploy/deploy-ui/merge_requests/192#note_7d55299d3f77d53d1379e466e6fd596af2075b86
  - 问题：⚠️ 🟡 medium risk **问题位置：** src/views/index.vue:206 **问题描述：** 功能性风险（三要素不全，业务覆盖面不确定）：定位结果的 dimensionType 由 enterpriseId 二分
  - 代码：`dl,`
  - 意见：⚠️ 🟡 medium risk **问题位置：** src/views/index.vue:206 **问题描述：** 功能性风险（三要素不全，业务覆盖面不确定）：定位结果的 dimensionType 由 enterpriseId 二分
  - 作者回复：非问题
  - 更新：2026-11-20

- [误报] [IT_Environment_Control/deploy/deploy-ui#192 src/views/grayPolicyConfig/components/listConfig.vue:1160#e7314ad29f48acc03dac468e043765855babc81c]（medium）src/views/grayPolicyConfig/components/listConfig.vue:1160
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/deploy/deploy-ui/merge_requests/192
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/deploy/deploy-ui/merge_requests/192#note_e7314ad29f48acc03dac468e043765855babc81c
  - 问题：⚠️ 🟡 medium risk **问题位置：** src/views/grayPolicyConfig/components/listConfig.vue:1160 **问题描述：** 接口契约/需联调确认类：导入（parseFirst
  - 代码：`// 随 FormData 以 JSON 字符串字段放请求体`
  - 意见：⚠️ 🟡 medium risk **问题位置：** src/views/grayPolicyConfig/components/listConfig.vue:1160 **问题描述：** 接口契约/需联调确认类：导入（parseFirst
  - 作者回复：非问题
  - 更新：2026-11-20

- [误报] [IT_Environment_Control/deploy/deploy-ui#192 src/views/index.vue:224#fcdbb0c1e100fe5933be191f2eb4514bde9f2237]（medium）src/views/index.vue:224
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/deploy/deploy-ui/merge_requests/192
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/deploy/deploy-ui/merge_requests/192#note_fcdbb0c1e100fe5933be191f2eb4514bde9f2237
  - 问题：⚠️ 🟡 medium risk **问题位置：** src/views/index.vue:224 **问题描述：** 需联调确认的功能问题：入参仅 dimensionType+currentDimensionAllCodes（同构的 @
  - 代码：`textarea,`
  - 意见：⚠️ 🟡 medium risk **问题位置：** src/views/index.vue:224 **问题描述：** 需联调确认的功能问题：入参仅 dimensionType+currentDimensionAllCodes（同构的 @
  - 作者回复：非问题
  - 更新：2026-11-20
## 坏味道典型案例（已确认功能风险，供参考）

> 与上面「历史误报反馈」语义**相反**：这些是**已确认的功能风险**，同类问题**应当报告**（可参考其报法与深度）。
> 由 bot 在检视/复检时自动归档（问题代码、上下文、检视意见、作者回复）。

- [坏味道] [IT_Environment_Control/Change_Control/heds-eops-web#354 src/views/createChange/components/StepConTitle.vue:58]（high）src/views/createChange/components/StepConTitle.vue:58
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/Change_Control/heds-eops-web/merge_requests/354
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/Change_Control/heds-eops-web/merge_requests/354#note_b44bdda3c0a0beb617ebc49aebd3d0b4985eeddd
  - 问题：⚠️ 🔴 high risk **问题位置：** src/views/createChange/components/StepConTitle.vue:58 **问题描述：** 【验证证据】yarn.lock 锁定 @aurora/vue3
  - 代码：`<aui-radio`
  - 意见：⚠️ 🔴 high risk **问题位置：** src/views/createChange/components/StepConTitle.vue:58 **问题描述：** 【验证证据】yarn.lock 锁定 @aurora/vue3
  - 作者回复：暂无
  - 更新：2026-11-18

- [坏味道] [IT_Environment_Control/Change_Control/change-xac#75 his-change-261129/change-service-261129/templates/main.yaml:5]（high）his-change-261129/change-service-261129/templates/main.yaml:5
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/Change_Control/change-xac/merge_requests/75
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/Change_Control/change-xac/merge_requests/75#note_1b708d23fcd58a796888b524bdb1905f084f315b
  - 问题：⚠️ 🔴 high risk **问题位置：** his-change-261129/change-service-261129/templates/main.yaml:5 **问题描述：** 本 MR 将 templates/applic
  - 代码：`（读取失败）`
  - 意见：⚠️ 🔴 high risk **问题位置：** his-change-261129/change-service-261129/templates/main.yaml:5 **问题描述：** 本 MR 将 templates/applic
  - 作者回复：非问题 | 已处理
  - 更新：2026-11-20

- [坏味道] [IT_Environment_Control/Change_Control/change-xac#75 his-change-261129/change-service-261129/templates/main.yaml:14]（high）his-change-261129/change-service-261129/templates/main.yaml:14
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/Change_Control/change-xac/merge_requests/75
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/Change_Control/change-xac/merge_requests/75#note_e5aab6339218adb386d8db6e1a6448eb41977618
  - 问题：⚠️ 🔴 high risk **问题位置：** his-change-261129/change-service-261129/templates/main.yaml:14 **问题描述：** 本迭代 templates 下只新增了 ap
  - 代码：`（读取失败）`
  - 意见：⚠️ 🔴 high risk **问题位置：** his-change-261129/change-service-261129/templates/main.yaml:14 **问题描述：** 本迭代 templates 下只新增了 ap
  - 作者回复：非问题 | 已修改 | changed this line on [bd68eb83](https://codehub-g.huawei.com/IT_Environment_Control/Change_Control/change-xa
  - 更新：2026-11-20

- [坏味道] [IT_Environment_Control/Change_Control/change-xac#75 his-change-261129/change-service-261129/templates/main.yaml:125]（high）his-change-261129/change-service-261129/templates/main.yaml:125
  - MR链接：https://codehub-g.huawei.com/IT_Environment_Control/Change_Control/change-xac/merge_requests/75
  - 检视意见链接：https://codehub-g.huawei.com/IT_Environment_Control/Change_Control/change-xac/merge_requests/75#note_ca90534795bda6f9552987270257003f6aaa1bdb
  - 问题：⚠️ 🔴 high risk **问题位置：** his-change-261129/change-service-261129/templates/main.yaml:140 **问题描述：** manifest.yaml 第 10-11
  - 代码：`（读取失败）`
  - 意见：⚠️ 🔴 high risk **问题位置：** his-change-261129/change-service-261129/templates/main.yaml:140 **问题描述：** manifest.yaml 第 10-11
  - 作者回复：非问题 | changed this line on [82f38995](https://codehub-g.huawei.com/IT_Environment_Control/Change_Control/change-xac/merg
  - 更新：2026-11-20
