import type { OpenRouterCatalogEntry } from "../../../coordinator/src/openrouter-catalog";
import { catalogPrice, type CatalogResult } from "../lib/modelCatalog";
import "./model-catalog.css";

const tokens=new Intl.NumberFormat("ru-RU");
const time=new Intl.DateTimeFormat("ru-RU",{dateStyle:"medium",timeStyle:"medium"});
const count=(value:number|null)=>value===null ? "Нет данных" : tokens.format(value);
const support=(value:boolean|null)=>value===null ? "Нет данных" : value ? "Да" : "Нет";

function Data({label,value}:{label:string;value:string}) {
  return <div><dt>{label}</dt><dd>{value}</dd></div>;
}
function Properties({data,windowSize}:{data:OpenRouterCatalogEntry;windowSize:number}) {
  const {pricingUsd:price,capabilities:cap,topProvider:top}=data;
  return <>
    <p>Данные OpenRouter относятся к модели. У выбранного поставщика могут быть другие лимиты, возможности и цены.</p>
    <div className="model-catalog__grid">
      <div>
        <h4>Контекст в токенах</h4>
        <dl>
          <Data label="Окно модели" value={count(data.contextLength)}/>
          <Data label="Окно ведущего поставщика" value={count(top.contextLength)}/>
          <Data label="Ответ ведущего поставщика" value={count(top.maxCompletionTokens)}/>
        </dl>
        {data.contextLength!==null && windowSize>data.contextLength &&
          <p className="connection-call__failure">Окно в настройках больше заявленного окна модели.</p>}
      </div>
      <div>
        <h4>Возможности модели</h4>
        <dl>
          <Data label="Чат" value={support(data.chat)}/>
          <Data label="Ввод текста" value={support(data.textInput)}/>
          <Data label="Вывод текста" value={support(data.textOutput)}/>
          <Data label="Вызов инструментов" value={support(cap.tools)}/>
          <Data label="Выбор инструмента" value={support(cap.toolChoice)}/>
          <Data label="Ответ по схеме" value={support(cap.structuredOutputs)}/>
          <Data label="Выбор формата ответа" value={support(cap.responseFormat)}/>
        </dl>
      </div>
      <div>
        <h4>Справочные цены</h4>
        <dl>
          <Data label="Миллион входных токенов" value={catalogPrice(price.promptPerToken)}/>
          <Data label="Миллион токенов ответа" value={catalogPrice(price.completionPerToken)}/>
          <Data label="За запрос" value={catalogPrice(price.perRequest,"request")}/>
          <Data label="Особые условия" value={support(price.conditional)}/>
        </dl>
        <details>
          <summary>Другие ставки за миллион токенов</summary>
          <dl>
            <Data label="Чтение из кеша" value={catalogPrice(price.cachedInputPerToken)}/>
            <Data label="Запись в кеш" value={catalogPrice(price.cacheWritePerToken)}/>
            <Data label="Рассуждение" value={catalogPrice(price.reasoningPerToken)}/>
          </dl>
        </details>
      </div>
    </div>
    <p>Проверка каталога не меняет тариф, бюджет и разрешения на использование инструментов.</p>
  </>;
}

export function ModelCatalog({result,contextWindow,onClose}:{
  result:CatalogResult;contextWindow:number;onClose:()=>void;
}) {
  return <section className="model-catalog" aria-label={"Проверка модели "+result.model}>
    <div className="model-catalog__heading">
      <div>
        <div role="status"><strong>{result.found ? "Модель найдена в каталоге провайдера."
          : "В полученной части каталога модель не найдена."}</strong></div>
        <small>Версия {result.revision} · <time dateTime={result.observedAt}>{time.format(new Date(result.observedAt))}</time>
          {result.partial && " · Неполный список"}</small>
      </div>
      <button type="button" className="button button--secondary" onClick={onClose}>Скрыть результат</button>
    </div>
    {result.details && <Properties data={result.details} windowSize={contextWindow}/>}
  </section>;
}
