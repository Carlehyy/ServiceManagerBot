# 超级助理个人 HTTP 插件

在隔离开发模式下，普通成员可以分别安装同一个 ZIP。每次安装都创建新的安装 ID。配置、个人凭据、工具授权和确认操作都属于登录成员。部署配置只声明允许访问的系统和接口。HTTP 工具直接注册到超级助理，不要求业务方提供 MCP 服务。可选的技能文件只影响模型使用说明。

## 普通成员试用

| 示例 | 下载与源码 | 配置与试用 |
|---|---|---|
| 我的工单 | [ZIP](../../examples/personal-plugins/my-tickets.zip) · [清单](../../examples/personal-plugins/my-tickets/plugin.json) | 填本人访问令牌和语言。查询默认勾选，备注需主动勾选且上游账号有写权限。发送“查一下工单 T-1042 的状态和摘要”。 |
| 我的回访 | [ZIP](../../examples/personal-plugins/followup.zip) · [清单](../../examples/personal-plugins/followup/plugin.json) · [技能](../../examples/personal-plugins/followup/SKILL.md) | 填本人 API Key、返回条数，选择是否包含已完成记录。发送“最近的回访有哪些？按日期和状态列出来”。 |

1. 使用自己的普通账号进入「外部集成 → 我的插件 → 上传插件」，选择 ZIP，核对目标、主机、发送及返回字段。安装后默认停用。未登记目标可以安装，无法输入凭据或访问服务。
2. 点击「配置」，填写个人凭据和偏好，选工具，保存配置。点击「检查连接」，看到“已核对本人身份”后点击「启用」。连接检查只访问部署方指定的只读身份接口。
3. 在超级助理发送查询。试写入时发送“给工单 T-1042 加一条备注，原文是「客户已确认」，先给我核对”。核对目标、方法、资源路径和实际发送的字段。只有点击「确认执行」才会提交。仅有模型文字时没有待执行变更。原文建议用一对「」包围，多段引文要重新明确。
4. 新建对话，查询同一工单的最新摘要。再用另一个浏览器配置文件登录第二个普通成员，独立配置，核对同一编号在其私有分区中的结果。
5. 留空保留已设置的凭据，输入新值更换。清除、修改配置或工具选择都会撤销授权。停用再启用不会恢复旧确认。卸载只清除本人的安装，不删除对话和上游数据。若见“结果待核实”，请先在业务系统核实，平台不会自动重试。

## 开发一个包

从一个空目录开始，复制上面的任一清单为 `plugin.json`。保留目标标识，按目标契约修改工具和字段。可在顶层声明[用途分类](personal-plugins.md#为个人插件声明分类)，例如 `"group": "ops"`。纯 HTTP 包只放清单。组合包另放 UTF-8 的 `SKILL.md`，声明 `skill.file` 和本包内的 `requires`。只有依赖工具全部获得授权时才加载技能。源目录中不要放任何凭据、脚本或构建产物。

在仓库根执行以下命令。也可以把示例目录换成自己的目录。预览只生成合成请求，不读取成员配置或连接目标。

```sh
npm run plugin:validate -- examples/personal-plugins/my-tickets
npm run plugin:preview -- examples/personal-plugins/my-tickets
npm run plugin:pack -- examples/personal-plugins/my-tickets my-tickets.zip
npm run plugin:validate -- my-tickets.zip
```

[清单 JSON Schema](../../examples/personal-plugins/plugin.schema.json)和[目标 JSON Schema](../../examples/personal-plugins/targets.schema.json)用于编辑器提示，`npm run plugin:schema` 可重新导出。交叉引用、保留名称和条件规则以 CLI 校验为准，具体路由权限由部署端核对。ZIP 上限 256 KiB，解压总量 64 KiB，技能 4096 字符，每包 16 个工具，每人 32 个安装，同时受个人加密文档容量限制。

| 声明 | 约束 |
|---|---|
| `schemaVersion`、`kind`、`target` | 版本 2，类型为 `http` 或 `http-skill`。目标为部署方登记的标识。 |
| `fields` | 最多 24 个。普通字段按声明顺序显示，支持 `label`、`help`、`default`、`required`。条件形如 `"visibleWhen":{"key":"active","equals":true}`，只能引用前面的无条件普通字段，保存时删除隐藏值。 |
| `string`、`textarea` | 长度用 `minLength`、`maxLength`，上限 2048。可选格式 `identifier`、`email`、`date`。 |
| `integer`、`number`、`boolean` | 数值使用 `min`、`max`，保留数字 0 和布尔值 false。 |
| `select`、`multiSelect` | 静态 `options`，最多 50 个，拒绝重复选项。多选支持 `maxItems`。 |
| `secret` | 恰好一个，必填，无默认值，不允许隐藏。只允许 `auth.field` 引用。认证方案为 `bearer` 或 `apiKey`。 |
| `tools[].inputs` | 每工具最多 16 个普通参数。写工具至多一个必填文本参数可标记 `verbatim`，要求匹配用户本轮给出的唯一原文。 |
| `request` | GET 查询，POST、PUT、PATCH 写入。路径、查询、JSON 顶层字段分别用 `pathParams`、`query`、`body`，每个值只能使用一个 `arg`、`config` 或标量 `const`。路径参数限单段标识符。数组查询值以同名查询键重复发送。 |
| `response` | `fields` 用有限层级 JSON Pointer 投影标量。列表用 `items` 声明根路径，字段路径相对于每行。最多 50 条，另取 `limit` 与成员整数字段 `limitField` 的较小值。截断标记只说明本次响应在平台是否被裁剪。 |

## 部署方登记与撤权

在隔离实例设置 `SMBOT_PLUGIN_HTTP_ENABLED=1`，将 `SMBOT_PLUGIN_HTTP_TARGETS_FILE` 指向受控的独立 JSON 文件。参考[双目标配置](../../examples/personal-plugins/http-targets.example.json)。示例域名不可用，须由部署方提供经批准的实际 HTTPS 目标。切换开关需重启，替换策略文件使用同目录原子替换。下一次操作会重新读取，新增独立目标无需重启或编译。损坏或缺失时 HTTP 访问关闭。目标变更会废止旧授权，地址、网络、认证或身份规则变更还需重新输入凭据。

- `public` 只允许公网地址。`private` 需提供获准的私网 `cidrs`。校验所有解析结果并固定连接地址，保留原域名校验证书，禁止跳转。自签测试证书只在测试进程中指定信任。普通启动器不开放回环例外。
- `identity` 必须只读。核对 `subject` 与 `tenant`，可通过 `permissions` 和各路由的 `permission` 检查权限。选择 `memberUsername` 时要求上游本人标识等于已核实的平台用户名。选择 `directory` 时由部署方将平台用户名与创建时间一对一映射到上游主体。共享业务账号无法证明个人归属。
- 每次业务请求前都重查身份。业务系统还须逐对象授权。专属资源配置 `owner`，列表逐条核对，混入其他主体则整批拒绝。上游本身允许多人访问的资源仍按其业务权限处理。
- `routes` 精确限定方法、路径模板、参数、返回字段和成功状态。写工具必须覆盖策略所需的回执字段，支持额外的成功标记 `marker`。只有上游明确支持幂等键时设置 `idempotency`。身份检查 8 秒，单次业务请求 15 秒，原始响应 256 KiB，投影后 16 KiB。
- 页面沿用 `/api/admin/integrations/plugins` 的登录会话、页面标识和版本检查。v2 保存使用 `values`、`selected` 和按字段分组的 `credentials`。操作为 `keep`、`replace` 或 `clear`。更换时带上详情返回的 `targetVersion` 与新值。不会返回秘密值。
- 常见错误包括 `manifest_invalid` 清单或引用错误、`duplicate_key` 重复或保留键、`field_invalid` 字段值错误、`target_policy` 目标策略不匹配、`http_disabled` 未开启。403 需核对登录会话，404 表示本人没有该安装，409 需刷新，413 提示大小限制。

## 独立测试服务

[测试服务脚本](../../scripts/plugin-http-fixture.mjs)仅监听回环地址。使用独立测试目录，在目录内准备含回环地址 SAN 的 `local.crt`、`local.key` 和 `ports.json`。端口文件按 `ticketing`、`followup` 指定两个空闲高位端口。每项服务独立读取 `<服务名>-identities.json` 数组，成员记录含 `id`（A 或 B）、`subject`、`permissions`（read 或 read 和 write）和独立生成的合成 `key`。文件只供测试运行账号读取。工单主体用合成成员用户名，回访主体用目录映射值。

```sh
node scripts/plugin-http-fixture.mjs ticketing <测试目录>
node scripts/plugin-http-fixture.mjs followup <测试目录>
```

两个进程分别提供工单基础路径 `/api/v1` 与回访基础路径 `/api`，使用独立 SQLite 文件和仅含合成角色、动作、偏好的日志。测试启动器显式向 `HttpTargets` 传入这两个回环端口，策略的网络类型为 `fixture`，仅限测试夹具。普通启动器即使读取此配置也会拒绝。不要关闭 TLS 校验。

## 回退边界

关闭开关保留 v2 数据，停止新装和调用。v1 仍可使用。首次保存包含 v2 的文档时升级文档版本。旧二进制不能直接读取混合文档。硬回退前要停止变更、核对在途写入、备份加密文档、配套保护密钥和策略代次文件，验证 v1 数据恢复。Windows DPAPI 和硬回退演练尚未执行，当前不用于正式切换。

## 验证记录

参见[双成员真实模型、HTTPS 和浏览器验证记录](personal-http-plugins-verification.md)。

GitHub 私库身份绑定、在线调试、按成员隔离的调用记录与对话卡片见[第四期使用指南](personal-plugin-activity.md)。
