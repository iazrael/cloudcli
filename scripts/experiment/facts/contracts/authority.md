# 跨端数据契约假设（冻结后，第1试点）
源码事实：server/shared/types.ts 由 REST/WS producer、存储到响应投影使用；src/shared/types.ts 在 API、UI hooks、React state 的 consumer 使用。双方已有 shared/protocol 作为真正 wire authority，却仍并列定义相同 Bot/IM 状态、模型目录、执行 task state 等别名。70b AST 逐 token 对照得到54组完全同形名称，其中 ImOpsMetricsSnapshot 虽直接同形，却引用两边形状不同的 ImWindowMetrics，不可移动；FileTreeSearchMatch 引用形状不同的 FileTreeNode，也留在原边界。宏观重复不是字段名字一样，而是同一生产 API 两套静态断言可能漂移；真正 runtime DTO/数据库与安全身份模型不可合并。
历史：git log --follow 追溯 shared 协议已经覆盖 WS/frame；Bot 和 IM 后加大量 domain wire types。上一轮未合入的 #118 曾试过44组，本实验从70b重新验证并扩展为52组闭合等价别名；不算叠加旧收益。
假设：去除每一组消费端或生产端重复声明，原公开两个 barrel re-export 完全保留，使 producer/consumer 只能引用同一静态 authority。预计只减约400–450个scc净有效行；不涉及运行时性能，因此不声称提速。若使运行时模块被额外导入、引擎复杂度逃移或静态依赖不等价即撤回。
证伪：同一AST/类型节点 token 对两基准定义和所有 re-export；递归引用必须属于同一 shared authority 或闭合别名，跨端不同约束保持；真实类型检查、公开差分、进程入口和最终性能门槛单独验证。
