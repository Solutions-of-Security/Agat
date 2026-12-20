import assert from "node:assert/strict";
import test from "node:test";
import { ModelContextError } from "../src/model-context.js";
import { prepareGeneration, type ProviderConfig, type ModelReceipt } from "../src/model-providers.js";
import { openRouterEndpoints } from "../src/openrouter-endpoints.js";
import type { OpenRouterFormat, OpenRouterOutput } from "../src/openrouter-output.js";

const router:ProviderConfig={provider:"openrouter",endpoint:"https://openrouter.ai/api/v1",
  model:"org/text",upstream:"vendor",maxTokens:256,contextWindow:4096,inputMicros:2,outputMicros:8};
const messages=[{role:"user" as const,content:"Summarize the totals."}];
const base={tag:"vendor",supported_parameters:["structured_outputs","response_format","tools","tool_choice"]};
const routes=openRouterEndpoints(router,{data:{id:router.model,endpoints:[base,{...base,tag:"vendor/us"}],
  architecture:{input_modalities:["text"],output_modalities:["text"]}}});
const formats=["json_schema","answer_tool"] as const;
const usage={prompt_tokens:101,completion_tokens:12,total_tokens:113,cost:0.000421};
const content=JSON.stringify({answer:"Итого 15."});
const call={id:"call_001",type:"function",function:{name:"return_answer",arguments:content}};
const response=(format:OpenRouterFormat,more:object={},choice:object={})=>{
  const tool=format==="answer_tool";
  const message={role:"assistant",...(tool ? {content:null,tool_calls:[call]} : {content}),...more};
  return {usage,model:router.model,provider:"vendor",id:"reply-id",
    choices:[{finish_reason:tool?"tool_calls":"stop",message,...choice}]};
};

for (const format of formats) {
  test(format+" binds routing, disabled plugins, request size and the decoder to one profile",()=>{
    const plain=prepareGeneration(router,messages);
    const output:OpenRouterOutput={format,routes};
    const {body,budget,parse}=prepareGeneration(router,messages,output);
    const data=JSON.parse(body);
    const {response_format,tool_choice,tools,...common}=data;
    assert.deepEqual(common,JSON.parse(plain.body));
    const schema={type:"object",properties:{answer:{type:"string"}},required:["answer"],additionalProperties:false};
    if (format==="json_schema") {
      assert.deepEqual(response_format,{type:"json_schema",json_schema:{name:"agat_answer",strict:true,schema}});
      assert.equal(tools,undefined);
      assert.equal(tool_choice,undefined);
    } else {
      assert.equal(response_format,undefined);
      assert.deepEqual(tool_choice,{type:"function",function:{name:"return_answer"}});
      assert.equal(tools.length,1);
      assert.equal(tools[0].type,"function");
      assert.equal(tools[0].function.name,"return_answer");
      assert.deepEqual(tools[0].function.parameters,schema);
    }
    assert.equal(budget.requestBytes,Buffer.byteLength(body));
    assert.ok(budget.estimatedInputTokens>plain.budget.estimatedInputTokens);
    const contextWindow=plain.budget.estimatedInputTokens+router.maxTokens;
    assert.throws(()=>prepareGeneration({...router,contextWindow},messages,output),ModelContextError);
    output.format=format==="json_schema"?"answer_tool":"json_schema";
    const reply=response(format);
    const recorded:ModelReceipt[]=[];
    assert.equal(parse(reply,row=>recorded.push(row)).text,"Итого 15.");
    assert.equal(recorded.length,1);
    assert.equal(recorded[0]!.costMicros,421);
    assert.equal(recorded[0]!.requestId,"reply-id");
    assert.throws(()=>parse(response(output.format)),ModelContextError);
    assert.throws(()=>parse({choices:[{finish_reason:"stop",message:{role:"assistant",content:"direct"}}]}));
  });

  test(format+" cannot run on an ambiguous, partial, foreign or incompatible route set",()=>{
    const build=(snapshot:typeof routes)=>prepareGeneration(router,messages,{format,routes:snapshot});
    for (const profile of formats) {
      const supported_parameters=profile==="json_schema" ? ["structured_outputs","response_format"] : ["tools","tool_choice"];
      const single=openRouterEndpoints(router,{data:{id:router.model,
        architecture:{input_modalities:["text"],output_modalities:["text"]},
        endpoints:["vendor","vendor/other"].map(tag=>({tag,supported_parameters}))}});
      if (format===profile) assert.equal(build(single).parse(response(format)).text,"Итого 15.");
      else assert.throws(()=>build(single),/параметры формата/);
    }
    for (const tag of ["other","vendor2","vendor/x"]) {
      const route={...routes.routes[0]!,tag,capabilities:{tools:false,toolChoice:true,structuredOutputs:true,responseFormat:false}};
      assert.throws(()=>build({...routes,routes:[...routes.routes,route]}));
    }
    for (const bad of [{partial:true},{textOutput:null},{textInput:false},{routes:[]},
      {model:"org/other"},{upstream:"vendor/other"},{coverage:{jsonSchema:"some",namedTool:"some"} as const}]) {
      assert.throws(()=>build({...routes,...bad}));
    }
    assert.throws(()=>build({...routes,routes:[{...routes.routes[0]!,tag:"vendor2"}]}));
    assert.throws(()=>prepareGeneration({...router,provider:"openai-compatible"},messages,{format,routes}));
    assert.throws(()=>prepareGeneration(router,messages,{format:"other" as OpenRouterFormat,routes}));
  });

  test(format+" never exposes malformed answers, and still records a supplied receipt once",()=>{
    const {parse}=prepareGeneration(router,messages,{format,routes});
    const reject=(reply:Record<string,unknown>)=>{
      const recorded:ModelReceipt[]=[];
      assert.throws(()=>parse(reply,row=>recorded.push(row)));
      assert.equal(recorded.length,1);
      assert.equal(recorded[0]!.costMicros,421);
    };
    for (const raw of [null,{},"","bad","[]","null",'{"answer":null}','{"answer":" "}','{"answer":1}',
      '{"answer":"ok","amount":5}','{"answer":"a","\\u0061nswer":"b"}','{"answer":"\\ud800"}',
      '{"answer":"\\u0000"}','{"answer":"visible"} trailing']) {
      reject(response(format,format==="json_schema" ? {content:raw}
        : {tool_calls:[{...call,function:{...call.function,arguments:raw}}]}));
    }
    for (const fields of [{refusal:"No"},{error:"stop"},{role:"user"},{role:null},{function_call:{}},{audio:{}}]) {
      reject(response(format,fields));
    }
    for (const choice of [{delta:{}},{error:{}},{finish_reason:"length"},{native_finish_reason:"safety"},{finish_reason:null}]) {
      reject(response(format,{},choice));
    }
    const reply=response(format);
    reject({...reply,choices:[...reply.choices,...reply.choices]});
    reject({...reply,usage:{...usage,server_tool_use:{web_search_requests:1}}});
  });
}

test("only one named answer is accepted, with no executable or secondary message",()=>{
  const tool=prepareGeneration(router,messages,{format:"answer_tool",routes});
  const json=prepareGeneration(router,messages,{format:"json_schema",routes});
  for (const tool_calls of [undefined,null,{},[],[call,call],[{...call,id:""}],[{...call,type:"other"}],
    [{...call,function:{...call.function,name:"other"}}],[{...call,function:null}]]) {
    assert.throws(()=>tool.parse(response("answer_tool",{tool_calls})),ModelContextError);
  }
  assert.throws(()=>tool.parse(response("answer_tool",{content:"secondary"})),ModelContextError);
  assert.throws(()=>json.parse(response("json_schema",{tool_calls:[call]})),ModelContextError);
  assert.throws(()=>prepareGeneration(router,messages).parse(response("answer_tool")),ModelContextError);
});
