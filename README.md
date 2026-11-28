# 器材事务脚本的范围冲突与凭条兑现

实体按柜号、格名和类别标识。只有模拟发放口接收操作才产生实体凭条。所有库存与回执均为合成。 begin 在同一局内使用当前库存。a-1 是操作 a 的首张凭条编号。独立情景从各自的初始库存开始。

plans 是工坊操作声明。defaults.json 提供每局的柜位与占用，episodes.json 按逻辑时间列出动作。phantom 使用 reserve 初始状态，bounds 使用 increase，closed 使用 closed。

## 本地运行

使用 Node.js 22，无需安装依赖。查看资料清单及文件字节数：

\`\`\`sh
node inspect-inputs.mjs
\`\`\`

也可以传入一个资料目录供检查。清单入口检查 UTF-8、空文件和 JSON 外层格式。源码示例可用编辑器查看。

\`\`\`sh
npm test
\`\`\`
