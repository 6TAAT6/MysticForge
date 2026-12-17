import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeWorkspace, updateProject, validToolUrl } from '../src/model.ts';
const item = { id: 'a', name: '第一部短剧', kind: 'canvas' as const, style: '真人', updatedAt: 100, deletedAt: null, description: '' };
test('项目进入回收站后保留内容，恢复后可继续编辑，其他项目不受影响', () => {
 const items = [item, { ...item, id:'b', name:'另一部短剧' }];
 const removed = updateProject(items, 'a', { deletedAt: 200 });
 assert.equal(removed[0].deletedAt, 200);
 assert.equal(removed[0].name, '第一部短剧');
 assert.equal(removed[1].deletedAt, null);
 assert.equal(items[0].deletedAt, null);
 assert.notEqual(removed[0], items[0]);
 assert.equal(removed[1], items[1]);
 const restored = updateProject(removed, 'a', { deletedAt: null, name:'重新开始' });
 assert.equal(restored[0].deletedAt, null);
 assert.equal(restored[0].name, '重新开始');
});
test('损坏或旧格式浏览器数据不会让工作台白屏', () => {
 assert.deepEqual(decodeWorkspace('{broken'), { projects: [], assets: [] });
 for (const raw of [null, 'null', '[]', 'false', '42', '{"projects":{},"assets":null}']) {
  assert.deepEqual(decodeWorkspace(raw), { projects: [], assets: [] });
 }
 assert.deepEqual(decodeWorkspace(JSON.stringify({ projects:[null, { id:3 }, item], assets:[{ bad:true }] })), { projects:[item], assets:[] });
});
test('持久化内容过滤错误字段类型，同时保留其他有效项目和素材', () => {
 const asset = { id: 'asset-1', name: '主角', category: '人设', description: '女主角', updatedAt: 120, deletedAt: null };
 const raw = JSON.stringify({ projects: [
  { ...item, name: {} }, { ...item, style: null }, { ...item, kind: 'unknown' },
  { ...item, updatedAt: '100' }, { ...item, deletedAt: false }, { ...item, description: [] }, item,
 ], assets: [
  null, { ...asset, name: 3 }, { ...asset, category: '未知' }, { ...asset, updatedAt: null },
  { ...asset, deletedAt: '100' }, { ...asset, description: {} }, asset,
 ] });
 assert.deepEqual(decodeWorkspace(raw), { projects: [item], assets: [asset] });
});
test('素材预览只恢复本地位图数据，危险或远程预览不影响素材正文恢复', () => {
 const asset = { id: 'asset-1', name: '主角', category: '人设', description: '保留素材说明', updatedAt: 120, deletedAt: null };
 for (const preview of ['javascript:alert(1)', 'https://example.com/track.png', 'data:image/svg+xml;base64,PHN2Zy8+', 'data:text/html;base64,SGVsbG8=', 42, null, {}, 'data:image/png;base64,']) {
  assert.deepEqual(decodeWorkspace(JSON.stringify({ assets: [{ ...asset, preview }] })).assets, [asset]);
 }
 for (const preview of ['data:image/png;base64,aGVsbG8=', 'data:image/jpeg;base64,aGVsbG8=', 'data:image/webp;base64,aGVsbG8=']) {
  assert.deepEqual(decodeWorkspace(JSON.stringify({ assets: [{ ...asset, preview }] })).assets, [{ ...asset, preview }]);
 }
});
test('工具入口拒绝脚本、凭据和非网页协议，接受已配置的内网服务', () => {
 assert.equal(validToolUrl('javascript:alert(1)'), false);
 assert.equal(validToolUrl('data:text/html,hello'), false);
 assert.equal(validToolUrl('https://admin:secret@example.com'), false);
 assert.equal(validToolUrl('file:///tmp/index.html'), false);
 assert.equal(validToolUrl('/relative-path'), false);
 assert.equal(validToolUrl('https://'), false);
 assert.equal(validToolUrl('http://192.168.10.45:3000/'), true);
 assert.equal(validToolUrl('https://znt.jubaohuyuxlb.com/'), true);
});
