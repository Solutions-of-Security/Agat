import { fixturePort } from "./fixture-port.mjs";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../../apps/coordinator/dist/config.js";
import { AgatStore } from "../../apps/coordinator/dist/database.js";
import { createCoordinatorServer } from "../../apps/coordinator/dist/server.js";

export async function withRemote(run, {adminToken = "", modelEndpoints = [], inputModes = ["text/plain"], outputModes = ["text/plain"]} = {}) {
  const directory = await mkdtemp(path.join(tmpdir(),"agat-a2a-registration-"));
  const port = fixturePort();
  const origin = "http://127.0.0.1:" + port;
  const endpoint = "https://peer.invalid/agent";
  const store = new AgatStore(":memory:",{ seedDemo:false, artifactsDir:directory, credentialsKey:"test-local-only-a2a-browser",
    modelEndpoints:[endpoint,"https://provider.invalid/v1",...modelEndpoints], modelA2APolicy:{allowLoopback:false,timeoutMs:3000,maxResponseBytes:65536} });
  const shutdown = new AbortController();
  const server = createCoordinatorServer({...loadConfig(),host:"127.0.0.1",port,authMode:"legacy",deploymentProfile:"single-user",
    adminToken,serveWeb:true,allowedOrigins:[origin],oidcEnabled:false,mcpEnabled:false,
    a2aEnabled:true,a2aOutboundEnabled:true,temporalEnabled:false,sandboxEnabled:false,localWorkerLauncherEnabled:false},
    store,undefined,undefined,undefined,undefined,undefined,shutdown.signal);
  try {
    const remote = store.createA2ARemote({agentCardUrl:"https://peer.invalid/card",auth:{mode:"none"}},{
      name:"Проверка отчётов",description:"Fixture",agentCardUrl:"https://peer.invalid/card",interfaceUrl:endpoint,
      protocolVersion:"1.0",tenant:null,skillId:"review",skillName:"Проверить",inputModes,outputModes,
      capabilities:{streaming:false,pushNotifications:false},cardSha256:"a".repeat(64),
    });
    server.listen(port,"127.0.0.1");
    await once(server,"listening");
    await run({store,remote,origin,endpoint});
  } finally {
    shutdown.abort();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(directory, { recursive:true, force:true });
  }
}
