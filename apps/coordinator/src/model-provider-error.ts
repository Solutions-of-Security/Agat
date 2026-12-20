type Fields=Record<string,unknown>;
function object(value:unknown):Fields {
  return value!==null && typeof value==="object" && !Array.isArray(value) ? value as Fields : {};
}

const labels={
  authentication:"неверный ключ", payment:"ограничение по оплате", in_flight:"лимит расходов на незавершённые запросы",
  access:"доступ запрещён", timeout:"таймаут", rate_limit:"лимит запросов", upstream:"ошибка внешнего сервиса",
  unavailable:"поставщик недоступен", http:"ошибка запроса", transport:"соединение недоступно", aborted:"вызов прерван",
};
type Kind=keyof typeof labels;
export type ProviderFailure={kind:Kind; httpStatus?:number; code?:number};
function responseKind(code:number,routerError:unknown):Kind {
  switch (code) {
    case 401: return "authentication";
    case 402: return object(object(routerError).metadata).limit_source==="openrouter_in_flight_budget" ? "in_flight" : "payment";
    case 403: return "access";
    case 408: case 504: return "timeout";
    case 429: return "rate_limit";
    case 502: return "upstream";
    case 503: return "unavailable";
    default: return "http";
  }
}

// The journal may also contain older or incomplete rows. Never interpolate
// arbitrary strings from a saved diagnostic into the operator message.
export function providerFailureLabel(value:unknown):string {
  const {kind,httpStatus,code}=object(value);
  const unknown="Не удалось проверить причину отказа";
  if (typeof kind!=="string" || !Object.hasOwn(labels,kind)) return unknown;
  if (httpStatus===undefined && code===undefined) {
    if (kind==="transport") return "Соединение недоступно";
    if (kind==="aborted") return "Вызов прерван";
    return kind==="timeout" ? "Истекло время ожидания" : unknown;
  }
  if (httpStatus!==undefined && code!==undefined) return unknown;
  const number=httpStatus===undefined ? code : httpStatus;
  if (typeof number!=="number" || !Number.isInteger(number) || number<(httpStatus===undefined?400:300) || number>599
    || (kind!==responseKind(number,undefined) && !(kind==="in_flight" && number===402))) return unknown;
  return (httpStatus===undefined ? "Код поставщика " : "HTTP ")+number+" · "+labels[kind as Kind];
}

// Keep transport status and a code in a successful HTTP envelope distinct.
// Never forward provider messages, metadata, headers or arbitrary error codes.
export class ModelProviderError extends Error {
  private constructor(message:string, readonly diagnostic:ProviderFailure) { super(message); }

  static response(status:number,routerError?:unknown) {
    const kind=responseKind(status,routerError);
    return new ModelProviderError("Провайдер HTTP "+status+" — "+labels[kind],{kind,httpStatus:status});
  }

  static embedded(routerError:unknown) {
    const code=object(routerError).code;
    if (typeof code!=="number" || !Number.isSafeInteger(code) || code<400 || code>599) return null;
    const kind=responseKind(code,routerError);
    return new ModelProviderError("Провайдер вернул ошибку "+code+" — "+labels[kind],{kind,code});
  }

  static network(kind:"timeout"|"transport"|"aborted") {
    const message=kind==="timeout" ? "Таймаут модели"
      : kind==="aborted" ? "Вызов прерван" : "Транспорт модели недоступен";
    return new ModelProviderError(message,{kind});
  }
}
