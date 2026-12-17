import type { Project } from './model';

export const CANVAS_ORIGIN = 'http://192.168.10.52:18081';

export type CanvasRoute = {status:'ready'; title:string; backPath:string; project?:Project} | {status:'missing'; title:string; backPath:string};

export function resolveCanvasRoute(route:string, projects:Project[]):CanvasRoute|null {
  if (route === '/canvas') return {status:'ready',title:'智能画布',backPath:'/'};
  const match = /^\/projects\/([^/]+)\/canvas$/.exec(route);
  if (!match) return null;
  const project = /^[A-Za-z0-9_-]{1,128}$/.test(match[1]) ? projects.find(item => item.id===match[1] && item.kind==='canvas' && item.deletedAt===null) : undefined;
  return project ? {status:'ready',title:project.name,backPath:`/projects/${project.id}`,project} : {status:'missing',title:'未找到画布项目',backPath:'/projects'};
}

export function canvasProjectUrl(base: string, project: Pick<Project, 'id' | 'name'>): string {
  const target = new URL('/workbench/project.html', base);
  target.searchParams.set('project_id', project.id);
  target.searchParams.set('title', project.name);
  return target.href;
}

export function canvasFrameUrl(base:string, project?:Pick<Project,'id'|'name'>):string|null {
  try {
    const parsed = new URL(base);
    if (parsed.origin!==CANVAS_ORIGIN || parsed.username || parsed.password) return null;
    return project ? canvasProjectUrl(CANVAS_ORIGIN,project) : CANVAS_ORIGIN+'/';
  } catch { return null; }
}

export type CanvasMessage = {type:'tiangong-canvas-ready'|'tiangong-canvas-back'} | {type:'tiangong-canvas-exit-result';requestId:string;ok:boolean};
export function isCanvasMessage(event:{origin:string;source:unknown;data:unknown}, frame:unknown):event is {origin:string;source:unknown;data:CanvasMessage} {
  if (!frame || event.source!==frame || event.origin!==CANVAS_ORIGIN || !event.data || typeof event.data!=='object') return false;
  const data=event.data as Record<string,unknown>;
  if (data.type==='tiangong-canvas-ready' || data.type==='tiangong-canvas-back') return Object.keys(data).length===1;
  return data.type==='tiangong-canvas-exit-result' && Object.keys(data).length===3 && typeof data.ok==='boolean' && typeof data.requestId==='string' && /^[A-Za-z0-9_-]{1,96}$/.test(data.requestId);
}
