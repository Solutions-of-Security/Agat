import { expect } from "@playwright/test";
import { once } from "node:events";
import { createServer } from "node:http";
import { runServerModel } from "../../apps/coordinator/dist/model-executor.js";
import { withRemote } from "./remote-fixture.mjs";

export async function withEvalModels(run) {
  const calls=[];
  const server=createServer(async (req,res)=>{
    let body="";
    for await (const chunk of req) body+=chunk;
    const {model}=JSON.parse(body);
    calls.push(model);
    const content=model==="judge" ? JSON.stringify({overallScore:93,rationale:"Расчёт верный."}) : "Всего 12 мест.";
    res.setHeader("content-type","application/json");
    res.end(JSON.stringify({model,done:true,done_reason:"stop",message:{content}}));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const endpoint="http://127.0.0.1:"+server.address().port;
  try {
    await withRemote(async ({store,origin})=>{
      const connect=(name,model)=>store.modelConnections.create("default",{name,provider:"ollama",endpoint,model},"admin");
      const writer=connect("Местный редактор","writer");
      const judge=connect("Проверка расчётов","judge");
      const agent=store.createAgent({name:"Редактор сводки",role:"Редактор",systemPrompt:"Проверьте числа.",model:writer.reference});
      const prompt=store.listPromptRegistry().find(p=>p.agentId===agent.id);
      const dataset=store.createEvalDataset({name:"Сверка мест",examples:[{input:"Три ряда по четыре места. Сколько мест?",requiredTerms:["12"]}]});
      // The coordinator also polls for work. Make each lease deterministic
      // while still executing the real adapter and recording its receipt.
      const lease=store.leaseServerModel.bind(store);
      let claiming=false;
      store.leaseServerModel=()=>claiming ? lease() : null;
      const complete=async()=>{
        claiming=true;
        const job=runServerModel(store);
        claiming=false;
        expect((await job)?.reason).toBe("lease.completed");
      };
      const prepare=async(promptVersion=1)=>{
        const trial=store.createEvalExperiment({name:"Сводка по залу",agentId:agent.id,promptId:prompt.id,
          promptVersion,datasetId:dataset.id,model:writer.reference});
        await complete();
        store.judgeEvalExperiment(trial.id,{model:judge.reference});
        await complete();
        const result=store.getEvalExperiment(trial.id);
        expect(result.qualityScore).toBe(93);
        expect(result.gates.overall).toBe("pass");
        return result;
      };
      await run({store,origin,writer,judge,agent,dataset,prompt,calls,prepare,complete,connect});
    },{modelEndpoints:[endpoint]});
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
}
