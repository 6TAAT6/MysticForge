// 使用生产页面的完整 Three.js 模块，统计资源分配/释放；不创建真实 WebGL 上下文。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function harness() {
    const stats = {};
    const pending = [];
    function resource(kind, properties) {
        stats[kind] ||= { allocated: 0, disposed: 0, active: 0 };
        const counts = stats[kind];
        counts.allocated++;
        counts.active++;
        return {
            ...properties,
            disposed: false,
            dispose() {
                assert.equal(this.disposed, false, `${kind} 不能重复释放`);
                this.disposed = true;
                counts.disposed++;
                counts.active--;
            },
        };
    }
    const elements = new Map();
    const element = id => {
        if (!elements.has(id)) elements.set(id, {
            value: id === 'distance' ? '4' : id === 'promptInput' ? '' : '0',
            clientWidth: 800, clientHeight: 600, style: {},
            classList: { contains() { return false; }, remove() {} },
            appendChild() {}, addEventListener() {},
        });
        return elements.get(id);
    };
    const THREE = {
        Scene: class { add() {} }, Color: class {},
        PerspectiveCamera: class { position = {}; lookAt() {} updateProjectionMatrix() {} },
        WebGLRenderer: class { domElement = {}; setSize() {} setPixelRatio() {} render() {} },
        PlaneGeometry: class { constructor(width, height) { return resource('geometry', { width, height }); } },
        MeshStandardMaterial: class { constructor(properties) { return resource('material', properties); } },
        MeshBasicMaterial: class { constructor(properties) { return resource('material', properties); } },
        Mesh: class { constructor(geometry, material) { this.geometry = geometry; this.material = material; this.scale = { set() {} }; } },
        GridHelper: class {}, AmbientLight: class {},
        DirectionalLight: class { position = { set() {} }; },
        TextureLoader: class {
            load(url, onLoad, onProgress, onError) {
                const texture = resource('texture', { url, image: { width: 4000, height: 3000 } });
                pending.push({ texture, complete: () => onLoad(texture), fail: () => onError?.(new Error('合成图片错误')) });
                return texture;
            }
        },
        MathUtils: { degToRad: value => value * Math.PI / 180 },
        DoubleSide: 2, SRGBColorSpace: 'srgb',
    };
    const context = vm.createContext({
        THREE,
        window: { addEventListener() {}, devicePixelRatio: 2 },
        document: { getElementById: element },
        ResizeObserver: class { observe() {} },
        requestAnimationFrame() {}, setTimeout() {},
    });
    const root = process.env.ANGLE_SOURCE_ROOT || path.join(__dirname, '..');
    const html = fs.readFileSync(path.join(root, 'static/angle.html'), 'utf8');
    const module = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1].replace(/import \* as THREE from 'three';/, '');
    vm.runInContext(module, context, { filename: 'angle.html:模块脚本' });
    return { stats, pending, run: source => vm.runInContext(source, context) };
}

test('连续换图 100 次后只保留当前图片的一套纹理、材质和几何体', t => {
    const env = harness();
    for (let i = 0; i < 100; i++) {
        env.run(`window.update3DTexture("synthetic-${i}.png")`);
        env.pending.at(-1).complete();
    }
    t.diagnostic(JSON.stringify({ 次数: 100, 资源计数: env.stats }));
    assert.equal(env.stats.texture.active, 1);
    assert.equal(env.stats.material.active, 1);
    assert.equal(env.stats.geometry.active, 1);
    assert.equal(env.run('cube.material.map.url'), 'synthetic-99.png');
    assert.equal(env.run('cube.material.map.image.width'), 4000);
    assert.equal(env.run('cube.material.map.image.height'), 3000);
    assert.equal(env.run('cube.geometry.width'), 3);
    assert.equal(env.run('cube.geometry.height'), 2.25);
});

test('较早图片加载晚到时释放其纹理，继续显示最后选中的图片', () => {
    const env = harness();
    env.run('window.update3DTexture("A.png"); window.update3DTexture("B.png");');
    env.pending[1].complete();
    env.pending[0].complete();
    assert.equal(env.run('cube.material.map.url'), 'B.png');
    assert.equal(env.pending[0].texture.disposed, true);
    assert.equal(env.stats.texture.active, 1);
    assert.equal(env.stats.material.active, 1);
});

test('图片加载失败保留当前图片并释放失败请求分配的纹理', () => {
    const env = harness();
    env.run('window.update3DTexture("A.png")');
    env.pending[0].complete();
    env.run('window.update3DTexture("broken.png")');
    env.pending[1].fail();
    assert.equal(env.run('cube.material.map.url'), 'A.png');
    assert.equal(env.pending[1].texture.disposed, true);
    assert.equal(env.stats.texture.active, 1);
});
