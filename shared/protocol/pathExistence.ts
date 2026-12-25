/** 批量路径探测中的单项；id 用于结果对位，相对路径必须携带 projectId。 */
export type PathExistenceRequest = {
  id: string;
  path: string;
  projectId?: string;
};

/** 路径探测命中时的文件系统条目类型，供前端区分编辑器打开与文件树展开。 */
export type PathExistenceKind = 'file' | 'directory';

/** 单条路径的探测结论；status 沿用 HTTP 语义：200 可读、404 不存在、403 超出可读范围、400 无法解析。 */
export type PathExistenceResult = {
  id: string;
  status: number;
  /** 仅 status === 200 时返回；目录仅在当前项目根内放行，项目外目录直接返回 403。 */
  kind?: PathExistenceKind;
};
