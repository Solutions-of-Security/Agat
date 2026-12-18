import {useEffect, useReducer, useRef, useState} from "react";

type LinkProps = {path: string; kind: "form" | "approval"; expiresAt?: string | null};

function active(expiresAt?: string | null) {
  return expiresAt == null || Date.parse(expiresAt) > Date.now();
}

export function useActiveRequest(expiresAt?: string | null) {
  const [, refresh] = useReducer((value: number) => value + 1, 0);
  useEffect(() => {
    if (expiresAt == null) return;
    const deadline = Date.parse(expiresAt);
    let timer: number;
    function check() {
      const remaining = deadline - Date.now();
      if (remaining > 0) timer = window.setTimeout(check, Math.min(remaining, 2_147_483_647));
      else refresh();
    }
    check();
    return () => window.clearTimeout(timer);
  }, [expiresAt]);
  return active(expiresAt);
}

// Remount feedback for each target. A late clipboard response for a previous
// request must not mark another link as copied.
export function CopyProjectLink(props: LinkProps) {
  return useActiveRequest(props.expiresAt) ? <ProjectLink key={props.path} {...props} /> : null;
}

function ProjectLink({path, kind, expiresAt}: LinkProps) {
  const [copied, setCopied] = useState<boolean>();
  const latest = useRef(0);
  const label = kind === "form" ? "форму" : "запрос";
  const access = kind === "form" ? "Для запуска нужны права в этом проекте." : "Для ответа нужно право согласования в этом проекте.";
  async function copy() {
    if (!active(expiresAt)) return;
    const link = window.location.origin + "/" + path;
    const attempt = ++latest.current;
    try {
      await navigator.clipboard.writeText(link);
      if (attempt === latest.current) setCopied(true);
    } catch {
      if (attempt === latest.current) setCopied(false);
    }
  }
  return <div className="share-form">
    <button type="button" className="button button--secondary" onClick={() => void copy()}>Скопировать ссылку на {label}</button>
    {copied === true && <small role="status">Ссылка скопирована. {access}</small>}
    {copied === false && <label className="field"><span>Скопируйте ссылку вручную</span>
      <textarea rows={3} readOnly value={window.location.origin + "/" + path} onFocus={e => e.target.select()} />
      <small>{access}</small>
    </label>}
  </div>;
}
