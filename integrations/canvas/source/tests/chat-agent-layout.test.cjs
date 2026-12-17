// 在真实 HTML/CSS 上检查嵌入区的收缩约束；实际几何由浏览器验收。
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {JSDOM}=require('jsdom');
const html=fs.readFileSync(path.join(__dirname,'../static/gpt-chat.html'),'utf8');
function page(embed){
    const dom=new JSDOM(html,{url:'http://127.0.0.1:13021/static/gpt-chat.html'});
    if(embed)dom.window.document.documentElement.classList.add('agent-embed','studio-ui-scaled');
    return dom;
}
test('创作助手底部操作行保留高度，输入框在窄高度时允许收缩',()=>{
    const dom=page(true),{document,getComputedStyle}=dom.window;
    const input=getComputedStyle(document.getElementById('messageInput'));
    const foot=getComputedStyle(document.querySelector('.composer-inside-foot'));
    assert.equal(input.flexShrink,'1');assert.equal(input.flexBasis,'120px');assert.equal(input.maxHeight,'120px');assert.equal(input.minHeight,'42px');
    assert.equal(foot.flexShrink,'0');assert.equal(foot.minHeight,'32px');
    dom.window.close();
});
test('仅嵌入助手解除全局缩放带来的身体最小高度约束',()=>{
    const embedded=page(true);assert.equal(embedded.window.getComputedStyle(embedded.window.document.body).minHeight,'0px');embedded.window.close();
    assert.match(html,/html\.agent-embed body[\s\S]*?min-height:0 !important/);
});
