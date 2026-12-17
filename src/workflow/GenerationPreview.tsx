import {useEffect,useMemo,useRef,useState} from 'react';
import {ArrowDown,Download,FileText,LoaderCircle,Pause,Play,TriangleAlert} from 'lucide-react';
import {isNearPreviewEnd} from './preview-state';
import type {PreviewState} from './preview-state';

export default function GenerationPreview({title,preview,onDownload,onDismiss}:{title:string;preview:PreviewState;onDownload:()=>void;onDismiss?:()=>void}){
 const scroll=useRef<HTMLDivElement>(null);
 const [following,setFollowing]=useState(true);
 const text=preview.snapshot?.text||'';
 const characters=useMemo(()=>text.replace(/\s/g,'').length,[text]);
 const preparing=preview.snapshot?.kind==='preparation';
 const failed=preview.status==='failed';
 const interrupted=preview.status==='interrupted';
 const progress=preview.progress;
 const toBottom=()=>{const element=scroll.current;if(element)element.scrollTop=element.scrollHeight;};
 useEffect(()=>{if(following)toBottom();},[text,following]);
 return <section className={`wf-stream ${failed?'wf-stream-failed':''}`} aria-label={`${title}实时预览`}>
  <header className="wf-stream-head"><div><span className="wf-stream-eyebrow">{preparing?'原文整理':'实时创作'}</span><h3>{title}</h3><p>{preview.snapshot?.label||'正在连接模型，收到正文后会显示在这里。'}</p></div><span className={`wf-stream-badge ${failed||interrupted?'warning':''}`} role="status">{failed?<TriangleAlert size={13}/>:interrupted?<Pause size={13}/>:<LoaderCircle className="spin" size={13}/>} {failed?'未完成':interrupted?'等待恢复':'进行中'}</span></header>
  <div className="wf-stream-toolbar"><span>{characters.toLocaleString()} 字符{preparing?' · 整理内容，不作为最终稿':''}</span><button type="button" aria-pressed={following} onClick={()=>setFollowing(value=>!value)}>{following?<Pause size={13}/>:<Play size={13}/>}跟随最新：{following?'开启':'关闭'}</button></div>
  <div ref={scroll} className="wf-stream-reading" tabIndex={0} aria-label={`${title}生成正文`} onScroll={event=>{if(!isNearPreviewEnd(event.currentTarget))setFollowing(false);}}>
   {text?<div className="wf-stream-text">{text}</div>:<div className="wf-stream-empty"><FileText size={27}/><p>{failed?'本次任务未取得可展示正文。':'正在准备本阶段内容，正文将逐步显示。'}</p><small>完成后自动保存并切换为稿件视图。</small></div>}
  </div>
  <footer className="wf-stream-footer"><div className="wf-stream-progress">{progress?<><progress aria-label="本阶段处理进度" max={Math.max(1,progress.total)} value={progress.current}/><span>{progress.label} · {progress.current}/{progress.total}</span></>:<span>{failed?'片段尚未完成，请核对后使用。':interrupted?'已保留收到的文字，恢复查询会继续原任务。':'正在接收模型输出，完成后再确认稿件。'}</span>}</div><div>{!following&&<button type="button" className="secondary" onClick={()=>{setFollowing(true);toBottom();}}><ArrowDown size={13}/>回到底部</button>}{failed&&text&&<button type="button" className="secondary" onClick={onDownload}><Download size={13}/>下载未完成片段</button>}{failed&&onDismiss&&<button type="button" className="wf-text-button" onClick={onDismiss}>返回已保存稿件</button>}</div></footer>
  {failed&&<p className="wf-stream-warning">本次生成未完成，以下片段没有写入正式稿件。{preview.error}</p>}
 </section>;
}
