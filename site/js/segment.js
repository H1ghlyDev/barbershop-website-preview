// Hair segmentation (MediaPipe Image Segmenter, hair model). Runs on the phone.
// Used live to find the customer's own hair so it can be painted out under the
// new cut, and by the dev bake page to cut each reference photo's hair out.

const MP_VERSION = '0.10.14';
const MP_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/hair_segmenter/float32/latest/hair_segmenter.tflite';

let segmenter = null;
let loading = null;

export function loadSegmenter() {
  if (!loading) {
    loading = (async () => {
      const vision = await import(`${MP_BASE}/vision_bundle.mjs`);
      const files = await vision.FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
      const options = (delegate) => ({
        baseOptions: { modelAssetPath: MODEL_URL, delegate },
        runningMode: 'VIDEO',
        outputCategoryMask: false,
        outputConfidenceMasks: true,
      });
      try {
        segmenter = await vision.ImageSegmenter.createFromOptions(files, options('GPU'));
      } catch (err) {
        console.warn('GPU hair segmentation unavailable, using CPU', err);
        segmenter = await vision.ImageSegmenter.createFromOptions(files, options('CPU'));
      }
      return segmenter;
    })();
    loading.catch(() => { loading = null; });
  }
  return loading;
}

export function segmenterReady() {
  return Boolean(segmenter);
}

let lastTs = 0;

/**
 * Hair confidence for one frame or image.
 * Returns { data: Float32Array (0…1 per pixel), width, height } at the source's size, or null.
 */
export function segmentHair(source, now = performance.now()) {
  if (!segmenter) return null;
  const ts = Math.max(Math.round(now), lastTs + 1);
  lastTs = ts;
  let out = null;
  segmenter.segmentForVideo(source, ts, (result) => {
    const masks = result.confidenceMasks;
    if (!masks || !masks.length) return;
    const m = masks[masks.length - 1];
    out = { data: new Float32Array(m.getAsFloat32Array()), width: m.width, height: m.height };
  });
  return out;
}
