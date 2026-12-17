import {useCallback,useEffect,useRef,useState} from 'react';
import {ArrowLeft,ExternalLink,LoaderCircle,RotateCcw,Sparkles} from 'lucide-react';
import {isAgentMessage} from './agent-links';
import './AgentWorkspace.css';

type Props={src:string|null;external?:boolean;onBack:()=>void;registerExit:(guard:(()=>Promise<boolean>)|null)=>void};
type PendingExit={id:string;resolve:(ok:boolean)=>void;promise:Promise<boolean>;timer:ReturnType<typeof setTimeout>};

export default function AgentWorkspace({src,external=false,onBack,registerExit}:Props){
  const frame=useRef<HTMLIFrameElement>(null);
  const pending=useRef<PendingExit|null>(null);
  const [ready,setReady]=useState(false);
  const [leaving,setLeaving]=useState(false);
  const [error,setError]=useState('');
  const [loadDelayed,setLoadDelayed]=useState(false);
  const [revision,setRevision]=useState(0);
  const onBackRef=useRef(onBack);
  onBackRef.current=onBack;
  const origin=src?new URL(src).origin:'';
  const finish=useCallback((ok:boolean,message='')=>{
    const request=pending.current;
    if(!request)return;
    clearTimeout(request.timer);pending.current=null;setLeaving(false);setError(message);request.resolve(ok);
  },[]);
  const prepareExit=useCallback(()=>{
    if(!src||!ready)return Promise.resolve(true);
    if(pending.current)return pending.current.promise;
    if(!frame.current?.contentWindow){setError('智能体还在连接，请稍后重试。');return Promise.resolve(false);}
    const id=globalThis.crypto?.randomUUID?.()||`agent-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let resolve!:(ok:boolean)=>void;
    const promise=new Promise<boolean>(done=>{resolve=done;});
    const timer=setTimeout(()=>finish(false,'尚未收到保存确认，当前智能体页面已保留。请检查输入后重试返回。'),15000);
    pending.current={id,resolve,promise,timer};setLeaving(true);setError('');
    frame.current.contentWindow.postMessage({type:'tiangong-agent-prepare-exit',requestId:id},origin);
    return promise;
  },[src,ready,origin,finish]);
  useEffect(()=>{registerExit(prepareExit);return()=>registerExit(null);},[prepareExit,registerExit]);
  useEffect(()=>{
    const receive=(event:MessageEvent)=>{
      if(!isAgentMessage(event,frame.current?.contentWindow,origin))return;
      if(event.data.type==='tiangong-agent-ready'){setReady(true);setLoadDelayed(false);}
      else if(event.data.type==='tiangong-agent-back')onBackRef.current();
      else if(event.data.requestId===pending.current?.id)finish(event.data.ok,event.data.ok?'':'当前输入尚未保存，智能体页面已保留。请保留输入后重试返回。');
    };
    window.addEventListener('message',receive);
    return()=>{window.removeEventListener('message',receive);const request=pending.current;if(request){clearTimeout(request.timer);request.resolve(false);pending.current=null;}};
  },[origin,finish]);
  useEffect(()=>{
    if(!src||ready||external)return;
    const timer=setTimeout(()=>setLoadDelayed(true),20000);
    return()=>clearTimeout(timer);
  },[src,ready,revision]);
  const reload=async()=>{
    if(!await prepareExit())return;
    setReady(false);setLoadDelayed(false);setError('');setRevision(value=>value+1);
  };
  return <div className="agent-workspace">
    <header className="agent-workspace-header">
      <button className="agent-workspace-back" disabled={leaving} onClick={onBack}><ArrowLeft size={18}/>{leaving?'正在保存…':'返回工作台'}</button>
      <span className="agent-workspace-divider"/>
      <h1><Sparkles size={19}/>剧本智能体</h1>
      <span className="agent-workspace-status" role="status">{leaving?'正在保留当前输入':external?'需在新标签页使用':ready?'创作空间已连接':'正在连接智能体…'}</span>
      {src&&!external&&<button className="agent-workspace-reload" disabled={leaving} onClick={()=>void reload()} aria-label="重新载入智能体"><RotateCcw size={16}/></button>}
    </header>
    {error&&<div className="agent-workspace-error" role="alert"><span>{error}</span><button disabled={leaving} onClick={onBack}>重试返回</button></div>}
    {src&&external?<main className="agent-workspace-empty"><Sparkles size={36}/><h2>这个智能体需要在新标签页打开</h2><p>当前连接的智能体不是工作台副本，无法嵌入工作台使用，请在新标签页中打开。</p><button onClick={()=>window.open(src,'_blank','noopener,noreferrer')}>在新标签页打开<ExternalLink size={16}/></button><button onClick={onBack}>返回工作台<ArrowLeft size={16}/></button></main>:!src?<main className="agent-workspace-empty"><Sparkles size={36}/><h2>请先连接剧本智能体</h2><p>返回工作台，在工具连接中填写智能体地址。</p><button onClick={onBack}>返回工作台<ArrowLeft size={16}/></button></main>:<div className="agent-workspace-content">
      <iframe key={revision} ref={frame} inert={!ready} className="agent-workspace-frame" title="剧本智能体创作空间" src={src} referrerPolicy="no-referrer" allow="clipboard-read; clipboard-write; fullscreen" sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-modals allow-popups allow-popups-to-escape-sandbox"/>
      {!ready&&<div className="agent-workspace-connecting" role="status">{loadDelayed?<Sparkles size={30}/>:<LoaderCircle size={30} className="agent-workspace-spinner"/>}<h2>{loadDelayed?'智能体暂未连接':'正在打开剧本智能体'}</h2><p>{loadDelayed?'连接时间较长，可以重新载入，或返回工作台稍后再试。':'连接完成后，即可在这里继续创作。'}</p>{loadDelayed&&<button onClick={()=>void reload()}><RotateCcw size={16}/>重新载入</button>}</div>}
    </div>}
  </div>;
}
