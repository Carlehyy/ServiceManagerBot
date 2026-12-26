import { useEffect } from 'react'
import { hotkeysCoreFeature, syncDataLoaderFeature, type FeatureImplementation } from '@headless-tree/core'
import { useTree } from '@headless-tree/react'
import { ChevronsLeft, Folder, FolderOpen, Pencil } from 'lucide-react'
import { Tree, TreeItem, TreeItemLabel } from '@/components/reui/tree'
import { Button } from '@/components/ui/button'
import { expandedFolderPaths, type folderTree } from './detailFlow'

type Folders = ReturnType<typeof folderTree>
const pathId = (path: string) => '/' + path

// Keep disclosure independent of navigation. Headless Tree handles arrow keys;
// the native tree item button activates the path with Enter or Space.
const folderNavigation: FeatureImplementation = {
  key: 'folderNavigation',
  itemInstance: {
    isSelected: ({ tree, itemId }) => tree.getState().selectedItems[0] === itemId,
    getProps: ({ item, prev }) => ({
      ...prev?.(),
      'aria-selected': item.isSelected(),
      onClick: (event: MouseEvent) => {
        item.setFocused()
        if (item.isFolder() && event.target instanceof Element && event.target.matches('[data-slot="tree-item-label"]')) {
          if (item.isExpanded()) item.collapse()
          else item.expand()
        } else item.primaryAction()
      },
    }),
  },
}

export function Directory({ tree: folders, folder, choose, close, rename }: {
  tree: Folders
  folder: string
  choose: (path: string) => void
  close: () => void
  rename?: (path: string) => void
}) {
  const root = folders.get('')!
  const tree = useTree({
    rootItemId: 'root',
    initialState: { expandedItems: expandedFolderPaths(folder).map(pathId), focusedItem: pathId(folder) },
    state: { selectedItems: [pathId(folder)] },
    dataLoader: {
      getItem: id => folders.get(id.slice(1)) ?? root,
      getChildren: id => id === 'root' ? ['/'] : folders.get(id.slice(1))?.children.map(pathId) ?? [],
    },
    getItemName: item => item.getItemData().name,
    isItemFolder: item => item.getItemData().children.length > 0,
    onPrimaryAction: item => choose(item.getId().slice(1)),
    features: [syncDataLoaderFeature, hotkeysCoreFeature, folderNavigation],
  })
  useEffect(() => {
    tree.rebuildTree()
  }, [tree, folders])
  useEffect(() => {
    for (const parent of expandedFolderPaths(folder)) {
      const ancestor = tree.getItemInstance(pathId(parent))
      if (ancestor.isFolder() && !ancestor.isExpanded()) ancestor.expand()
    }
    tree.getItemInstance(pathId(folder)).setFocused()
  }, [tree, folder])
  return (
    <aside className="flex min-w-0 flex-col gap-2 border-b pb-3 md:min-h-[calc(100dvh-13rem)] md:border-r md:border-b-0 md:pe-3">
      <div className="flex items-center gap-2 ps-2">
        <h2 id="knowledge-directory" className="text-sm font-medium">文档目录</h2>
        <span className="flex-1 text-xs text-muted-foreground tabular-nums">{root.count} 份</span>
        <Button type="button" variant="ghost" size="icon" aria-label="收起目录" title="收起目录" onClick={close}>
          <ChevronsLeft aria-hidden />
        </Button>
      </div>
      <Tree tree={tree} indent={16} aria-labelledby="knowledge-directory" className="max-h-64 min-w-0 overflow-auto md:max-h-[calc(100dvh-16rem)]">
        {tree.getItems().map(item => {
          const path = item.getId().slice(1)
          const row = folders.get(path)
          if (!row) return null
          const Icon = !path || item.isExpanded() ? FolderOpen : Folder
          return (
            <div className="group flex min-w-0 items-center" key={item.getKey()} role="none">
              <TreeItem item={item} type="button" title={path || row.name} className="min-w-0 flex-1 text-left">
                <TreeItemLabel className="bg-transparent">
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <Icon aria-hidden className={item.isSelected() ? 'size-4 text-primary' : 'size-4 text-muted-foreground'} />
                    <span className="min-w-0 flex-1 truncate">{row.name}</span>
                    <span className="text-xs text-muted-foreground tabular-nums">{row.count}</span>
                  </span>
                </TreeItemLabel>
              </TreeItem>
              {rename && path ? <Button variant="ghost" size="icon-xs" aria-label={'重命名文件夹 ' + path}
                className="shrink-0 pointer-fine:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                onClick={() => rename(path)}><Pencil /></Button> : rename && <span className="size-6 shrink-0" />}
            </div>
          )
        })}
      </Tree>
    </aside>
  )
}
