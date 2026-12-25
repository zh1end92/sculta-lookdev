import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { resolveRecipeAssets } from './polyhaven.mjs';
import { fetchOidnWeights } from './oidn.mjs';

async function copyFileEnsure(src, dst) {
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  await fsp.copyFile(src, dst);
}

async function copyDirFiltered(srcDir, dstDir, filterFn = () => true) {
  await fsp.mkdir(dstDir, { recursive: true });
  const entries = await fsp.readdir(srcDir, { withFileTypes: true });
  for (const e of entries) {
    const src = path.join(srcDir, e.name);
    const dst = path.join(dstDir, e.name);
    if (!filterFn(src, e)) continue;
    if (e.isDirectory()) {
      await copyDirFiltered(src, dst, filterFn);
    } else if (e.isFile()) {
      await fsp.copyFile(src, dst);
    }
  }
}

function buildStaticHtml(title, fallbackImages = []) {
  const fallbackJson = JSON.stringify(fallbackImages);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title} · Sculta LookDev</title>
<script type="importmap">
{
  "imports": {
    "three": "./vendor/three/build/three.webgpu.js",
    "three/webgpu": "./vendor/three/build/three.webgpu.js",
    "three/tsl": "./vendor/three/build/three.tsl.js",
    "three/examples/jsm/": "./vendor/three/examples/jsm/",
    "three/addons/": "./vendor/three/examples/jsm/",
    "three-mesh-bvh": "./vendor/three-mesh-bvh/src/index.js",
    "three-mesh-bvh/webgpu": "./vendor/three-mesh-bvh/src/webgpu/index.js",
    "three-gpu-pathtracer": "./vendor/three-gpu-pathtracer/src/index.js",
    "three-gpu-pathtracer/webgpu": "./vendor/three-gpu-pathtracer/src/webgpu/index.js",
    "oidn-webgpu": "./vendor/oidn-webgpu/dist/oidn.js"
  }
}
</script>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; overflow: hidden; background: #12151a;
    font-family: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; color: #eef2f6; }
  #stage { position: fixed; inset: 0; }
  #panel { position: fixed; top: 14px; left: 14px; width: 318px; max-height: calc(100vh - 28px);
    overflow-y: auto; padding: 14px 16px; border-radius: 12px;
    background: rgba(18, 22, 29, 0.86); backdrop-filter: blur(12px);
    border: 1px solid rgba(255,255,255,0.12); box-shadow: 0 12px 34px rgba(0,0,0,0.42);
    font-size: 12.5px; line-height: 1.5; z-index: 10; display: none; }
  #panel h1 { margin: 0 0 2px; font-size: 15px; font-weight: 650; }
  #panel .sub { color: #9aa7b8; font-size: 11.5px; margin-bottom: 10px; }
  .sec { margin: 10px 0 5px; font-size: 11px; color: #8c9bb0; letter-spacing: 0.04em; }
  .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px; }
  .grid3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
  button { padding: 7px 8px; border-radius: 8px; border: 1px solid rgba(255,255,255,0.14);
    background: rgba(255,255,255,0.06); color: #e5ecf4; font: inherit; font-size: 12px; cursor: pointer; }
  button:hover { background: rgba(255,255,255,0.14); }
  button.on { background: #2563eb; border-color: #3b82f6; color: #fff; }
  button.primary { width: 100%; margin-top: 8px; background: #16a34a; border-color: #22c55e; color: #fff; font-weight: 600; }
  button.primary:hover { background: #15803d; }
  .bar { height: 6px; border-radius: 999px; background: rgba(255,255,255,0.12); overflow: hidden; margin: 6px 0 4px; }
  .bar > i { display: block; height: 100%; width: 0%; background: linear-gradient(90deg, #3b82f6, #22c55e); transition: width 0.18s; }
  .stat { display: flex; justify-content: space-between; font-size: 11.5px; color: #b7c3d3; }
  .slider-row { display: flex; align-items: center; gap: 8px; margin: 4px 0; font-size: 11.5px; }
  .slider-row span { width: 68px; color: #b7c3d3; }
  .slider-row input { flex: 1; }
  .slider-row b { width: 38px; text-align: right; font-weight: 600; }
  .attr { margin-top: 10px; padding-top: 8px; border-top: 1px solid rgba(255,255,255,0.10);
    font-size: 10.5px; color: #8c9bb0; line-height: 1.45; }
  #overlay { position: fixed; inset: 0; display: grid; place-content: center; background: #12151a;
    color: #cbd5e1; text-align: center; z-index: 20; padding: 24px; }
  #overlay.hidden { display: none; }
  #fallback { position: fixed; inset: 0; display: none; flex-direction: column; align-items: center;
    justify-content: center; gap: 14px; padding: 20px; background: #12151a; z-index: 30; overflow-y: auto; }
  #fallback.show { display: flex; }
  #fb-banner { max-width: 820px; width: 100%; padding: 12px 16px; border-radius: 10px;
    background: rgba(37, 99, 235, 0.16); border: 1px solid rgba(59, 130, 246, 0.4);
    font-size: 13px; line-height: 1.55; color: #dbeafe; }
  #fb-tabs { display: flex; gap: 8px; flex-wrap: wrap; justify-content: center; }
  #fb-img { max-width: min(1080px, 94vw); max-height: 68vh; border-radius: 12px;
    box-shadow: 0 16px 48px rgba(0,0,0,0.55); border: 1px solid rgba(255,255,255,0.12); object-fit: contain; }
  #fb-cap { font-size: 12px; color: #9aa7b8; text-align: center; }
  #toggle-panel { position: fixed; top: 14px; right: 14px; z-index: 15; display: none; padding: 7px 12px;
    background: rgba(18,22,29,0.82); backdrop-filter: blur(8px); }
  body.headless #panel, body.headless #toggle-panel { display: none !important; }
</style>
</head>
<body>
<div id="stage"></div>

<div id="overlay">
  <div>
    <div id="status-msg" style="font-size:14px;font-weight:600;margin-bottom:6px">正在初始化 WebGPU 光追摄影棚…</div>
    <div style="font-size:11.5px;color:#8c9bb0">首次打开需载入 1K 扫描材质与 360° 天空，全程在你的本机显卡计算</div>
  </div>
</div>

<div id="fallback">
  <div id="fb-banner"></div>
  <div id="fb-tabs"></div>
  <img id="fb-img" alt="预渲染成品图" />
  <div id="fb-cap">几何：Sculta · 真实扫描材质与天空：Poly Haven (CC0) · 光追与降噪：three-gpu-pathtracer + oidn-webgpu</div>
</div>

<button id="toggle-panel">隐藏面板</button>

<div id="panel">
  <h1 id="title">${title}</h1>
  <div class="sub">WebGPU 物理光追 + OIDN 智能降噪</div>

  <div class="stat"><span id="stage-label">准备中</span><b id="sample-label">0 / 24 spp</b></div>
  <div class="bar"><i id="prog-fill"></i></div>

  <div class="sec">材质模式对比</div>
  <div class="grid">
    <button id="m-pbr" class="on">照片级真实材质</button>
    <button id="m-raw">Sculta 原始素模</button>
  </div>

  <div class="sec">速度与降噪</div>
  <div class="grid">
    <button id="dn-on" class="on">OIDN 降噪：开</button>
    <button id="dn-off">OIDN 降噪：关</button>
  </div>
  <div class="grid" style="margin-top:6px">
    <button id="sc-fast">极速预览 (0.75x)</button>
    <button id="sc-full" class="on">标准清晰 (1.0x)</button>
  </div>

  <div class="sec">真实 360° 天光时段</div>
  <div id="env-btns" class="grid3"></div>

  <div class="sec">物理相机机位</div>
  <div id="cam-btns" class="grid"></div>

  <div class="sec">相机与采样参数</div>
  <div class="slider-row"><span>曝光</span><input id="sl-exp" type="range" min="0.5" max="1.6" step="0.05" value="1.0"><b id="val-exp">1.00</b></div>
  <div class="slider-row"><span>光圈 f/</span><input id="sl-fstop" type="range" min="2.0" max="16" step="0.5" value="8.0"><b id="val-fstop">8.0</b></div>
  <div class="slider-row"><span>目标采样</span><input id="sl-spp" type="range" min="8" max="128" step="8" value="24"><b id="val-spp">24</b></div>

  <button id="btn-save" class="primary">保存当前高清 PNG 照片</button>

  <div class="attr">
    左键拖拽旋转 · 右键平移 · 滚轮缩放（停手几秒自动降噪出干净成图）<br />
    几何：Sculta · 材质/HDRI：Poly Haven (CC0) · 光追：three-gpu-pathtracer · 降噪：oidn-webgpu
  </div>
</div>

<script>
window.__FALLBACK_IMAGES__ = ${fallbackJson};
window.__showFallback = function (reasonHtml) {
  var ov = document.getElementById('overlay');
  if (ov) ov.classList.add('hidden');
  var fb = document.getElementById('fallback');
  var banner = document.getElementById('fb-banner');
  var tabs = document.getElementById('fb-tabs');
  var img = document.getElementById('fb-img');
  banner.innerHTML = reasonHtml;
  var list = window.__FALLBACK_IMAGES__ || [];
  if (list.length > 0) {
    tabs.innerHTML = '';
    list.forEach(function (item, idx) {
      var b = document.createElement('button');
      b.textContent = item.label;
      if (idx === 0) b.classList.add('on');
      b.onclick = function () {
        tabs.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
        img.src = item.src;
      };
      tabs.appendChild(b);
    });
    img.src = list[0].src;
  } else {
    img.style.display = 'none';
  }
  fb.classList.add('show');
};
if (location.protocol === 'file:') {
  window.__showFallback(
    '<b>不能直接双击本地 HTML 文件运行实时 3D 光追</b>（浏览器会拦截 file:// 协议加载模块与 3D 模型）。<br/>' +
    '请把整个文件夹上传到 <b>Cloudflare Pages / GitHub Pages / Vercel / Netlify</b> 生成 https 网址即可正常交互；下方先展示预渲染成品图：'
  );
}
</script>

<script type="module">
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { ScultaLookdevStudio } from './lib/lookdev-engine.mjs';

if (location.protocol === 'file:') {
  throw new Error('file:// protocol handled by fallback gallery');
}

const qs = new URLSearchParams(location.search);
const headless = qs.get('headless') === '1';
const saveId = qs.get('saveId') || '';
const envParam = qs.get('env') || undefined;
const camParam = qs.get('camera') || undefined;
const modeParam = qs.get('mode') || 'pbr';
const denoiseParam = qs.has('denoise') ? qs.get('denoise') !== '0' : undefined;
const samplesParam = qs.get('samples') ? Number(qs.get('samples')) : undefined;
const widthParam = qs.get('width') ? Number(qs.get('width')) : undefined;
const heightParam = qs.get('height') ? Number(qs.get('height')) : undefined;

if (headless) document.body.classList.add('headless');

const overlay = document.getElementById('overlay');
const statusMsg = document.getElementById('status-msg');
const panel = document.getElementById('panel');
const toggleBtn = document.getElementById('toggle-panel');
const stageLabel = document.getElementById('stage-label');
const sampleLabel = document.getElementById('sample-label');
const progFill = document.getElementById('prog-fill');

function logHeadless(msg) {
  if (headless && saveId) {
    fetch('/__log?id=' + encodeURIComponent(saveId), { method: 'POST', body: String(msg) }).catch(() => {});
  }
}

function failGracefully(err) {
  const msg = (err && err.message) ? err.message : String(err);
  if (headless && saveId) {
    fetch('/__error?id=' + encodeURIComponent(saveId), { method: 'POST', body: (err && err.stack) || msg }).catch(() => {});
    return;
  }
  window.__showFallback(
    '<b>当前浏览器或设备不支持实时 WebGPU 光线追踪</b>（已为你自动切换为预渲染成品图）。<br/>' +
    '建议用 <b>电脑版最新版 Chrome 或 Edge</b> 打开此链接体验 360° 实时光追交互。<br/>' +
    '<span style="opacity:0.75;font-size:11.5px">原因：' + msg.replace(/</g, '&lt;') + '</span>'
  );
}

let uploaded = false;
async function uploadHeadlessRender(studio) {
  if (uploaded || !headless || !saveId) return;
  uploaded = true;
  const blob = await studio.capturePngBlob();
  await fetch('/__save?id=' + encodeURIComponent(saveId), {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: blob,
  });
}

(async () => {
  try {
    if (!navigator.gpu) {
      throw new Error('浏览器未启用 navigator.gpu');
    }
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) {
      throw new Error('未检测到可用的 WebGPU 显卡适配器');
    }

    const studio = new ScultaLookdevStudio({
      canvasContainer: document.getElementById('stage'),
      recipeUrl: './recipe.json',
      cacheBaseUrl: './assets',
      onStatus: (text) => {
        statusMsg.textContent = text;
        stageLabel.textContent = text;
        logHeadless('status: ' + text);
      },
      onProgress: (ev) => {
        const target = studio.pathTracer?.maxSamples || 24;
        if (ev.stage === 'complete' || ev.complete) {
          stageLabel.textContent = studio.denoiseEnabled ? '光追 + OIDN 降噪完成' : '光追收敛完成';
          sampleLabel.textContent = target + ' / ' + target + ' spp';
          progFill.style.width = '100%';
          logHeadless('complete: ' + target + '/' + target);
          uploadHeadlessRender(studio).catch(failGracefully);
        } else if (ev.stage === 'denoising') {
          const pct = Math.round((ev.progress || 0) * 100);
          stageLabel.textContent = 'OIDN 降噪中 (' + pct + '%)';
          progFill.style.width = pct + '%';
        } else if (ev.stage === 'denoise-error') {
          stageLabel.textContent = '降噪失败，已自动退回无降噪原图';
        } else if (ev.stage === 'rendering' && ev.samples) {
          const avg = Math.min(target, Math.round(ev.samples.avg || 0));
          const pct = Math.min(100, Math.round((ev.samples.finished ?? avg / target) * 100));
          const sps = (ev.samples.samplesPerSecond || 0).toFixed(1);
          stageLabel.textContent = '光追采样中 (' + sps + ' spp/s)';
          sampleLabel.textContent = avg + ' / ' + target + ' spp';
          progFill.style.width = pct + '%';
        }
      },
    });

    await studio.init({
      width: widthParam,
      height: heightParam,
      envKey: envParam,
      camKey: camParam,
      targetSamples: samplesParam,
      mode: modeParam,
      denoise: denoiseParam,
    });
    window.__lookdev = studio;

    overlay.classList.add('hidden');
    if (!headless) {
      panel.style.display = 'block';
      toggleBtn.style.display = 'block';
      toggleBtn.onclick = () => {
        const hidden = panel.style.display === 'none';
        panel.style.display = hidden ? 'block' : 'none';
        toggleBtn.textContent = hidden ? '隐藏面板' : '显示面板';
      };

      const controls = new OrbitControls(studio.camera, studio.renderer.domElement);
      const camCfg = studio.recipe.cameras?.[studio.currentCamKey];
      if (camCfg?.target) controls.target.set(...camCfg.target);
      controls.enableDamping = false;
      controls.maxPolarAngle = Math.PI * 0.495;
      controls.update();
      controls.addEventListener('change', () => {
        studio.isComplete = false;
        studio.pathTracer.updateCamera();
      });

      const envBox = document.getElementById('env-btns');
      for (const [key, cfg] of Object.entries(studio.recipe.environments || {})) {
        const btn = document.createElement('button');
        btn.textContent = cfg.label || key;
        if (key === studio.currentEnvKey) btn.classList.add('on');
        btn.onclick = async () => {
          envBox.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
          stageLabel.textContent = '切换天光：' + (cfg.label || key) + '…';
          await studio.setEnvironment(key);
          const exp = cfg.exposure ?? 1.0;
          document.getElementById('sl-exp').value = String(exp);
          document.getElementById('val-exp').textContent = Number(exp).toFixed(2);
        };
        envBox.appendChild(btn);
      }

      const camBox = document.getElementById('cam-btns');
      for (const [key, cfg] of Object.entries(studio.recipe.cameras || {})) {
        const btn = document.createElement('button');
        btn.textContent = cfg.label || key;
        if (key === studio.currentCamKey) btn.classList.add('on');
        btn.onclick = () => {
          camBox.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
          studio.setCameraPreset(key, controls);
          const fs = cfg.fStop ?? 8.0;
          document.getElementById('sl-fstop').value = String(fs);
          document.getElementById('val-fstop').textContent = Number(fs).toFixed(1);
        };
        camBox.appendChild(btn);
      }

      const bPbr = document.getElementById('m-pbr');
      const bRaw = document.getElementById('m-raw');
      bPbr.onclick = () => { bPbr.classList.add('on'); bRaw.classList.remove('on'); studio.setMode('pbr'); };
      bRaw.onclick = () => { bRaw.classList.add('on'); bPbr.classList.remove('on'); studio.setMode('raw'); };

      const dnOn = document.getElementById('dn-on');
      const dnOff = document.getElementById('dn-off');
      dnOn.classList.toggle('on', studio.denoiseEnabled);
      dnOff.classList.toggle('on', !studio.denoiseEnabled);
      dnOn.onclick = () => { dnOn.classList.add('on'); dnOff.classList.remove('on'); studio.setDenoiseEnabled(true); };
      dnOff.onclick = () => { dnOff.classList.add('on'); dnOn.classList.remove('on'); studio.setDenoiseEnabled(false); };

      const scFast = document.getElementById('sc-fast');
      const scFull = document.getElementById('sc-full');
      scFast.onclick = () => { scFast.classList.add('on'); scFull.classList.remove('on'); studio.setRenderScale(0.75); };
      scFull.onclick = () => { scFull.classList.add('on'); scFast.classList.remove('on'); studio.setRenderScale(1.0); };

      const slExp = document.getElementById('sl-exp');
      const valExp = document.getElementById('val-exp');
      slExp.value = String(studio.renderer.toneMappingExposure);
      valExp.textContent = studio.renderer.toneMappingExposure.toFixed(2);
      slExp.oninput = () => { const v = Number(slExp.value); valExp.textContent = v.toFixed(2); studio.setExposure(v); };

      const slF = document.getElementById('sl-fstop');
      const valF = document.getElementById('val-fstop');
      slF.value = String(studio.camera.fStop);
      valF.textContent = studio.camera.fStop.toFixed(1);
      slF.onchange = () => { const v = Number(slF.value); valF.textContent = v.toFixed(1); studio.setFStop(v); };

      const slSpp = document.getElementById('sl-spp');
      const valSpp = document.getElementById('val-spp');
      slSpp.value = String(studio.pathTracer.maxSamples);
      valSpp.textContent = String(studio.pathTracer.maxSamples);
      slSpp.onchange = () => { const v = Number(slSpp.value); valSpp.textContent = String(v); studio.setTargetSamples(v); };

      document.getElementById('btn-save').onclick = async () => {
        const blob = await studio.capturePngBlob();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'sculta_lookdev_' + studio.currentCamKey + '_' + studio.currentEnvKey + '.png';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      };

      window.addEventListener('resize', () => {
        const w = window.innerWidth, h = window.innerHeight;
        studio.camera.aspect = w / h;
        studio.camera.updateProjectionMatrix();
        studio.renderer.setSize(w, h, false);
        studio.isComplete = false;
        studio.pathTracer.updateCamera();
      });
    }

    function loop() {
      requestAnimationFrame(loop);
      studio.renderFrame();
    }
    loop();
  } catch (err) {
    failGracefully(err);
  }
})();
</script>
</body>
</html>
`;
}

/**
 * Builds a completely self-contained, zero-backend static website bundle
 * ready for Cloudflare Pages, GitHub Pages, Vercel, or Netlify Drop.
 */
export async function buildStaticBundle({
  pkgRoot,
  workspaceRoot,
  recipePath,
  outDir,
  resolution = '1k',
  fallbackFiles = [],
  offline = false,
  onProgress = () => {},
}) {
  const absRecipe = path.resolve(recipePath);
  const rawRecipe = JSON.parse(await fsp.readFile(absRecipe, 'utf8'));

  // Override resolutions to target web resolution (e.g. 1k) without mutating source recipe
  const webRecipe = structuredClone(rawRecipe);
  webRecipe.defaultTextureResolution = resolution;
  webRecipe.defaultHdriResolution = resolution;
  for (const m of Object.values(webRecipe.materials || {})) {
    if (m.polyhaven) m.resolution = resolution;
  }
  for (const e of Object.values(webRecipe.environments || {})) {
    if (e.polyhaven) e.resolution = resolution;
  }

  // Check whether recipe references any Poly Haven external assets
  const hasPolyhaven =
    Object.values(webRecipe.materials || {}).some((m) => Boolean(m.polyhaven)) ||
    Object.values(webRecipe.environments || {}).some((e) => Boolean(e.polyhaven));

  const webCacheDir = path.join(pkgRoot, `cache-${resolution}`);
  const mainCacheDir = path.join(pkgRoot, 'cache');

  let resolved = { textures: {}, hdris: {} };
  if (hasPolyhaven) {
    onProgress(`Resolving ${resolution} CC0 PBR textures & HDRI skies...`);
    resolved = await resolveRecipeAssets(webRecipe, webCacheDir, (m) => onProgress(`  - ${m}`), { offline });
  } else {
    onProgress('Pure procedural recipe detected (0 external textures, 0 external HDRIs)!');
  }

  onProgress('Ensuring Intel OIDN denoiser weights...');
  const oidn = await fetchOidnWeights(mainCacheDir, 'balanced', { offline });

  // Clean & recreate output directory
  await fsp.rm(outDir, { recursive: true, force: true });
  await fsp.mkdir(outDir, { recursive: true });

  // 1. Copy Sculta GLB model
  const modelRel = webRecipe.model.replace(/^\//, '');
  const modelSrc = path.join(workspaceRoot, modelRel);
  const modelName = path.basename(modelSrc);
  await copyFileEnsure(modelSrc, path.join(outDir, modelName));
  webRecipe.model = `./${modelName}`;

  // 2. Write portable recipe.json
  await fsp.writeFile(path.join(outDir, 'recipe.json'), JSON.stringify(webRecipe, null, 2));

  // 3. Copy lookdev JS libs
  for (const libFile of ['box-uv.mjs', 'lookdev-engine.mjs', 'procedural-materials.mjs', 'procedural-sky.mjs']) {
    await copyFileEnsure(path.join(pkgRoot, 'lib', libFile), path.join(outDir, 'lib', libFile));
  }

  // 4. Copy minimal required vendor JS modules (zero CDN dependency!)
  onProgress('Bundling minimal JS runtime (three, bvh, pathtracer, oidn)...');
  const nm = path.join(pkgRoot, 'node_modules');
  for (const f of ['three.core.js', 'three.webgpu.js', 'three.tsl.js']) {
    await copyFileEnsure(path.join(nm, 'three', 'build', f), path.join(outDir, 'vendor', 'three', 'build', f));
  }
  for (const rel of [
    'loaders/GLTFLoader.js',
    'loaders/HDRLoader.js',
    'controls/OrbitControls.js',
    'postprocessing/Pass.js',
    'utils/BufferGeometryUtils.js',
    'utils/SkeletonUtils.js',
  ]) {
    await copyFileEnsure(
      path.join(nm, 'three', 'examples', 'jsm', rel),
      path.join(outDir, 'vendor', 'three', 'examples', 'jsm', rel),
    );
  }
  const jsOnly = (src, e) => e.isDirectory() || e.name.endsWith('.js');
  await copyDirFiltered(path.join(nm, 'three-mesh-bvh', 'src'), path.join(outDir, 'vendor', 'three-mesh-bvh', 'src'), jsOnly);
  await copyDirFiltered(path.join(nm, 'three-gpu-pathtracer', 'src'), path.join(outDir, 'vendor', 'three-gpu-pathtracer', 'src'), jsOnly);
  await copyFileEnsure(path.join(nm, 'oidn-webgpu', 'dist', 'oidn.js'), path.join(outDir, 'vendor', 'oidn-webgpu', 'dist', 'oidn.js'));

  // 5. Copy 1K PBR textures, 1K HDRIs (if used), and OIDN weights into ./assets
  if (hasPolyhaven) {
    onProgress('Copying 1K textures, HDRI skies, and OIDN weights...');
    await copyDirFiltered(webCacheDir, path.join(outDir, 'assets'));
  } else {
    onProgress('Copying OIDN weights only (zero external image assets)...');
    await fsp.mkdir(path.join(outDir, 'assets'), { recursive: true });
    await fsp.writeFile(path.join(outDir, 'assets', 'resolved-assets.json'), JSON.stringify(resolved, null, 2));
  }
  await copyFileEnsure(oidn.path, path.join(outDir, 'assets', 'oidn', oidn.file));

  // 6. Copy optional fallback beauty images (for phones / non-WebGPU browsers)
  const fbEntries = [];
  for (const item of fallbackFiles) {
    if (!fs.existsSync(item.src)) continue;
    const base = path.basename(item.src);
    await copyFileEnsure(item.src, path.join(outDir, 'fallback', base));
    fbEntries.push({ label: item.label, src: `./fallback/${base}` });
  }

  // 7. Write portable index.html + .nojekyll (for GitHub Pages!)
  await fsp.writeFile(path.join(outDir, 'index.html'), buildStaticHtml(webRecipe.name || 'Sculta LookDev', fbEntries));
  await fsp.writeFile(path.join(outDir, '.nojekyll'), '');

  // Compute total bundle stats
  let totalBytes = 0;
  let fileCount = 0;
  async function walk(d) {
    for (const e of await fsp.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else {
        fileCount++;
        totalBytes += (await fsp.stat(p)).size;
      }
    }
  }
  await walk(outDir);

  return {
    outDir,
    fileCount,
    totalBytes,
    textureCount: Object.keys(resolved.textures).length,
    hdriCount: Object.keys(resolved.hdris).length,
    fallbackCount: fbEntries.length,
  };
}
