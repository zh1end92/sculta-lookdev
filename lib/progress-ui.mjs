/**
 * Browser UI progress event formatter & shared DOM applier used by both
 * interactive studio (`studio/index.html`) and static bundles (`lib/builder.mjs`).
 */
export function formatProgressEvent(ev, studio) {
  const target = studio.pathTracer?.maxSamples || 24;
  if (ev.stage === 'complete' || ev.complete) {
    return {
      stageText: studio.denoiseEnabled ? '光追 + OIDN 降噪完成' : '光追收敛完成',
      sampleText: `${target} / ${target} spp`,
      percent: 100,
      log: `complete: ${target}/${target} spp (denoise=${studio.denoiseEnabled})`,
      isComplete: true,
    };
  }
  if (ev.stage === 'denoising') {
    const pct = Math.round((ev.progress || 0) * 100);
    return {
      stageText: `OIDN 降噪中 (${pct}%)`,
      percent: pct,
      log: `denoising: ${pct}%`,
    };
  }
  if (ev.stage === 'denoise-error') {
    return {
      stageText: '降噪失败，已自动退回无降噪原图',
      log: `warning: denoise fallback (${ev.error})`,
    };
  }
  if (ev.stage === 'warning') {
    return {
      log: `warning: ${ev.warning}`,
    };
  }
  if (ev.stage === 'rendering' && ev.samples) {
    const avg = Math.min(target, Math.round(ev.samples.avg || 0));
    const pct = Math.min(100, Math.round((ev.samples.finished ?? avg / target) * 100));
    const sps = (ev.samples.samplesPerSecond || 0).toFixed(1);
    return {
      stageText: `光追采样中 (${sps} spp/s)`,
      sampleText: `${avg} / ${target} spp`,
      percent: pct,
      avg,
      target,
      sps,
    };
  }
  if (ev.stage === 'compiling') {
    return {
      stageText: '编译 WebGPU 光追核…',
      log: 'compiling WebGPU path tracer shaders...',
    };
  }
  if (ev.stage === 'building') {
    return {
      stageText: '构建场景 BVH…',
      log: 'building scene BVH...',
    };
  }
  return null;
}

/** Applies a formatted progress event consistently to studio/static-bundle DOM & headless logger. */
export function applyProgressToUi(ev, studio, { stageLabel, sampleLabel, progFill, onLog = () => {}, onComplete = () => {}, logState = { lastAvg: -1 } } = {}) {
  const ui = formatProgressEvent(ev, studio);
  if (!ui) return;
  if (ui.stageText && stageLabel) stageLabel.textContent = ui.stageText;
  if (ui.sampleText && sampleLabel) sampleLabel.textContent = ui.sampleText;
  if (ui.percent !== undefined && progFill) progFill.style.width = `${ui.percent}%`;
  if (ui.avg !== undefined) {
    if (ui.avg >= logState.lastAvg + 4 || ui.avg === 1) {
      logState.lastAvg = ui.avg;
      onLog(`rendering: ${ui.avg}/${ui.target} spp (${ui.sps} spp/s)`);
    }
  } else if (ui.log) {
    onLog(ui.log);
  }
  if (ui.isComplete) {
    onComplete();
  }
}
