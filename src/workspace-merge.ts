import type { Workspace, Project, Asset } from './model';

export type RecordBaseline = {collection:'projects';record:Project}|{collection:'assets';record:Asset};

function same(a:unknown,b:unknown):boolean {
  if(a===b)return true;
  if(!a||!b||typeof a!=='object'||typeof b!=='object')return false;
  const left=a as Record<string,unknown>,right=b as Record<string,unknown>;
  const keys=Object.keys(left).filter(key=>left[key]!==undefined);
  return keys.length===Object.keys(right).filter(key=>right[key]!==undefined).length&&keys.every(key=>left[key]===right[key]);
}

function mergeRecords<T extends {id:string}>(base:T[],proposed:T[],latest:T[]):T[]|null {
  const before=new Map(base.map(item=>[item.id,item]));
  const after=new Map(proposed.map(item=>[item.id,item]));
  const current=new Map(latest.map(item=>[item.id,item]));
  for(const id of new Set([...before.keys(),...after.keys()])){
    const oldItem=before.get(id),newItem=after.get(id);
    if(same(oldItem,newItem))continue;
    // 只应用本标签实际修改的记录；同一记录的并发修改需要使用者核对。
    if(!same(current.get(id),oldItem)&&!same(current.get(id),newItem))return null;
    if(newItem)current.set(id,newItem);else current.delete(id);
  }
  return [...current.values()];
}

export function mergeWorkspace(base:Workspace,proposed:Workspace,latest:Workspace,editing?:RecordBaseline):Workspace|null {
  if(editing&&!same(latest[editing.collection].find(item=>item.id===editing.record.id),editing.record))return null;
  const projects=mergeRecords(base.projects,proposed.projects,latest.projects);
  const assets=mergeRecords(base.assets,proposed.assets,latest.assets);
  return projects&&assets?{projects,assets}:null;
}
