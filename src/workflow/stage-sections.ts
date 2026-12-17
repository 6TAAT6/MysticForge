const bareEpisodeHeading=/^[ \t]{0,3}(第[ \t]*[0-9零〇一二三四五六七八九十百两]+[ \t]*集(?:[ \t：:]+[^\r\n]*?)?)[ \t]*\r?\n?$/;
export type TextSection={title:string;start:number;end:number;bodyStart:number;body:string};
export function splitSections(text:string,level:number,episodeTitles=false):TextSection[]{
 const starts:{title:string;start:number;bodyStart:number}[]=[];
 let offset=0;let fence:{character:string;length:number}|null=null;
 for(const line of text.split(/(?<=\n)/)){
  const content=line.replace(/\r?\n$/,'');
  const marker=content.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if(fence){
   if(marker&&marker[1][0]===fence.character&&marker[1].length>=fence.length&&/^[ \t]*$/.test(marker[2]))fence=null;
  }
  else if(marker&&(marker[1][0]==='~'||!marker[2].includes('`')))fence={character:marker[1][0],length:marker[1].length};
  else{
   const match=line.match(new RegExp(`^#{${level}}[ \\t]+(.+?)[ \\t]*\\r?\\n?$`));
   const episode=episodeTitles?line.match(bareEpisodeHeading):null;
   const heading=match||episode;
   if(heading)starts.push({title:heading[1],start:offset,bodyStart:offset+line.length});
  }
  offset+=line.length;
 }
 if(!starts.length)return [{title:'正文',start:0,end:text.length,bodyStart:0,body:text}];
 if(starts[0].start>0&&text.slice(0,starts[0].start).trim())starts.unshift({title:'概览',start:0,bodyStart:0});
 return starts.map((entry,index)=>{const end=starts[index+1]?.start??text.length;return {...entry,end,body:text.slice(entry.bodyStart,end)};});
}
export function splitEpisodeSections(text:string):TextSection[]{return splitSections(text,2,true);}
export function replaceBody(text:string,section:TextSection,body:string):string{
 return text.slice(0,section.bodyStart)+body+(section.end<text.length&&!body.endsWith('\n')?'\n':'')+text.slice(section.end);
}
export function removeSection(text:string,section:TextSection):string{return text.slice(0,section.start)+text.slice(section.end);}
export function renameSection(text:string,section:TextSection,title:string,level=2):string{
 const clean=title.replace(/[\r\n]+/g,' ').trim();
 if(!clean||clean===section.title.trim())return text;
 const original=text.slice(section.start,section.bodyStart);
 const prefix=original.match(/^#{1,6}[ \t]+/)?.[0]||(bareEpisodeHeading.test(clean)?original.match(/^[ \t]{0,3}/)?.[0]||'':'#'.repeat(level)+' ');
 const suffix=original.match(/[ \t]*(?:\r\n|\n|\r)?$/)?.[0]||'';
 const heading=original?prefix+clean+suffix:'#'.repeat(level)+' '+clean+'\n';
 return text.slice(0,section.start)+heading+text.slice(section.bodyStart);
}
export function nextEpisodeNumber(text:string):number{
 const used=new Set<number>();
 for(const block of splitEpisodeSections(text)){
  const match=/^第\s*([0-9零〇一二三四五六七八九十百两]+)\s*集/.exec(block.title);
  if(!match)continue;
  if(/^\d+$/.test(match[1])){used.add(Number(match[1]));continue;}
  const digits:Record<string,number>={零:0,〇:0,一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9};
  let value=0,pending=0;
  for(const char of match[1]){if(char in digits)pending=digits[char];else{value+=(pending||1)*(char==='十'?10:100);pending=0;}}
  used.add(value+pending);
 }
 let next=1;while(used.has(next))next++;
 return next;
}
