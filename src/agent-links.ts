export const AGENT_ORIGIN = 'http://192.168.10.52:18085';
// 只有工作台智能体副本接入了返回前保存确认；其他地址（常见为禁止嵌入的正式站点）改在新标签页打开。
export function isAgentCopy(value:string):boolean {
  try { return new URL(value).origin===AGENT_ORIGIN; } catch { return false; }
}

export function agentFrameUrl(value:string):string|null {
  try {
    const url=new URL(value);
    return ['http:','https:'].includes(url.protocol)&&!url.username&&!url.password?url.href:null;
  } catch { return null; }
}

export type AgentMessage = {type:'tiangong-agent-ready'|'tiangong-agent-back'} | {type:'tiangong-agent-exit-result';requestId:string;ok:boolean};

export function isAgentMessage(event:{origin:string;source:unknown;data:unknown},frame:unknown,origin:string):event is {origin:string;source:unknown;data:AgentMessage} {
  if(!frame||event.source!==frame||event.origin!==origin||!event.data||typeof event.data!=='object')return false;
  const data=event.data as Record<string,unknown>;
  if(data.type==='tiangong-agent-ready'||data.type==='tiangong-agent-back')return Object.keys(data).length===1;
  return data.type==='tiangong-agent-exit-result'&&Object.keys(data).length===3&&typeof data.ok==='boolean'&&typeof data.requestId==='string'&&/^[A-Za-z0-9_-]{1,96}$/.test(data.requestId);
}
