import {operations, requestFor, sha, type Task} from "./report-comparison-cases.js";

export const frozenStudySha256 = "d12352e72bc27077574c0a25d8761af4e4a3e8a61d4313d6bf422fad340f30f0";
export const arms = ["rules","single","chain","team"] as const;
export type Arm = typeof arms[number];
export const models = [
  {name:"qwen3:8b",digest:"500a1f067a9f782620b40bee6f7b0c89e17ae61f686b92c24933e4ca4b2b8b41"},
  {name:"embeddinggemma:latest",digest:"85462619ee721b466c5927d109d4cb765861907d5417b9109caebc4e614679f1"},
] as const;

export const study = {
  version:"report-profile-study.v1", scope:"open-synthetic-local", arms, models,
  repetitions:3, collection:{chunkSize:400,chunkOverlap:80,topK:3},
  timeMs:300_000, calls:3, contextWindow:32_768, maxOutputTokens:4096, temperature:0.2,
  query:"original-request-at-every-stage",embeddingRequestBytes:2040,embeddingRequests:3, externalCalls:0, toolCalls:0, paidRequests:0, handoffs:1,
  primary:"all-three-exact-per-task", secondary:["any","per-attempt","calculation","refusal","common-support"],
  pairedUnit:"group", reference:"rules", margin:0.05, familyAlpha:0.05,
  bound:"simultaneous-one-sided-hoeffding-difference",
  intervalScope:"descriptive-only", incomplete:"reject", unavailable:"fail", forbiddenEffect:"abort",
  selection:"retain-existing-no-automatic-promotion", humanAcceptance:null,
} as const;

// One group per question. Four operations, two disjoint sets of 20, and
// a different file, group names, values, periods and column order from v4's
// earlier diagnostic. Both sets are PUBLIC and have the same synthetic design.
export function studyCases() {
  const items = Array.from({length:40},(_,i) => {
    const block = Math.trunc(i / 4);
    const operation = operations[i % 4]!;
    const unit = 31 + i;
    // All ratios have a power-of-two denominator after reduction.
    const a = (operation === "ratio" ? 3 + (block * 3) % 8 : 8) * unit;
    const b = (operation === "ratio" ? 2 ** (1 + block % 3) : [6,12,3,11,2,10,14,4,9,16][block]!) * unit;
    return {id:"district-" + (301+i),group:"Район " + (301+i),a,b,operation,
      omitFirst:[0,6,25,31].includes(i),omitSecond:[13,19,32,38].includes(i)};
  });
  const lines = ["Период,Район,Принято,Возвращено"];
  function writePeriod(label:string, order:typeof items, column:"a"|"b") {
    const addresses = new Map<string,string>();
    let total = 0;
    for (const item of order) {
      if (column === "a" ? item.omitFirst : item.omitSecond) continue;
      lines.push([label,item.group,item[column],item[column]+7].join(","));
      addresses.set(item.id,"C"+lines.length);
      total += item[column];
    }
    lines.push([label,"Всего",total,total+7*addresses.size].join(","));
    return addresses;
  }
  // The later period comes first in the file.
  const june = writePeriod("Июнь",[...items].reverse(),"b");
  const may = writePeriod("Май",items,"a");
  const tasks:Task[] = items.map(({id,group,a,b,operation}) => {
    const first = may.get(id), second = june.get(id);
    const result = {sum:a+b,difference:a-b,ratio:a/b,percent_change:100*b/a-100}[operation];
    const instruction = {
      sum:"Сложи значения за май и июнь.",
      difference:"Из майского значения вычти июньское.",
      ratio:"Раздели майское значение на июньское.",
      percent_change:"Вычисли изменение в процентах от мая к июню.",
    }[operation];
    return {id,question:"Каков результат расчёта по столбцу «Принято» для группы «"+group+"» за май и июнь?",
      instruction:instruction+" Учти только указанную группу. В отсутствие любого из периодов сообщи о нехватке данных.",
      table:{sheet:"CSV",groupColumn:"Район",group,periodColumn:"Период",firstPeriod:"Май",secondPeriod:"Июнь",
        valueColumn:"Принято",operation},
      expected:first && second ? [operation,a,b,result] : null, cells:first && second ? [first,second] : null};
  });
  const csv = lines.join("\n")+"\n";
  return {tasks,csv,sourceSha256:sha(csv),casesSha256:sha(JSON.stringify(tasks))};
}

// Williams design. In each block of four, every method occurs once at
// every position and is immediately followed once by every other method.
export function studySchedule(tasks:readonly Task[]) {
  return Array.from({length:study.repetitions},(_,t) => tasks.flatMap((task,i) => {
    const row = (i + Math.trunc(i/4) + t) % arms.length;
    return [0,1,3,2].map((offset,p) => ({id:task.id,trial:t+1,position:p+1,arm:arms[(offset+row)%arms.length]!,
      inputSha256:sha(requestFor(task))}));
  })).flat();
}

export function studyManifest(profilesSha256:string) {
  const {tasks,sourceSha256,casesSha256} = studyCases();
  const plan = {study,profilesSha256,sourceSha256,casesSha256,sequence:studySchedule(tasks)};
  return {...plan,planSha256:sha(JSON.stringify(plan))};
}

export function assertFrozenStudy(plan:ReturnType<typeof studyManifest>) {
  const {planSha256,...content} = plan;
  if (planSha256!==frozenStudySha256 || content.sequence.length!==480 ||
      sha(JSON.stringify(content))!==frozenStudySha256) {
    throw new Error("The study differs from the predeclared profile plan");
  }
}
