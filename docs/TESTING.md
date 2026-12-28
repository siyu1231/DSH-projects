# 测试报告（2026-11-16）

> 历史记录：下面的数字和走查对应当时的版本。当前仓库的节点测试范围、Node 24 检查和 CI 见 [docs/agents/guardrails.md](agents/guardrails.md)；当前 `npm test` 只跑常规插件单测，不再默认包含两个可选的旧设备桥测试。隔离 Web 验收见 [docs/VERIFY.md](VERIFY.md)。

结论：521 项自动化测试全部通过（Linux，2026-11-20；macOS 上一次全过是 2026-11-16）。端到端走查记下的 28 条里，22 条已修，1 条改过但还有残留（第 20 条），2 条确认不是缺陷，3 条是有意的设计。代码定版后又从全新安装走了一遍，记下 7 条，复查时又发现 1 条，都已处理，其中 1 条只对新建的项目生效。下面逐条写了怎么验的，没验到的单独列出。

## 怎么跑

```sh
# 仓库根目录，Node ^24.22.3 || >=26.13.1
npm ci
npm install --prefix plugin --no-package-lock
npm run check                 # lint + verify 自测 + 常规插件单测 + diff check
# 只跑常规插件单测（约 1 分钟）：npm --prefix plugin run test:unit
```

## 自动化测试：521 项
