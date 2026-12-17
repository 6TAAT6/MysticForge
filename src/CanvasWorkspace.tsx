import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ExternalLink, Layers3, LoaderCircle, RotateCcw } from 'lucide-react';
import { CANVAS_ORIGIN, isCanvasMessage } from './canvas-links';
import './CanvasWorkspace.css';

type Props = {title:string; src:string|null; backLabel:string; missing?:boolean; externalUrl?:string; onBack:()=>void; registerExit:(guard:(()=>Promise<boolean>)|null)=>void};
type PendingExit = {id:string;resolve:(ok:boolean)=>void;promise:Promise<boolean>;timer:ReturnType<typeof setTimeout>};

export default function CanvasWorkspace({title,src,backLabel,missing=false,externalUrl,onBack,registerExit}:Props) {
  const frame=useRef<HTMLIFrameElement>(null);
  const pending=useRef<PendingExit|null>(null);
  const [ready,setReady]=useState(false);
  const [saving,setSaving]=useState(false);
  const [error,setError]=useState('');
  const onBackRef=useRef(onBack);
  onBackRef.current=onBack;
  const finish=useCallback((ok:boolean,message='')=>{
    const request=pending.current;
    if (!request) return;
    clearTimeout(request.timer);
    pending.current=null;
    setSaving(false);
    setError(message);
    request.resolve(ok);
  },[]);
  const prepareExit=useCallback(()=>{
    if (!src || missing || !ready) return Promise.resolve(true);
    if (pending.current) return pending.current.promise;
    if (!frame.current?.contentWindow) { setError('画布还在打开，请稍后重试返回。'); return Promise.resolve(false); }
    const id=globalThis.crypto?.randomUUID?.() || `exit-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let resolve!:(ok:boolean)=>void;
    const promise=new Promise<boolean>(done=>{resolve=done;});
    const timer=setTimeout(()=>finish(false,'保存确认超时，画布仍保留在当前页面。请检查画布状态后重试返回。'),15000);
    pending.current={id,resolve,promise,timer};
    setError('');setSaving(true);
    frame.current.contentWindow.postMessage({type:'tiangong-canvas-prepare-exit',requestId:id},CANVAS_ORIGIN);
    return promise;
  },[src,missing,ready,finish]);
  useEffect(()=>{registerExit(prepareExit);return()=>registerExit(null);},[prepareExit,registerExit]);
  useEffect(()=>{
    const receive=(event:MessageEvent)=>{
      if(!isCanvasMessage(event,frame.current?.contentWindow))return;
      if(event.data.type==='tiangong-canvas-ready')setReady(true);
      else if(event.data.type==='tiangong-canvas-back')onBackRef.current();
      else if(event.data.requestId===pending.current?.id)finish(event.data.ok,event.data.ok?'':'画布尚未保存成功，请保留本页并重试返回。');
    };
    window.addEventListener('message',receive);
    return()=>{window.removeEventListener('message',receive);const request=pending.current;if(request){clearTimeout(request.timer);request.resolve(false);pending.current=null;}};
  },[finish]);
  return <div className="canvas-workspace">
    <header className="canvas-workspace-header">
      <button className="canvas-workspace-back" onClick={onBack} disabled={saving}><ArrowLeft size={18}/>{saving?'正在保存…':backLabel}</button>
      <span className="canvas-workspace-divider"/>
      <div className="canvas-workspace-heading"><Layers3 size={18}/><h1>{title}</h1><span>巨豹画布</span></div>
      {src&&!missing&&<span className="canvas-workspace-status" role="status">{saving?<><LoaderCircle size={14}/>正在保存修改</>:ready?'创作空间已打开':'正在打开画布…'}</span>}
    </header>
    {error&&<div className="canvas-workspace-error" role="alert"><span>{error}</span><button onClick={onBack} disabled={saving}><RotateCcw size={14}/>重试返回</button></div>}
    {missing||!src?<main className="canvas-workspace-empty"><Layers3 size={40}/><h2>{missing?'未找到这个画布项目':externalUrl?'这个画布需要在新标签页打开':'画布连接暂不可用'}</h2><p>{missing?'项目可能已删除，或此链接不是画布项目。':externalUrl?'当前连接的画布不是工作台画布副本，需要单独登录，无法嵌入工作台使用。':'请返回工作台，在工具连接中选择当前画布副本。'}</p>{!missing&&externalUrl&&<button onClick={()=>window.open(externalUrl,'_blank','noopener,noreferrer')}>在新标签页打开<ExternalLink size={16}/></button>}<button onClick={onBack}>{backLabel}<ArrowLeft size={16}/></button></main>:<iframe ref={frame} inert={!ready} className="canvas-workspace-frame" title={`${title} · 创作空间`} src={src} referrerPolicy="no-referrer" allow="clipboard-read; clipboard-write; fullscreen" sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-modals allow-popups allow-popups-to-escape-sandbox"/>}
  </div>;
}
