import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { HDRLoader } from 'three/examples/jsm/loaders/HDRLoader.js';
import { PhysicalCamera } from 'three-gpu-pathtracer';
import { WebGPUPathTracer, OIDNDenoiser, RANDOM_BLUE_DITHER } from 'three-gpu-pathtracer/webgpu';
import { initUNetFromURL } from 'oidn-webgpu';
import { applyMetricBoxUVs } from './box-uv.mjs';
import { generateProceduralPbrSet } from './procedural-materials.mjs';
import { createProceduralHdrSky, createProceduralStudioEnv } from './procedural-sky.mjs';
import { ownGet } from '../core/constants.mjs';

function makeColor(arr, fallback = [1, 1, 1]) {
  const [r, g, b] = arr || fallback;
  return new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace);
}

/**
 * Builds a seamless photography studio L-sweep cyclorama mesh (flat floor + smooth
 * quarter-circle cove fillet + vertical back wall) oriented toward the active camera.
 */
function buildCycloramaMesh(bgCfg, bbox, camCfg) {
  const diag = Math.max(0.25, bbox?.diagonal || 4.0);
  const sx = bbox?.size?.[0] ?? diag * 0.6;
  const sz = bbox?.size?.[2] ?? diag * 0.6;
  const horizR = Math.max(0.2, 0.5 * Math.hypot(sx, sz));
  const cx = bbox?.center?.[0] ?? 0;
  const cz = bbox?.center?.[2] ?? 0;
  const y = bgCfg.y ?? ((bbox?.min?.[1] ?? 0) - 0.002);

  const width = bgCfg.size ?? Math.max(6.0, diag * 6.5);
  const halfW = width * 0.5;
  const frontDist = Math.max(3.0, diag * 3.5);
  // Start curved sweep cleanly past the model's XZ footprint; keep wall tall enough to cover
  // level & hero cameras with margin while letting overhead/rim studio lights clear the top.
  const flatBack = Math.max(0.5, horizR * 1.18);
  const filletR = Math.max(0.6, diag * 0.65);
  const wallH = Math.max(1.8, diag * 0.9);
  const arcSegs = 20;

  // Profile points (z, y) from front floor -> back floor -> quarter-circle curve -> top of back wall
  const profile = [
    [frontDist, 0],
    [-flatBack, 0],
  ];
  for (let i = 1; i <= arcSegs; i++) {
    const t = (i / arcSegs) * (Math.PI * 0.5);
    profile.push([
      -flatBack - filletR * Math.sin(t),
      filletR - filletR * Math.cos(t),
    ]);
  }
  profile.push([-flatBack - filletR, filletR + wallH]);

  const positions = [];
  const indices = [];
  for (let i = 0; i < profile.length; i++) {
    const [z, py] = profile[i];
    positions.push(-halfW, py, z);
    positions.push(halfW, py, z);
    if (i < profile.length - 1) {
      const a = i * 2;
      const b = a + 1;
      const d = a + 2;
      const c = a + 3;
      indices.push(a, b, c, a, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  const mat = new THREE.MeshPhysicalMaterial({
    color: makeColor(bgCfg.color, [0.84, 0.85, 0.87]),
    roughness: bgCfg.roughness ?? 0.88,
    metalness: 0.0,
    side: THREE.DoubleSide,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.set(cx, y, cz);
  const camX = camCfg?.position?.[0] ?? cx;
  const camZ = camCfg?.position?.[2] ?? (cz + 5);
  const dx = camX - cx;
  const dz = camZ - cz;
  if (Math.hypot(dx, dz) > 1e-4) {
    mesh.rotation.y = Math.atan2(dx, dz);
  }
  return mesh;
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
 * Clones a loaded Three.js glTF material into a MeshPhysicalMaterial while preserving
 * all Sculta 0.5.0 features: embedded baseColorTexture / emissiveTexture, COLOR_0 vertexColors,
 * alphaMode BLEND, doubleSided, KHR_materials_transmission / ior / emissive_strength.
 */
function cloneAsPhysicalMaterial(rawMat, name, hasVertexColors) {
  const params = {
    name,
    color: rawMat?.color ? rawMat.color.clone() : new THREE.Color(0.8, 0.8, 0.8),
    roughness: rawMat?.roughness ?? 0.65,
    metalness: rawMat?.metalness ?? 0.0,
    emissive: rawMat?.emissive ? rawMat.emissive.clone() : new THREE.Color(0, 0, 0),
    emissiveIntensity: rawMat?.emissiveIntensity ?? 1.0,
    transparent: Boolean(rawMat?.transparent),
    opacity: rawMat?.opacity ?? 1.0,
    alphaTest: rawMat?.alphaTest ?? 0,
    side: rawMat?.side ?? THREE.FrontSide,
    vertexColors: Boolean(rawMat?.vertexColors || hasVertexColors),
  };
  if (rawMat?.map) params.map = rawMat.map;
  if (rawMat?.normalMap) {
    params.normalMap = rawMat.normalMap;
    if (rawMat.normalScale) params.normalScale = rawMat.normalScale.clone();
  }
  if (rawMat?.roughnessMap) params.roughnessMap = rawMat.roughnessMap;
  if (rawMat?.metalnessMap) params.metalnessMap = rawMat.metalnessMap;
  if (rawMat?.emissiveMap) params.emissiveMap = rawMat.emissiveMap;
  if (rawMat?.transmission != null && rawMat.transmission > 0) params.transmission = rawMat.transmission;
  if (rawMat?.ior != null) params.ior = rawMat.ior;
  if (rawMat?.thickness != null) params.thickness = rawMat.thickness;
  if (rawMat?.clearcoat != null) params.clearcoat = rawMat.clearcoat;
  if (rawMat?.clearcoatRoughness != null) params.clearcoatRoughness = rawMat.clearcoatRoughness;
  return new THREE.MeshPhysicalMaterial(params);
}

/**
 * Resolves the explicit Sculta glTF material name from Three.js GLTFLoader associations.
 * Returns null for bare Sculta parts that have no assigned glTF material.
 */
function resolveScultaMaterialName(mesh, gltfParser) {
  const rawMat = mesh?.material;
  const matAssoc = rawMat ? gltfParser?.associations?.get(rawMat) : null;
  const materialIndex = Number.isInteger(matAssoc?.materials) ? matAssoc.materials : null;
  if (materialIndex == null) return null;
  const rawName = gltfParser?.json?.materials?.[materialIndex]?.name;
  const trimmed = typeof rawName === 'string' ? rawName.trim() : (rawMat?.name || '').trim();
  return trimmed || null;
}

/**
 * Core browser-side LookDev + WebGPU Path Tracing + Intel OIDN Denoising controller (v1.0).
 */
export class ScultaLookdevStudio {
  constructor({
    canvasContainer,
    sessionUrl = '/__session',
    onStatus = () => {},
    onProgress = () => {},
  }) {
    this.container = canvasContainer;
    this.sessionUrl = sessionUrl;
    this.onStatus = onStatus;
    this.onProgress = onProgress;

    this.recipe = null;
    this.batch = null;
    this.resolvedAssets = null;
    this.oidnUrl = null;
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

    this.modelDirectionalLights = [];
    this.modelPunctualLights = [];
    this.extraLights = [];
    this.textureSetCache = new Map();
    this.hdriCache = new Map();
    this.meshRecords = [];
    this.unmatchedMaterials = [];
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
    this.onStatus('加载渲染会话与材质索引…');
    const sessionRes = await fetch(this.sessionUrl, { cache: 'no-store' });
    if (!sessionRes.ok) {
      throw new Error(`Cannot load LookDev session: ${this.sessionUrl} (HTTP ${sessionRes.status})`);
    }
    const session = await sessionRes.json();
    this.recipe = session.recipe;
    this.batch = session.batch || null;
    this.resolvedAssets = session.resolvedAssets || { textures: {}, hdris: {} };
    this.oidnUrl = session.oidnUrl || null;

    this.onStatus('初始化 WebGPU 物理光追渲染器…');
    const w = width || this.container.clientWidth || window.innerWidth;
    const h = height || this.container.clientHeight || window.innerHeight;

    this.renderer = new THREE.WebGPURenderer({ antialias: true, powerPreference: 'high-performance' });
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
    const camCfg = ownGet(this.recipe.cameras, initCamKey) || {
      position: [8, 5, 10],
      target: [0, 1, 0],
      fov: 36,
      fStop: 8,
      focusDistance: 12,
    };
    this.camera = new PhysicalCamera(
      camCfg.fov || 36,
      w / h,
      camCfg.znear ?? 0.05,
      camCfg.zfar ?? 400,
    );
    if (Array.isArray(camCfg.up) && camCfg.up.length === 3) {
      this.camera.up.set(...camCfg.up);
    }
    this.camera.position.set(...camCfg.position);
    this.camera.lookAt(...camCfg.target);
    this.camera.fStop = camCfg.fStop ?? 8.0;
    this.camera.focusDistance = camCfg.focusDistance ?? 14.0;
    this.camera.updateProjectionMatrix();
    this.currentCamKey = initCamKey;

    const bgCfg = this.recipe.render?.groundBackdrop;
    if (bgCfg?.enabled && bgCfg.style !== 'none') {
      if (bgCfg.style === 'cyclorama') {
        this.backdropMesh = buildCycloramaMesh(bgCfg, this.recipe.bbox, camCfg);
      } else {
        const size = bgCfg.size || Math.max(40, (this.recipe.bbox?.diagonal || 4) * 18);
        const planeGeo = new THREE.PlaneGeometry(size, size);
        planeGeo.rotateX(-Math.PI / 2);
        const planeMat = new THREE.MeshPhysicalMaterial({
          color: makeColor(bgCfg.color, [0.50, 0.52, 0.48]),
          roughness: bgCfg.roughness ?? 0.95,
          metalness: 0.0,
        });
        this.backdropMesh = new THREE.Mesh(planeGeo, planeMat);
        const cx = this.recipe.bbox?.center?.[0] ?? 0;
        const cz = this.recipe.bbox?.center?.[2] ?? 0;
        this.backdropMesh.position.set(cx, bgCfg.y ?? -0.002, cz);
      }
      this.scene.add(this.backdropMesh);
    }

    this.sunLight = new THREE.DirectionalLight(0xfff4e0, 0);
    this.sunLight.visible = false;
    this.sunLight.position.set(16, 20, 18);
    this.sunLight.target.position.set(0, 0, 0);
    this.scene.add(this.sunLight, this.sunLight.target);

    this._setupExtraLights();

    this.onStatus(`载入 Sculta 模型 ${this.recipe.model}…`);
    const gltf = await new GLTFLoader().loadAsync(this.recipe.model);
    this.gltfParser = gltf.parser || null;
    this.modelRoot = gltf.scene;
    this.scene.add(this.modelRoot);
    this.modelRoot.updateMatrixWorld(true);

    this._collectModelLights();

    this.onStatus('生成 / 载入 PBR 材质贴图…');
    await this._loadAllPbrTextureSets();

    this.onStatus('绑定物理材质与米制 UV…');
    this._bindMaterials();

    if (mode === 'raw') {
      this.setMode('raw', false);
    }

    const initEnvKey = envKey || this.recipe.defaultEnvironment || Object.keys(this.recipe.environments || {})[0];
    this.onStatus('载入 360° 天空光照…');
    await this._applyEnvironment(initEnvKey, false);

    this.onStatus('构建 BVH 并初始化 WebGPU 光追 + OIDN 降噪…');
    this.pathTracer = new WebGPUPathTracer(this.renderer);
    this.pathTracer.maxBounces = this.recipe.render?.maxBounces ?? 6;
    this.pathTracer.maxSamples = targetSamples ?? this.recipe.render?.targetSamples ?? 24;
    this.pathTracer.clampIndirect = 10;
    this.pathTracer.filterGlossyFactor = 0.5;
    this.pathTracer.renderScale = renderScale ?? (this.isHeadless ? 1.0 : (this.recipe.render?.interactiveScale ?? 1.0));
    this.pathTracer.dynamicLowRes = !this.isHeadless;
    if (this.isHeadless) {
      this.pathTracer.adaptiveFrameBudget = false;
      this.pathTracer.frameBudget = 1200000;
    } else {
      this.pathTracer.targetFrameTime = 28;
      this.pathTracer.frameBudget = 550000;
    }
    this.pathTracer.setRandom(RANDOM_BLUE_DITHER);

    const wantDenoise = denoise !== undefined ? Boolean(denoise) : (this.recipe.render?.denoise !== false);
    this.denoiseEnabled = wantDenoise;
    if (this.oidnUrl) {
      this.denoiser = new OIDNDenoiser({
        initUNetFromURL,
        auxWeightsUrl: this.oidnUrl,
        useAuxiliaryBuffers: true,
      });
      this.denoiser.addEventListener('error', (ev) => {
        console.warn('[sculta-lookdev] OIDN denoiser failed, falling back to raw path-traced output:', ev.error);
        this.denoiseEnabled = false;
        // Clear failed denoiser reference so studio.dispose() won't trigger OIDNDenoiser.dispose()'s
        // unhandled .then() on the rejected internal _unets promise.
        this.denoiser = null;
        if (this.pathTracer) {
          this.pathTracer.setDenoiser(null);
        }
        this.onProgress({ stage: 'denoise-error', error: String(ev.error) });
      });

      if (wantDenoise) {
        this.pathTracer.setDenoiser(this.denoiser);
      }
    } else if (wantDenoise) {
      this.denoiseEnabled = false;
      this.onProgress({ stage: 'denoise-error', error: 'No OIDN weights URL provided in session' });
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

  _collectModelLights() {
    this.modelDirectionalLights = [];
    this.modelPunctualLights = [];
    const ignoreAll = this.recipe.modelLights === 'ignore';

    this.modelRoot.traverse((obj) => {
      if (!obj.isLight) return;
      obj.userData.__origIntensity = obj.intensity ?? 1.0;
      if (obj.isDirectionalLight) {
        this.modelDirectionalLights.push(obj);
      } else {
        this.modelPunctualLights.push(obj);
      }
      if (ignoreAll) {
        obj.visible = false;
        obj.intensity = 0;
      }
    });
  }

  async _loadAllPbrTextureSets() {
    const loader = new THREE.TextureLoader();
    const neededPolyhaven = new Set();
    const defaultProcSize = this.recipe.render?.proceduralSize || 512;

    for (const [matName, spec] of Object.entries(this.recipe.materials || {})) {
      if (spec?.polyhaven) {
        neededPolyhaven.add(spec.polyhaven);
      } else if (spec?.procedural) {
        const key = `proc:${matName}`;
        this.textureSetCache.set(key, generateProceduralPbrSet(THREE, spec.procedural, defaultProcSize));
      }
    }

    await Promise.all(
      [...neededPolyhaven].map(async (id) => {
        const meta = this.resolvedAssets?.textures?.[id];
        if (!meta?.urls) return;
        const set = {};
        const tasks = [];
        if (meta.urls.diffuse) {
          tasks.push(loadTexture(loader, meta.urls.diffuse, true).then((t) => { set.map = t; }));
        }
        if (meta.urls.normal) {
          tasks.push(loadTexture(loader, meta.urls.normal, false).then((t) => { set.normalMap = t; }));
        }
        if (meta.urls.roughness) {
          tasks.push(loadTexture(loader, meta.urls.roughness, false).then((t) => { set.roughnessMap = t; }));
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
        light = new THREE.SpotLight(
          color,
          intensity,
          cfg.distance ?? 0,
          ((cfg.angleDeg ?? 35) * Math.PI) / 180,
          cfg.penumbra ?? 0.3,
          cfg.decay ?? 2,
        );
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
    const hasAnyOverrides = Object.keys(matSpecs).length > 0;
    this.meshRecords = [];
    const unmatchedSet = new Set();

    this.modelRoot.traverse((obj) => {
      if (!obj.isMesh) return;
      const rawMat = obj.material;
      const hasVertexColors = Boolean(obj.geometry?.attributes?.color);
      const matName = resolveScultaMaterialName(obj, this.gltfParser);
      const spec = matName ? (ownGet(matSpecs, matName) || null) : null;

      if (matName && !spec && hasAnyOverrides) {
        unmatchedSet.add(matName);
      }

      const uvMode = spec?.uvMode || defaultUvMode;
      const explicitProjection = uvMode === 'box' || uvMode === 'cylindrical' || uvMode === 'spherical';
      const needsTexturedUv = Boolean(spec && (spec.polyhaven || spec.procedural)) || explicitProjection;
      if (needsTexturedUv) {
        const tileSize = spec?.tileSizeMeters ?? 1.5;
        const uvRot = spec?.uvRotateDeg ?? 0;
        applyMetricBoxUVs(THREE, obj, tileSize, uvRot, uvMode);
      } else if (obj.geometry && !obj.geometry.attributes.normal) {
        obj.geometry.computeVertexNormals();
      }

      const labelName = matName || obj.name || 'part';
      const rawCopy = cloneAsPhysicalMaterial(rawMat, `${labelName}_raw`, hasVertexColors);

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
          side: rawMat?.side ?? THREE.FrontSide,
          vertexColors: Boolean(spec.vertexColors ?? (hasVertexColors && !texSet?.map && !spec.tint)),
        };
        if (texSet?.map && spec.useDiffuse !== false) params.map = texSet.map;
        else if (!texSet?.map && rawMat?.map && spec.preserveEmbeddedMap !== false) params.map = rawMat.map;
        if (texSet?.normalMap && spec.useNormal !== false) {
          params.normalMap = texSet.normalMap;
          const ns = spec.normalScale ?? 0.8;
          params.normalScale = new THREE.Vector2(ns, ns);
        }
        if (texSet?.roughnessMap && spec.useRoughness !== false) params.roughnessMap = texSet.roughnessMap;
        if (spec.clearcoat != null) params.clearcoat = spec.clearcoat;
        if (spec.clearcoatRoughness != null) params.clearcoatRoughness = spec.clearcoatRoughness;
        if (spec.sheen != null) params.sheen = spec.sheen;
        if (spec.sheenRoughness != null) params.sheenRoughness = spec.sheenRoughness;
        if (spec.sheenColor) params.sheenColor = makeColor(spec.sheenColor, [1, 1, 1]);
        if (spec.anisotropy != null) params.anisotropy = spec.anisotropy;
        if (spec.anisotropyRotation != null) params.anisotropyRotation = spec.anisotropyRotation;
        if (spec.transmission != null) params.transmission = spec.transmission;
        if (spec.ior != null) params.ior = spec.ior;
        if (spec.thickness != null) params.thickness = spec.thickness;
        if (spec.attenuationColor) params.attenuationColor = makeColor(spec.attenuationColor, [1, 1, 1]);
        if (spec.attenuationDistance != null) params.attenuationDistance = spec.attenuationDistance;
        if (spec.emissive) {
          params.emissive = makeColor(spec.emissive, [0, 0, 0]);
          params.emissiveIntensity = spec.emissiveIntensity ?? 1.0;
        }
        pbrMat = new THREE.MeshPhysicalMaterial(params);
      } else {
        pbrMat = rawCopy.clone();
      }

      obj.material = pbrMat;
      this.meshRecords.push({ mesh: obj, matName: labelName, rawMat: rawCopy, pbrMat, spec });
    });

    this.unmatchedMaterials = [...unmatchedSet];
    if (this.unmatchedMaterials.length > 0) {
      const msg = `${this.unmatchedMaterials.length} model material(s) kept native Sculta appearance: ${this.unmatchedMaterials.join(', ')}`;
      console.warn(`[sculta-lookdev] ${msg}`);
      this.onProgress({
        stage: 'warning',
        code: 'WARN_UNMATCHED_MATERIAL',
        warning: msg,
        unmatchedMaterials: this.unmatchedMaterials,
      });
    }
  }

  async _applyEnvironment(envKey, updateTracer = true) {
    const envCfg = ownGet(this.recipe.environments, envKey);
    if (!envCfg) return;
    this.currentEnvKey = envKey;

    let envTex = this.hdriCache.get(envKey);
    if (!envTex) {
      if (envCfg.proceduralStudio) {
        envTex = createProceduralStudioEnv(envCfg.proceduralStudio);
        this.hdriCache.set(envKey, envTex);
      } else if (envCfg.proceduralSky) {
        envTex = createProceduralHdrSky(envCfg.proceduralSky);
        this.hdriCache.set(envKey, envTex);
      } else if (envCfg.polyhaven) {
        const meta = this.resolvedAssets?.hdris?.[envCfg.polyhaven];
        if (meta?.url) {
          envTex = await new HDRLoader().loadAsync(meta.url);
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

    // Single deterministic directional sun rule: NEVER double-stack model sun() with synthetic sunLight
    const hasModelSun = this.recipe.modelLights !== 'ignore' && this.modelDirectionalLights.length > 0;
    const useModelSun = hasModelSun && !envCfg._explicitSun;

    for (const mdlSun of this.modelDirectionalLights) {
      mdlSun.visible = useModelSun;
      mdlSun.intensity = useModelSun ? (mdlSun.userData.__origIntensity ?? 1.0) : 0;
      mdlSun.updateMatrixWorld(true);
    }

    if (this.sunLight) {
      if (!useModelSun && envCfg.sun?.enabled) {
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

    const bgCfg = this.recipe.render?.groundBackdrop;
    if (this.backdropMesh && bgCfg?.style === 'cyclorama' && !bgCfg._explicitColor) {
      const nextColor = envCfg.defaultBackdropColor || [0.76, 0.78, 0.81];
      this.backdropMesh.material.color.copy(makeColor(nextColor));
      this.backdropMesh.material.needsUpdate = true;
    }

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
    const cfg = ownGet(this.recipe.cameras, camKey);
    if (!cfg) return;
    this.currentCamKey = camKey;
    this.camera.fov = cfg.fov ?? 36;
    if (cfg.znear != null) this.camera.near = cfg.znear;
    if (cfg.zfar != null) this.camera.far = cfg.zfar;
    this.camera.fStop = cfg.fStop ?? 8.0;
    this.camera.focusDistance = cfg.focusDistance ?? 14.0;
    if (Array.isArray(cfg.up) && cfg.up.length === 3) {
      this.camera.up.set(...cfg.up);
    } else {
      this.camera.up.set(0, 1, 0);
    }
    this.camera.position.set(...cfg.position);
    if (controls) {
      controls.target.set(...cfg.target);
      controls.update();
    } else {
      this.camera.lookAt(...cfg.target);
    }
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld(true);

    let backdropMoved = false;
    const bgCfg = this.recipe.render?.groundBackdrop;
    if (this.backdropMesh && bgCfg?.style === 'cyclorama') {
      const cx = this.recipe.bbox?.center?.[0] ?? 0;
      const cz = this.recipe.bbox?.center?.[2] ?? 0;
      const diag = Math.max(0.25, this.recipe.bbox?.diagonal || 4.0);
      const dx = cfg.position[0] - cx;
      const dz = cfg.position[2] - cz;
      // Keep cyclorama oriented behind the active camera on 360-degree / multi-view switches;
      // preserve current heading on near-zenith top views so the floor remains flat beneath the model.
      if (Math.hypot(dx, dz) > Math.max(0.05, diag * 0.05)) {
        const nextRotY = Math.atan2(dx, dz);
        if (Math.abs(this.backdropMesh.rotation.y - nextRotY) > 1e-4) {
          this.backdropMesh.rotation.y = nextRotY;
          this.backdropMesh.updateMatrixWorld(true);
          backdropMoved = true;
        }
      }
    }

    if (this.pathTracer) {
      this.isComplete = false;
      if (backdropMoved) {
        this.pathTracer.updateTransforms();
      }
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

  /** Cleanly stops path tracing and releases WebGPU buffers/device before headless browser exit. */
  dispose() {
    this.isReady = false;
    this.isComplete = true;
    this.pendingCaptureResolve = null;
    try { this.pathTracer?.setDenoiser?.(null); } catch {}
    try { this.denoiser?.dispose?.(); } catch {}
    try { this.pathTracer?.dispose?.(); } catch {}
    for (const set of this.textureSetCache.values()) {
      try { set?.map?.dispose?.(); } catch {}
      try { set?.normalMap?.dispose?.(); } catch {}
      try { set?.roughnessMap?.dispose?.(); } catch {}
    }
    this.textureSetCache.clear();
    for (const tex of this.hdriCache.values()) {
      try { tex?.dispose?.(); } catch {}
    }
    this.hdriCache.clear();
    try { this.renderer?.dispose?.(); } catch {}
    this.denoiser = null;
    this.pathTracer = null;
    this.renderer = null;
  }
}
