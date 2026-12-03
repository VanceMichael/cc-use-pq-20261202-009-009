// 馆际移交办理入口模块。实现集中在 transfer.ts（与馆藏签收、凭单、停用确认同处），
// 这里以 handover 命名再导出全部移交办理 API 与别名，供办理入口和测试按业务名称引用。
export * from './transfer.js';
