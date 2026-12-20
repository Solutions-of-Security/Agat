import { useState } from "react";
import type { OpenRouterCatalogEntry } from "../../../coordinator/src/openrouter-catalog";
import { catalogPrice, compareRoutePrices, type CatalogCheck, type ProviderResult, type RouteTariff } from "../lib/modelCatalog";
import "./model-catalog.css";

const coverage={all:"Все маршруты",some:"Часть маршрутов",none:"Ни один маршрут",unknown:"Недостаточно данных"};
const tokens=new Intl.NumberFormat("ru-RU");
const time=new Intl.DateTimeFormat("ru-RU",{dateStyle:"medium",timeStyle:"medium"});
const count=(value:number|null)=>value===null ? "Нет данных" : tokens.format(value);
const support=(value:boolean|null)=>value===null ? "Нет данных" : value ? "Да" : "Нет";

function Data({label,value}:{label:string;value:string}) {
  return <div><dt>{label}</dt><dd>{value}</dd></div>;
}
function ParameterRows({cap}:{cap:OpenRouterCatalogEntry["capabilities"]}) {
  return <>
    <Data label="Вызов инструментов" value={support(cap.tools)}/>
    <Data label="Выбор инструмента" value={support(cap.toolChoice)}/>
    <Data label="Ответ по схеме" value={support(cap.structuredOutputs)}/>
    <Data label="Выбор формата ответа" value={support(cap.responseFormat)}/>
  </>;
}
function Prices({price}:{price:OpenRouterCatalogEntry["pricingUsd"]}) {
  return (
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
  );
}

function Properties({data,windowSize}:{data:OpenRouterCatalogEntry;windowSize:number}) {
  return <>
    <p>Данные OpenRouter относятся к модели. У выбранного поставщика могут быть другие лимиты, возможности и цены.</p>
    <div className="model-catalog__grid">
      <div>
        <h4>Контекст в токенах</h4>
        <dl>
          <Data label="Окно модели" value={count(data.contextLength)}/>
          <Data label="Окно ведущего поставщика" value={count(data.topProvider.contextLength)}/>
          <Data label="Ответ ведущего поставщика" value={count(data.topProvider.maxCompletionTokens)}/>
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
          <ParameterRows cap={data.capabilities}/>
        </dl>
      </div>
      <Prices price={data.pricingUsd}/>
    </div>
    <p>Проверка каталога не меняет тариф, бюджет и разрешения на использование инструментов.</p>
  </>;
}

function RouteComparison({price,tariff}:{price:OpenRouterCatalogEntry["pricingUsd"];tariff:RouteTariff}) {
  const {prompt,completion,request}=compareRoutePrices(price,tariff);
  const describe=({limit,exceeds}:typeof prompt)=>{
    if (limit===null) return "Предел не задан";
    const cap=tokens.format(limit)+" $";
    return exceeds===null ? "Нет цены · лимит "+cap : (exceeds ? "Выше " : "Не выше ")+cap;
  };
  return <div role="status" aria-label="Сравнение цен маршрута">
    <h4>Пределы цен подключения</h4>
    <dl>
      <Data label="Вход за миллион токенов" value={describe(prompt)}/>
      <Data label="Ответ за миллион токенов" value={describe(completion)}/>
      <Data label="Плата за запрос" value={describe(request)}/>
    </dl>
    {prompt.limit===null || completion.limit===null
      ? <p className="connection-call__failure">Проверьте тариф входа и ответа. До исправления Агат не отправит запрос генерации.</p>
      : (prompt.exceeds || completion.exceeds || request.exceeds) &&
        <p className="connection-call__failure">Цена выше заданного предела. OpenRouter может исключить этот маршрут.</p>}
  </div>;
}

function ProviderRoutes({result,contextWindow,maxTokens,tariff}:{
  result:ProviderResult;contextWindow:number;maxTokens:number;tariff:RouteTariff;
}) {
  const [selected,setSelected]=useState("");
  const route=result.routes.find(item=>item.tag===selected) ?? result.routes.find(item=>item.match==="exact") ?? result.routes[0];
  if (!route) return <p>Сверьте код поставщика <strong>{result.upstream}</strong> и имя модели <strong>{result.model}</strong> с каталогом OpenRouter.</p>;
  const tier=route.tier==="standard" ? "Стандартный" : route.tier ?? "Нет данных";
  const smallerWindow=route.contextLength!==null && route.contextLength<contextWindow;
  const smallerResponse=route.maxCompletionTokens!==null && route.maxCompletionTokens<maxTokens;
  return <>
    <div className="model-catalog__grid">
      <div>
        <h4>Возможности поставщика · {result.upstream}</h4>
        <dl>
          <Data label="Ответ по JSON-схеме" value={coverage[result.coverage.jsonSchema]}/>
          <Data label="Выбор конкретной функции" value={coverage[result.coverage.namedTool]}/>
        </dl>
      </div>
      <p>Сравниваем текстовый вход, выход и заявленные параметры всех маршрутов.
        Проверка не вызывает модель и не даёт ей доступа к инструментам.</p>
    </div>
    <div className="model-catalog__route">
      <label className="field">
        <span>Маршрут для просмотра</span>
        <select value={route.tag} onChange={event=>setSelected(event.target.value)}>
          {result.routes.map(item=><option key={item.tag} value={item.tag}>{item.tag}</option>)}
        </select>
      </label>
      <p>В подключении указан <strong>{result.upstream}</strong>. Просмотр вариантов не меняет маршрут вызова
        и не подтверждает доступ к нему.</p>
    </div>
    <div className="model-catalog__grid">
      <div>
        <h4>Маршрут OpenRouter</h4>
        <dl>
          <Data label="Метка" value={route.tag}/>
          <Data label="Совпадение" value={route.match==="exact" ? "Точное" : "Вариант"}/>
          <Data label="Постоянное имя модели" value={route.permaslug ?? "Нет данных"}/>
          <Data label="Класс обслуживания" value={tier}/>
          <Data label="Код состояния" value={route.status ?? "Нет данных"}/>
        </dl>
      </div>
      <div>
        <h4>Лимиты в токенах и возможности</h4>
        <dl>
          <Data label="Общее окно" value={count(route.contextLength)}/>
          <Data label="Вход" value={count(route.maxPromptTokens)}/>
          <Data label="Ответ" value={count(route.maxCompletionTokens)}/>
          <ParameterRows cap={route.capabilities}/>
        </dl>
        {(smallerWindow || smallerResponse) && <p className="connection-call__failure" role="status">
          {smallerWindow && "Окно маршрута меньше заданного в подключении. "}
          {smallerResponse && "Лимит ответа ниже заданного в подключении."}
        </p>}
      </div>
      <Prices key={route.tag} price={route.pricingUsd}/>
      <RouteComparison price={route.pricingUsd} tariff={tariff}/>
    </div>
    <p>Сравнение учитывает только вход, ответ и плату за запрос. Если цены нет, считать её нулевой нельзя.
      Особые условия и другие ставки могут изменить итоговый счёт. Тариф и бюджет подключения остаются прежними.</p>
  </>;
}

export function ModelCatalog({result,contextWindow,maxTokens,tariff,onClose}:{
  result:CatalogCheck;contextWindow:number;maxTokens:number;tariff:RouteTariff;onClose:()=>void;
}) {
  const heading="routes" in result
    ? result.routes.length ? "Маршруты в каталоге поставщика · "+result.routes.length : "По этому коду поставщика маршруты не найдены."
    : result.found ? "Модель найдена в каталоге провайдера." : "В полученной части каталога модель не найдена.";
  return <section className="model-catalog" aria-label={("routes" in result ? "Маршруты модели " : "Проверка модели ")+result.model}>
    <div className="model-catalog__heading">
      <div>
        <div role="status"><strong>{heading}</strong></div>
        <small>Версия {result.revision} · <time dateTime={result.observedAt}>{time.format(new Date(result.observedAt))}</time>
          {result.partial && " · Неполный список"}</small>
      </div>
      <button type="button" className="button button--secondary" onClick={onClose}>Скрыть результат</button>
    </div>
    {"routes" in result
      ? <ProviderRoutes key={result.id+result.observedAt} result={result} contextWindow={contextWindow} maxTokens={maxTokens} tariff={tariff}/>
      : result.details && <Properties data={result.details} windowSize={contextWindow}/>}
  </section>;
}
