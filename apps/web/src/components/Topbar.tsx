import { workspaceCapabilities } from "../navigation";
import { useEffect, useRef } from "react";
import type { Command } from "../workspaceSearch";
import { WorkspaceSearch } from "./WorkspaceSearch";
import { getRoleLabel } from "../navigation";
import type { AppNotification } from "../notifications";
import type { AuthUser, Overview, ProjectSummary } from "../types";
import { Brand } from "./Brand";
import { Icon } from "./Icon";
import { NotificationCenter } from "./NotificationCenter";

interface TopbarProps {
  notifications: AppNotification[];
  overview: Overview;
  onCommand: (command: Command) => void;
  onNotification: (notification: AppNotification) => void;
  onApprovals: () => void;
  user: AuthUser | null;
  projects: ProjectSummary[];
  activeProjectId: string;
  busy: boolean;
  onProjectChange: (projectId: string) => void;
  onCreateProject: () => void;
  onLogout: () => void;
  onManageAccess?: () => void;
}

export function Topbar({
  notifications,
  overview,
  onCommand,
  onNotification,
  onApprovals,
  user,
  projects,
  activeProjectId,
  busy,
  onProjectChange,
  onCreateProject,
  onLogout,
  onManageAccess,
}: TopbarProps) {
  const access = workspaceCapabilities(user);
  const canCreateProject = access.canManageGlobal;
  const profile = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    function closeOutside(event: Event) {
      if (profile.current?.open && !profile.current.contains(event.target as Node)) profile.current.open = false;
    }
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
    };
  }, []);
  const initials = (user?.username || "A").slice(0, 1).toLocaleUpperCase("ru");

  return (
    <header className="topbar">
      <div className="topbar__mobile-brand">
        <Brand />
      </div>
      <div className="topbar__project">
        <Icon name="layers" size={19} />
        <select
          aria-label="Активный проект"
          disabled={busy}
          value={activeProjectId}
          onChange={(event) => onProjectChange(event.target.value)}
        >
          {projects.map((project) => (
            <option value={project.id} key={project.id}>
              {project.name}
            </option>
          ))}
        </select>
        <Icon name="down" size={17} />
      </div>
      {canCreateProject ? (
        <button
          className="icon-button project-add"
          type="button"
          aria-label="Создать проект"
          disabled={busy}
          title="Создать проект"
          onClick={onCreateProject}
        >
          <Icon name="plus" size={16} />
        </button>
      ) : null}
      <WorkspaceSearch
        overview={overview}
        otherProjects={busy ? [] : projects.filter((p) => p.id !== activeProjectId)}
        roles={user?.roles ?? []}
        access={access}
        onChoose={onCommand}
        key={activeProjectId}
      />

      <div className="topbar__tools" aria-label="Служебные действия">
        <NotificationCenter
          notifications={notifications}
          projectId={activeProjectId}
          onOpen={onNotification}
          onOpenApprovals={onApprovals}
          key={activeProjectId}
        />
        <details
          className="profile-menu"
          ref={profile}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.currentTarget.open = false;
              profile.current?.querySelector("summary")?.focus();
            }
          }}
        >
          <summary aria-label="Открыть меню профиля">
            <span className="avatar" aria-hidden="true">
              {initials}
            </span>
            <Icon name="down" size={15} />
          </summary>
          <div className="profile-menu__popover">
            <div>
              <strong>{user?.username ?? "Локальный пользователь"}</strong>
              <span>{user?.email ?? getRoleLabel(user?.roles ?? [])}</span>
              {user?.email ? <small>{getRoleLabel(user.roles)}</small> : null}
            </div>
            {canCreateProject ? (
              <button
                type="button"
                className="profile-menu__project"
                disabled={busy}
                onClick={() => {
                  if (profile.current) profile.current.open = false;
                  onCreateProject();
                }}
              >
                <Icon name="plus" size={17} />
                Создать проект
              </button>
            ) : null}
            {onManageAccess && <button type="button" onClick={() => {
              if (profile.current) profile.current.open = false;
              onManageAccess();
            }}><Icon name="shield" size={17} />Пользователи и доступ</button>}
            <button type="button" onClick={onLogout}>
              <Icon name="back" size={17} />
              Выйти
            </button>
          </div>
        </details>
      </div>
    </header>
  );
}
