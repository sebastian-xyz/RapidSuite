import { useEffect, useRef } from 'react';

import type { OpenMenu } from '../stores/appsStore';
import type { AppId, AppStatus } from '../types/apps';
import { AppRow } from './AppRow';

interface WorkflowListProps {
  apps: AppStatus[];
  openMenu: OpenMenu | null;
  onTileClick: (app: AppStatus) => void;
  onToggleMoreMenu: (id: AppId) => void;
  onGet: (id: AppId) => void;
  onSetPath: (id: AppId) => void;
  onResetPath: (id: AppId) => void;
  onCloseMenu: () => void;
}

/** Ordered list of the five workflow steps with outside-click dismissal for active row menus. */
export function WorkflowList({
  apps,
  openMenu,
  onTileClick,
  onToggleMoreMenu,
  onGet,
  onSetPath,
  onResetPath,
  onCloseMenu,
}: WorkflowListProps) {
  const listRef = useRef<HTMLOListElement>(null);

  useEffect(() => {
    if (!openMenu) {
      return;
    }

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) {
        return;
      }
      const openMenuEl = listRef.current?.querySelector('[role="menu"]');
      const triggerEl = listRef.current?.querySelector('[aria-expanded="true"]');
      if (openMenuEl?.contains(target) || triggerEl?.contains(target)) {
        return;
      }
      onCloseMenu();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onCloseMenu();
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openMenu, onCloseMenu]);

  return (
    <ol ref={listRef} className="mt-5 flex flex-1 flex-col justify-between">
      {apps.map((app, index) => (
        <AppRow
          key={app.id}
          stepNumber={index + 1}
          isFirst={index === 0}
          isLast={index === apps.length - 1}
          openMenuUpward={index >= apps.length - 2}
          app={app}
          openMenu={openMenu}
          onTileClick={onTileClick}
          onToggleMoreMenu={onToggleMoreMenu}
          onGet={onGet}
          onSetPath={onSetPath}
          onResetPath={onResetPath}
          onCloseMenu={onCloseMenu}
        />
      ))}
    </ol>
  );
}
