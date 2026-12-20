import { useLayoutEffect, useRef } from "react";
import type { ModelReview } from "../../../coordinator/src/model-review-contract";
import "./model-review.css";

export function ModelReviewPanel({data}:{data:ModelReview}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(()=>{
    heading.current?.focus({preventScroll:true});
    heading.current?.scrollIntoView({block:"nearest",behavior:"instant"});
  },[data]);
  return <section className="model-review" aria-label="Данные внешней передачи">
    <h3 ref={heading} tabIndex={-1}>Что получит {data.provider==="a2a" ? "агент A2A" : "внешняя модель"}</h3>
    <div className="model-review__recipient">
      <strong><bdi>{data.recipient}</bdi></strong>
      <code dir="ltr">{data.endpoint}</code>
      <span>Проект <bdi>{data.projectId}</bdi> · {data.historyCount ? "Предыдущих результатов — "+data.historyCount : "Без предыдущих результатов"}</span>
    </div>
    <p>Проверьте весь текст перед передачей. Вызов может быть платным.</p>
    {data.messages.map(message=>{
      const title = message.role==="system" ? "Инструкция агента" : "Задание и данные";
      return <div className="model-review__part" key={message.role}>
        <strong>{title}</strong>
        <pre role="region" tabIndex={0} aria-label={title} dir="auto">{message.content}</pre>
      </div>;
    })}
  </section>;
}
