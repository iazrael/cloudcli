import type { ComponentProps } from 'react';

import FileTreeNode from '@/modules/file-tree/FileTreeNode';

type RowProps = ComponentProps<typeof FileTreeNode>;
type FileTreeListProps = Omit<RowProps, 'item' | 'level'> & { items: RowProps['item'][] };

/** Rendered by FileTreeBody to lay out the tree rows for the active view mode. */
export default function FileTreeList({
  items,
  ...rowProps
}: FileTreeListProps) {
  return (
    <div>
      {items.map((item) => (
        <FileTreeNode key={item.path} item={item} level={0} {...rowProps} />
      ))}
    </div>
  );
}
