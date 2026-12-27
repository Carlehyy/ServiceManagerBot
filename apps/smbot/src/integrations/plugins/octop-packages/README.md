# Octop 市场原包

来源为 [Octop 官方市场目录](https://octop.cloud/api/market/plugins) 各版本的 `download_url`，格式为 `https://download.octop.cloud/octop/market/plugins/{id}/{version}/{id}-{version}.zip`。保留上游原始字节及包内声明。这里仅供已鉴权的下载接口读取，平台不执行包内代码。

更新时核对 [登记版本和 SHA-256](../octop.ts)，保持每个版本的文件名与清单一致。构建时复制到服务端目录，不放入 Web 静态资源。运行 `npx vitest run apps/smbot/tests/personal-plugins.test.ts` 复核下载、完整性与重新识别。
