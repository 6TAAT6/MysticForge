import {useMemo,useState} from 'react';
import Markdown from 'react-markdown';
import {Plus,Save,Trash2,UserRound} from 'lucide-react';
import {splitSections,splitEpisodeSections,replaceBody,removeSection,renameSection,nextEpisodeNumber} from './stage-sections';
import type {TextSection} from './stage-sections';
import type {StageId} from './model';

function ReadText({text}:{text:string}){return <Markdown components={{a:({children})=><span>{children}</span>,img:({alt})=><span>{alt}</span>}}>{text||'尚未填写'}</Markdown>;}
function Fields({text,level,editing,onChange}:{text:string;level:number;editing:boolean;onChange:(text:string)=>void}){
 const fields=useMemo(()=>splitSections(text,level),[text,level]);
 return <div className="wf-fields">{fields.map((field,index)=><section className={`wf-field ${['故事梗概','故事总览','正文','概览'].includes(field.title.trim())?'wide':''}`} key={index}><h4>{field.title}</h4>{editing?<textarea aria-label={field.title} value={field.body} onChange={e=>onChange(replaceBody(text,field,e.target.value))}/>:<ReadText text={field.body}/>}</section>)}</div>;
}

export default function StructuredStage({stage,text,editing,disabled,onChange,onSave}:{stage:StageId;text:string;editing:boolean;disabled:boolean;onChange:(text:string)=>void;onSave:()=>void}){
 const blocks=useMemo(()=>stage==='script'||stage==='outline'?splitEpisodeSections(text):splitSections(text,2),[text,stage]);
 const [selected,setSelected]=useState(0);
 const active=blocks[Math.min(selected,blocks.length-1)];
 const isPeople=stage==='characters';const isOutline=stage==='outline';
 const updateBody=(body:string)=>onChange(replaceBody(text,active,body));
 const toolbar=<div className="wf-structured-actions">{editing&&<><button className="wf-text-button" disabled={disabled} onClick={()=>{onChange(removeSection(text,active));setSelected(0);}}><Trash2 size={14}/>删除{isPeople?'人物':'分集'}</button><button className="primary" disabled={disabled} onClick={onSave}><Save size={14}/>保存</button></>}</div>;
 if(stage==='synopsis')return <div className="wf-story-card"><h3>故事总览</h3><Fields text={text} level={2} editing={editing&&!disabled} onChange={onChange}/>{editing&&<button className="primary" onClick={onSave}><Save size={14}/>保存</button>}</div>;
 const add=()=>{const suffix=isPeople?'\n\n## 新人物\n### 角色定位\n\n### 性格\n\n### 人物背景\n\n### 能力设定\n\n':`\n\n## 第${nextEpisodeNumber(text)}集 新分集\n${isOutline?'### 场景1\n#### 地点\n\n#### 场景推进\n\n#### 场景冲突\n\n':'\n'}`;onChange(text+suffix);setSelected(blocks.length);};
 return <div className={`wf-structured ${isPeople?'people':''}`}><aside className="wf-structured-list"><div className="wf-structured-list-head"><div><h3>{isPeople?'人物墙':isOutline?'分集大纲':'分集正文'}</h3><small>{blocks.length} {isPeople?'个人物条目':'个内容条目'}</small></div>{editing&&<button aria-label={isPeople?'新增人物':'新增分集'} disabled={disabled} onClick={add}><Plus size={17}/></button>}</div><div className={isPeople?'wf-character-wall':'wf-episode-list'}>{blocks.map((block,index)=><button key={index} className={active===block?'selected':''} onClick={()=>setSelected(index)}>{isPeople?<span className="wf-person-avatar"><UserRound size={16}/></span>:<small>{/^第.+集/.test(block.title)?'分集':'资料'}</small>}<strong>{block.title}</strong><span>{block.body.replace(/[#*]/g,'').trim().slice(0,50)}</span></button>)}</div></aside><section className="wf-structured-detail"><header><div><small>{isPeople?'人物小传':isOutline?'场景推进':'剧本正文'}</small><SectionTitle title={active.title} editing={editing&&!disabled} onChange={title=>onChange(renameSection(text,active,title))}/></div>{toolbar}</header>{isPeople?<Fields text={active.body} level={3} editing={editing&&!disabled} onChange={updateBody}/>:isOutline?<Scenes text={active.body} editing={editing&&!disabled} onChange={updateBody}/>:editing?<textarea className="wf-episode-editor" aria-label={`${active.title}正文`} value={active.body} disabled={disabled} onChange={e=>updateBody(e.target.value)}/>:<div className="wf-script-reading"><ReadText text={active.body}/></div>}</section></div>;
}

function Scenes({text,editing,onChange}:{text:string;editing:boolean;onChange:(text:string)=>void}){
 const scenes=useMemo(()=>splitSections(text,3),[text]);
 return <div className="wf-scenes">{scenes.map((scene:TextSection,index)=><article key={index}><SectionTitle title={scene.title} editing={editing} onChange={title=>onChange(renameSection(text,scene,title,3))}/><Fields text={scene.body} level={4} editing={editing} onChange={body=>onChange(replaceBody(text,scene,body))}/></article>)}</div>;
}

function SectionTitle({title,editing,onChange}:{title:string;editing:boolean;onChange:(title:string)=>void}){
 if(!editing)return <h3>{title}</h3>;
 return <input key={title} aria-label="条目标题" defaultValue={title} onBlur={e=>{const next=e.target.value.trim();if(!next)e.target.value=title;else if(next!==title.trim())onChange(next);}} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();e.currentTarget.blur();}}}/>;
}
