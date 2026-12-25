import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { HDRLoader } from 'three/examples/jsm/loaders/HDRLoader.js';
import { PhysicalCamera } from 'three-gpu-pathtracer';
import { WebGPUPathTracer, OIDNDenoiser, RANDOM_BLUE_DITHER } from 'three-gpu-pathtracer/webgpu';
import { initUNetFromURL } from 'oidn-webgpu';
import { applyMetricBoxUVs } from './box-uv.mjs';
import { resolveLoadedMeshMaterialKey } from './constants.mjs';
import { generateProceduralPbrSet } from './procedural-materials.mjs';
import { createProceduralHdrSky } from './procedural-sky.mjs';

export { resolveLoadedMeshMaterialKey };

function makeColor(arr, fallback = [1, 1, 1]) {
  const [r, g, b] = arr || fallback;
  return new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace);
}

async function loadTexture(loader, url, isSRGB) {
  const tex = await loader.loadAsync(url);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = isSRGB ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Core browser-side LookDev + WebGPU Path Tracing + OIDN Denoising controller.
 */
export class ScultaLookdevStudio {
  constructor({
    canvasContainer,
    recipeUrl,
    cacheBaseUrl = '/sculta-lookdev/cache',
    oidnBaseUrl = null,
    onStatus = () => {},
    onProgress = () => {},
  }) {
    this.container = canvasContainer;
    this.recipeUrl = recipeUrl;
    this.cacheBaseUrl = cacheBaseUrl.replace(/\/$/, '');
    this.oidnBaseUrl = (oidnBaseUrl || cacheBaseUrl).replace(/\/$/, '');
    this.onStatus = onStatus;
    this.onProgress = onProgress;

    this.recipe = null;
    this.resolvedAssets = null;
    this.gltfParser = null;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.pathTracer = null;
    this.denoiser = null;
    this.denoiseEnabled = true;
    this.modelRoot = null;
    this.sunLight = null;
    this.backdropMesh = null;

    this.textureSetCache = new Map();
    this.hdriCache = new Map();
    this.meshRecords = [];
    this.unmatchedMaterials = [];
    this.extraLights = [];
    this.mode = 'pbr';
    this.currentEnvKey = null;
    this.currentCamKey = null;
    this.isHeadless = false;
    this.isReady = false;
    this.isComplete = false;
    this.pendingCaptureResolve = null;
  }

  async init({ width, height, envKey, camKey, targetSamples, mode, denoise, renderScale } = {}) {
    this.isHeadless = Boolean(width && height);
    this.onStatus('加载配方与材质索引…');
    const recipeRes = await fetch(this.recipeUrl, { cache: 'no-store' });
    if (!recipeRes.ok) throw new Error(`Cannot load recipe: ${this.recipeUrl} (${recipeRes.status})`);
    this.recipe = await recipeRes.json();
    try {
      const assetRes = await fetch(`${this.cacheBaseUrl}/resolved-assets.json`, { cache: 'no-store' });
      this.resolvedAssets = assetRes.ok ? await assetRes.json() : { textures: {}, hdris: {} };
    } catch {
      this.resolvedAssets = { textures: {}, hdris: {} };
    }

    this.onStatus('初始化 WebGPU 物理光追渲染器…');
    const w = width || this.container.clientWidth || window.innerWidth;
    const h = height || this.container.clientHeight || window.innerHeight;

    this.renderer = new THREE.WebGPURenderer({ antialias: true, powerPreference: 'high-performance' });
    // Fix pixelRatio=1 to avoid 2x-4x wasted raytracing pixels on HiDPI desktop scaling
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(w, h, false);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = this.recipe.render?.exposure ?? 1.0;
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.renderer.domElement.style.display = 'block';
    this.container.appendChild(this.renderer.domElement);

    await this.renderer.init();
    if (!this.renderer.backend?.isWebGPUBackend) {
      throw new Error('当前浏览器未启用 WebGPU 后端（需要支持 WebGPU 的 Chrome / Edge）。');
    }

    this.scene = new THREE.Scene();

    const initCamKey = camKey || this.recipe.defaultCamera || Object.keys(this.recipe.cameras || {})[0];
    const camCfg = this.recipe.cameras?.[initCamKey] || { position: [12, 6, 14], target: [0, 2.5, 0], fov: 38, fStop: 8, focusDistance: 16 };
    this.camera = new PhysicalCamera(camCfg.fov || 38, w / h, 0.05, 400);
    this.camera.position.set(...camCfg.position);
    this.camera.lookAt(...camCfg.target);
    this.camera.fStop = camCfg.fStop ?? 8.0;
    this.camera.focusDistance = camCfg.focusDistance ?? 16.0;
    this.camera.updateProjectionMatrix();
    this.currentCamKey = initCamKey;

    const bgCfg = this.recipe.render?.groundBackdrop;
    if (bgCfg?.enabled) {
      const size = bgCfg.size || 140;
      const planeGeo = new THREE.PlaneGeometry(size, size);
      planeGeo.rotateX(-Math.PI / 2);
      const planeMat = new THREE.MeshPhysicalMaterial({
        color: makeColor(bgCfg.color, [0.50, 0.52, 0.48]),
        roughness: bgCfg.roughness ?? 0.95,
        metalness: 0.0,
      });
      this.backdropMesh = new THREE.Mesh(planeGeo, planeMat);
      this.backdropMesh.position.y = bgCfg.y ?? -0.242;
      this.scene.add(this.backdropMesh);
    }

    this.sunLight = new THREE.DirectionalLight(0xfff4e0, 2.2);
    this.sunLight.position.set(16, 20, 18);
    this.sunLight.target.position.set(0, 2, 0);
    this.scene.add(this.sunLight, this.sunLight.target);

    // Optional recipe-declared point / spot / rect area lights (MIS-sampled by WebGPUPathTracer)
    this._setupExtraLights();

    this.onStatus(`载入几何模型 ${this.recipe.model}…`);
    const gltf = await new GLTFLoader().loadAsync(this.recipe.model);
    this.gltfParser = gltf.parser || null;
    this.modelRoot = gltf.scene;
    this.scene.add(this.modelRoot);
    this.modelRoot.updateMatrixWorld(true);

    this.onStatus('生成 / 载入 PBR 材质贴图…');
    await this._loadAllPbrTextureSets();

    this.onStatus('生成世界米制 UV 并绑定物理材质…');
    this._bindMaterials();

    if (mode === 'raw') {
      this.setMode('raw', false);
    }

    const initEnvKey = envKey || this.recipe.defaultEnvironment || Object.keys(this.recipe.environments || {})[0];
    this.onStatus('载入 360° HDRI 真实天空光照…');
    await this._applyEnvironment(initEnvKey, false);

    this.onStatus('构建 BVH 并初始化 WebGPU 光追 + OIDN 降噪…');
    this.pathTracer = new WebGPUPathTracer(this.renderer);
    this.pathTracer.maxBounces = this.recipe.render?.maxBounces ?? 4;
    this.pathTracer.maxSamples = targetSamples ?? this.recipe.render?.targetSamples ?? 24;
    this.pathTracer.clampIndirect = 10;
    this.pathTracer.filterGlossyFactor = 0.5;
    this.pathTracer.renderScale = renderScale ?? (this.isHeadless ? 1.0 : (this.recipe.render?.interactiveScale ?? 1.0));
    this.pathTracer.dynamicLowRes = !this.isHeadless;
    // Saturate GPU more aggressively for faster convergence
    if (this.isHeadless) {
      this.pathTracer.adaptiveFrameBudget = false;
      this.pathTracer.frameBudget = 1200000;
    } else {
      this.pathTracer.targetFrameTime = 28;
      this.pathTracer.frameBudget = 550000;
    }
    this.pathTracer.setRandom(RANDOM_BLUE_DITHER);

    // Attach Intel Open Image Denoise (OIDN) guided Albedo+Normal WebGPU denoiser
    const wantDenoise = denoise !== undefined ? Boolean(denoise) : (this.recipe.render?.denoise !== false);
    this.denoiseEnabled = wantDenoise;
    const weightsFile = this.recipe.render?.oidnWeights || 'rt_hdr_alb_nrm.tza';
    const auxWeightsUrl = `${this.oidnBaseUrl}/oidn/${weightsFile}`;
    this.denoiser = new OIDNDenoiser({
      initUNetFromURL,
      auxWeightsUrl,
      useAuxiliaryBuffers: true,
    });
    this.denoiser.addEventListener('error', (ev) => {
      console.warn('[sculta-lookdev] OIDN denoiser failed, falling back to raw path-traced output:', ev.error);
      this.denoiseEnabled = false;
      if (this.pathTracer) {
        this.pathTracer.setDenoiser(null);
      }
      this.onProgress({ stage: 'denoise-error', error: String(ev.error) });
    });

    if (wantDenoise) {
      this.pathTracer.setDenoiser(this.denoiser);
    }

    this.pathTracer.addEventListener('progress', (ev) => {
      this.onProgress(ev);
    });
    this.pathTracer.addEventListener('complete', () => {
      this.isComplete = true;
      this.onProgress({ stage: 'complete', progress: 1, complete: true });
    });

    await this.pathTracer.setScene(this.scene, this.camera);
    this.isReady = true;
    this.onStatus('光追渲染中');
    return this;
  }

  async _loadAllPbrTextureSets() {
    const loader = new THREE.TextureLoader();
    const neededPolyhaven = new Set();
    const defaultProcSize = this.recipe.render?.proceduralSize || 512;

    for (const [matName, spec] of Object.entries(this.recipe.materials || {})) {
      if (spec.polyhaven) {
        neededPolyhaven.add(spec.polyhaven);
      } else if (spec.procedural) {
        const key = `proc:${matName}`;
        this.textureSetCache.set(key, generateProceduralPbrSet(THREE, spec.procedural, defaultProcSize));
      }
    }

    await Promise.all(
      [...neededPolyhaven].map(async (id) => {
        const meta = this.resolvedAssets?.textures?.[id];
        if (!meta?.files) return;
        const base = `${this.cacheBaseUrl}/textures/${id}`;
        const set = {};
        const tasks = [];
        if (meta.files.diffuse) {
          tasks.push(loadTexture(loader, `${base}/${meta.files.diffuse}`, true).then((t) => { set.map = t; }));
        }
        if (meta.files.normal) {
          tasks.push(loadTexture(loader, `${base}/${meta.files.normal}`, false).then((t) => { set.normalMap = t; }));
        }
        if (meta.files.roughness) {
          tasks.push(loadTexture(loader, `${base}/${meta.files.roughness}`, false).then((t) => { set.roughnessMap = t; }));
        }
        await Promise.all(tasks);
        this.textureSetCache.set(id, set);
      }),
    );
  }

  _setupExtraLights() {
    this.extraLights = [];
    for (const cfg of this.recipe.lights || []) {
      if (cfg.enabled === false) continue;
      const color = makeColor(cfg.color, [1, 0.95, 0.85]);
      const intensity = cfg.intensity ?? 10;
      let light = null;
      if (cfg.type === 'point') {
        light = new THREE.PointLight(color, intensity, cfg.distance ?? 0, cfg.decay ?? 2);
        if (cfg.position) light.position.set(...cfg.position);
      } else if (cfg.type === 'spot') {
        light = new THREE.SpotLight(color, intensity, cfg.distance ?? 0, ((cfg.angleDeg ?? 35) * Math.PI) / 180, cfg.penumbra ?? 0.3, cfg.decay ?? 2);
        if (cfg.position) light.position.set(...cfg.position);
        if (cfg.target) light.target.position.set(...cfg.target);
        if (cfg.radius != null) light.radius = cfg.radius;
        this.scene.add(light.target);
      } else if (cfg.type === 'rect') {
        light = new THREE.RectAreaLight(color, intensity, cfg.width ?? 1.5, cfg.height ?? 1.5);
        if (cfg.position) light.position.set(...cfg.position);
        if (cfg.target) light.lookAt(...cfg.target);
      }
      if (light) {
        if (cfg.visibleToCameraRays === false) light.visibleToCameraRays = false;
        this.scene.add(light);
        this.extraLights.push(light);
      }
    }
  }

  _bindMaterials() {
    const matSpecs = this.recipe.materials || {};
    const defaultUvMode = this.recipe.uvMode || 'auto';
    this.meshRecords = [];
    const unmatchedSet = new Set();

    this.modelRoot.traverse((obj) => {
      if (!obj.isMesh) return;
      const rawMat = obj.material;
      const canonicalKey = resolveLoadedMeshMaterialKey(obj, this.gltfParser);
      const spec = matSpecs[canonicalKey] || (!rawMat?.name && obj.name ? matSpecs[obj.name] : null) || null;
      const matName = canonicalKey;
      if (!spec) unmatchedSet.add(matName);

      const tileSize = spec?.tileSizeMeters ?? 1.5;
      const uvRot = spec?.uvRotateDeg ?? 0;
      const uvMode = spec?.uvMode || defaultUvMode;
      applyMetricBoxUVs(THREE, obj, tileSize, uvRot, uvMode);

      const rawCopy = new THREE.MeshPhysicalMaterial({
        name: `${matName}_raw`,
        color: rawMat?.color ? rawMat.color.clone() : new THREE.Color(0.8, 0.8, 0.8),
        roughness: rawMat?.roughness ?? 0.65,
        metalness: rawMat?.metalness ?? 0.0,
        emissive: rawMat?.emissive ? rawMat.emissive.clone() : new THREE.Color(0, 0, 0),
        emissiveIntensity: rawMat?.emissiveIntensity ?? 1.0,
      });

      let pbrMat;
      if (spec) {
        const texSet = spec.polyhaven
          ? this.textureSetCache.get(spec.polyhaven)
          : spec.procedural
            ? this.textureSetCache.get(`proc:${matName}`)
            : null;
        const params = {
          name: `${matName}_pbr`,
          color: makeColor(spec.tint, [1, 1, 1]),
          roughness: spec.roughness ?? 0.8,
          metalness: spec.metalness ?? 0.0,
        };
        if (texSet?.map && spec.useDiffuse !== false) params.map = texSet.map;
        if (texSet?.normalMap && spec.useNormal !== false) {
          params.normalMap = texSet.normalMap;
          const ns = spec.normalScale ?? 0.8;
          params.normalScale = new THREE.Vector2(ns, ns);
        }
        if (texSet?.roughnessMap && spec.useRoughness !== false) params.roughnessMap = texSet.roughnessMap;
        if (spec.clearcoat != null) params.clearcoat = spec.clearcoat;
        if (spec.clearcoatRoughness != null) params.clearcoatRoughness = spec.clearcoatRoughness;
        if (spec.transmission != null) params.transmission = spec.transmission;
        if (spec.ior != null) params.ior = spec.ior;
        if (spec.thickness != null) params.thickness = spec.thickness;
        if (spec.emissive) {
          params.emissive = makeColor(spec.emissive, [0, 0, 0]);
          params.emissiveIntensity = spec.emissiveIntensity ?? 1.0;
        }
        pbrMat = new THREE.MeshPhysicalMaterial(params);
      } else {
        pbrMat = rawCopy.clone();
      }

      obj.material = pbrMat;
      this.meshRecords.push({ mesh: obj, matName, rawMat: rawCopy, pbrMat, spec });
    });

    this.unmatchedMaterials = [...unmatchedSet];
    if (this.unmatchedMaterials.length > 0) {
      const msg = `Warning: ${this.unmatchedMaterials.length} unmatched material(s) fell back to raw GLB appearance: ${this.unmatchedMaterials.join(', ')}`;
      console.warn(`[sculta-lookdev] ${msg}`);
      this.onProgress({ stage: 'warning', warning: msg, unmatchedMaterials: this.unmatchedMaterials });
    }
  }

  async _applyEnvironment(envKey, updateTracer = true) {
    const envCfg = this.recipe.environments?.[envKey];
    if (!envCfg) return;
    this.currentEnvKey = envKey;

    let envTex = this.hdriCache.get(envKey);
    if (!envTex) {
      if (envCfg.proceduralSky) {
        envTex = createProceduralHdrSky(envCfg.proceduralSky);
        this.hdriCache.set(envKey, envTex);
      } else if (envCfg.polyhaven) {
        const meta = this.resolvedAssets?.hdris?.[envCfg.polyhaven];
        if (meta?.file) {
          const hdrUrl = `${this.cacheBaseUrl}/hdris/${envCfg.polyhaven}/${meta.file}`;
          envTex = await new HDRLoader().loadAsync(hdrUrl);
          envTex.mapping = THREE.EquirectangularReflectionMapping;
          this.hdriCache.set(envKey, envTex);
        }
      }
    }

    if (envTex) {
      this.scene.environment = envTex;
      this.scene.background = envTex;
      this.scene.environmentIntensity = envCfg.intensity ?? 1.0;
      this.scene.backgroundIntensity = (envCfg.intensity ?? 1.0) * 0.92;
      this.scene.backgroundBlurriness = envCfg.backgroundBlur ?? 0.02;
      const rad = ((envCfg.rotationYDeg ?? 0) * Math.PI) / 180;
      this.scene.environmentRotation.set(0, rad, 0);
      this.scene.backgroundRotation.set(0, rad, 0);
    }

    if (this.sunLight) {
      if (envCfg.sun?.enabled) {
        this.sunLight.visible = true;
        this.sunLight.intensity = envCfg.sun.intensity ?? 2.2;
        this.sunLight.color.copy(makeColor(envCfg.sun.color, [1, 0.95, 0.88]));
        this.sunLight.position.set(...(envCfg.sun.position || [16, 20, 18]));
      } else {
        this.sunLight.visible = false;
        this.sunLight.intensity = 0;
      }
      this.sunLight.updateMatrixWorld(true);
    }

    if (envCfg.exposure != null) {
      this.renderer.toneMappingExposure = envCfg.exposure;
    }

    // Per-environment glass mode: fast reflective glass in bright daylight, transmissive warm glow at sunset/dusk
    const glassMode = envCfg.glassMode || 'transmissive';
    const glowScale = envCfg.indoorGlowScale ?? 1.0;

    for (const rec of this.meshRecords) {
      if (rec.spec?.indoorGlow && rec.pbrMat) {
        rec.pbrMat.emissiveIntensity = (rec.spec.emissiveIntensity ?? 1.0) * glowScale;
      }
      if (rec.spec?.dayReflective && rec.pbrMat) {
        if (glassMode === 'reflective') {
          rec.pbrMat.transmission = 0.0;
          rec.pbrMat.color.copy(makeColor(rec.spec.dayTint, [0.16, 0.24, 0.34]));
          rec.pbrMat.metalness = rec.spec.dayMetalness ?? 0.14;
          rec.pbrMat.roughness = 0.03;
          rec.pbrMat.clearcoat = 1.0;
          rec.pbrMat.clearcoatRoughness = 0.015;
        } else {
          rec.pbrMat.transmission = rec.spec.transmission ?? 0.48;
          rec.pbrMat.color.copy(makeColor(rec.spec.tint, [0.62, 0.74, 0.84]));
          rec.pbrMat.metalness = rec.spec.metalness ?? 0.0;
          rec.pbrMat.roughness = rec.spec.roughness ?? 0.03;
          rec.pbrMat.clearcoat = rec.spec.clearcoat ?? 1.0;
          rec.pbrMat.clearcoatRoughness = rec.spec.clearcoatRoughness ?? 0.02;
        }
        rec.pbrMat.needsUpdate = true;
      }
    }

    if (updateTracer && this.pathTracer) {
      this.isComplete = false;
      this.pathTracer.updateEnvironment();
      this.pathTracer.updateLights();
      this.pathTracer.updateMaterials();
    }
  }

  async setEnvironment(envKey) {
    await this._applyEnvironment(envKey, true);
  }

  setCameraPreset(camKey, controls = null) {
    const cfg = this.recipe.cameras?.[camKey];
    if (!cfg) return;
    this.currentCamKey = camKey;
    this.camera.fov = cfg.fov ?? 38;
    this.camera.fStop = cfg.fStop ?? 8.0;
    this.camera.focusDistance = cfg.focusDistance ?? 16.0;
    this.camera.position.set(...cfg.position);
    if (controls) {
      controls.target.set(...cfg.target);
      controls.update();
    } else {
      this.camera.lookAt(...cfg.target);
    }
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld(true);
    if (this.pathTracer) {
      this.isComplete = false;
      this.pathTracer.updateCamera();
    }
  }

  setMode(mode, updateTracer = true) {
    this.mode = mode;
    for (const rec of this.meshRecords) {
      rec.mesh.material = mode === 'raw' ? rec.rawMat : rec.pbrMat;
    }
    if (updateTracer && this.pathTracer) {
      this.isComplete = false;
      this.pathTracer.updateMaterials();
    }
  }

  setDenoiseEnabled(enabled) {
    this.denoiseEnabled = Boolean(enabled);
    if (this.pathTracer) {
      this.isComplete = false;
      this.pathTracer.setDenoiser(this.denoiseEnabled ? this.denoiser : null);
    }
  }

  setRenderScale(scale) {
    if (this.pathTracer) {
      this.isComplete = false;
      this.pathTracer.renderScale = scale;
      this.pathTracer.reset();
    }
  }

  setExposure(val) {
    this.renderer.toneMappingExposure = val;
    if (this.pathTracer) {
      this.pathTracer.renderTo(null, { output: 'beauty' });
    }
  }

  setFStop(val) {
    this.camera.fStop = val;
    if (this.pathTracer) {
      this.isComplete = false;
      this.pathTracer.updateCamera();
    }
  }

  setTargetSamples(val) {
    if (this.pathTracer) {
      this.isComplete = false;
      this.pathTracer.maxSamples = val;
    }
  }

  renderFrame() {
    if (!this.isReady || !this.pathTracer) return;
    if (!this.isComplete) {
      this.pathTracer.renderSample();
    }
    if (this.pendingCaptureResolve) {
      const resolve = this.pendingCaptureResolve;
      this.pendingCaptureResolve = null;
      this.pathTracer.renderTo(null, { output: 'beauty' });
      this.renderer.domElement.toBlob((blob) => resolve(blob), 'image/png');
    }
  }

  capturePngBlob() {
    return new Promise((resolve) => {
      this.pendingCaptureResolve = resolve;
    });
  }
}
