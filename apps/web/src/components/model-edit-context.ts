import { useEffect, useRef, useState } from "react";
import { activeProjectId, activeProjectRevision, localSessionRevision } from "../lib/auth";

// A project switch and return, or a new login by the same account, invalidates
// a confirmation just as a change to the selected connection would.
export function modelEditContext() {
  const project=activeProjectId(), revision=activeProjectRevision(), session=localSessionRevision();
  return () => {
    if (project !== activeProjectId() || revision !== activeProjectRevision() || session !== localSessionRevision()) {
      throw new Error("Проект или сеанс изменился. Откройте журнал заново.");
    }
  };
}

export function useModelEditContext() {
  const [check]=useState(modelEditContext);
  const active=useRef(true);
  useEffect(()=>{
    active.current=true;
    return ()=>{active.current=false;};
  },[]);
  return () => {
    if (!active.current) throw new Error("Форма уже закрыта");
    check();
  };
}
