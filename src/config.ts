export type IntegrationKey = 'canvas' | 'script' | 'topic';
export type Integrations = Record<IntegrationKey, string>;
export const defaultIntegrations: Integrations = {
  canvas: 'http://192.168.10.52:18081/',
  script: 'http://192.168.10.52:18085/',
  topic: '',
};
export const integrationNames: Record<IntegrationKey, string> = { canvas: '巨豹画布', script: '剧本智能体', topic: '剧本选题' };
export const tools = [
  { id:'video', name:'AI 视频生成', description:'从灵感快速生成视频', icon:'ic-home-video-color', tag:'工具', target:'canvas', placeholder:'描述你想要的视频画面、镜头语言与氛围…' },
  { id:'storyboard', name:'AI 分镜图', description:'剧本快速生成分镜图', icon:'ic-home-pic-color', tag:'工具', target:'canvas', placeholder:'粘贴一段剧本，整理分镜需求…' },
  { id:'parse', name:'剧本拉片', description:'从视频逐帧还原台词与分镜，生成剧本', icon:'ic-home-video-parse-color', tag:'Agent', fresh:true, placeholder:'记录参考视频和拉片需求…' },
  { id:'agent', name:'Agent 自主创作', description:'Agent 自动完成创作', icon:'ic-home-agent-color', tag:'Agent', target:'script', placeholder:'一句话描述故事灵感，或详细告诉我你想创作的内容…' },
  { id:'doctor', name:'剧本医生', description:'评分诊断、问题检查，一次看清修改方向', icon:'ic-home-script-scoring-color', tag:'Agent', target:'script', placeholder:'粘贴剧本，说明希望重点诊断的方向…' },
  { id:'novel', name:'小说转剧本', description:'将小说内容快速整理成剧本', icon:'ic-home-novel-color', tag:'Agent', target:'script', placeholder:'粘贴小说节选，说明改编集数和风格…' },
  { id:'translate', name:'剧本翻译', description:'多语言剧本智能翻译', icon:'ic-home-script-color', tag:'Agent', target:'script', placeholder:'粘贴需要翻译的剧本，说明目标语言…' },
] as const;
export type Tool = typeof tools[number];
