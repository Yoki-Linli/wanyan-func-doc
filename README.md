# dsh-wanyan-func-doc · 功能进展文档

给 DSH 用：**新项目自动建功能文档，每轮结束自动记一条。**

## 它做什么

两件事，互相独立：

1. **建文档**：一个工作目录里还没有 `docs/FUNCTIONS.md` 时，自动建骨架。
   - 会话创建时检查一次
   - 每个 step 开头再检查一次（覆盖「中途 cd 到新项目」）
2. **记一轮**：每轮收尾时往文档追加一条，记三件事——
   **完成了哪些功能** / **完成了哪些内容** / **完善了什么功能**。

## 两条轨道

| 轨道 | 谁写 | 一定发生吗 | 写什么 |
|---|---|---|---|
| 语义 | 模型调 `update_func_doc` | 否（依赖模型遵守规则） | 人话的功能条目 |
| 机械 | 插件自己在 `agent/turn-stopping` 写 | 是 | 本轮几次工具调用、动了哪些文件、耗时 |

两条轨道落在**同一个条目**里，用 `<!-- turn:N -->` 对齐：
- 模型先写语义 → 插件收尾时补机械行进同一条目
- 插件先写机械 → 模型写语义时把机械行保留，不覆盖
- 同一轮重复调用 `update_func_doc` → 更新该条目，不重复追加
- 只补某一栏 → 没传的栏继承旧值，**不会被清成「—」**

## 文档长什么样

```markdown
## 时间线
### 2026-11-07 15:15 · 会话 f2f9adf9 · 第 1 轮 <!-- turn:1 -->
- **完成的功能**：
  - 新项目自动建功能进展文档
  - 每轮结束自动追加一条记录
- **完成的内容**：
  - wanyan-func-doc/index.js（插件主体，零外部依赖）
- **完善的功能**：
  - 修掉 effectOf 里的无效标签与嵌套错乱
- 机械记录 <!-- mech:1 -->：本轮 76 次工具调用；改动 index.js、package.json；耗时约 15 分 27 秒

补充说明（可选）
```

## 配置

写在 profile 的 `cordis.patch.yml` 里：

```yaml
- insert:
    - id: wanyan-func-doc
      name: "dsh-wanyan-func-doc"
      config:
        docPath: docs/FUNCTIONS.md   # 相对工作目录；绝对路径则固定那一份
        ensureOnCreate: true         # 新项目自动建骨架
        recordEveryTurn: true        # 每轮自动记一条
        skipSubagents: true          # 子智能体/Team 成员不写，避免多份污染
        promptRule: true             # 系统提示里强制规定收尾要更新
```

**不导出 Config schema**：本插件是 `link:` 安装，解析不到 `@deepseek-ai/schemastery`，
导出个 null 反而会让整行激活失败。所以面板里没有表单，改配置要直接改 patch。

## 装/卸

装（已在用）：
```bash
# 用 plugin_manager install_bundle，target 传本目录
```

改完源码**不用重装**（link 安装），但要**重启 DSH** 才换新 JS 模块。

## 自测

```bash
node selftest.mjs
```
9 项断言：建骨架、语义写入、机械并入、去重、同轮合并、跨轮追加、
提示段注册、pre-step 放行、切目录补建。

## 已知边界

- 子代理会话默认不写文档（`skipSubagents: true`）。
- 文档超过 512 KiB 后只追加、不做条目内合并（防空文件拖慢每轮）。
- 判定「改动了哪个文件」靠工具名 + 参数里的路径键；走 shell 写文件抓不到（会记成 0 文件，但调用次数仍计入）。
