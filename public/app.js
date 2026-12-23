// The public page: take a photo of the filled-in zine, check it, send it.
//
// The photo is taken with the phone's own camera (<input capture>), not a camera
// view of our own: no permission prompt, works in QR apps' built-in browsers, and
// gives the camera's full quality. It is then redrawn here, smaller (≤ 2000 px,
// WebP or JPEG — Safari can't make WebP), which also drops its location data
// (EXIF), plus a small copy for the team's gallery. Both go to the server in one
// request: [photo bytes][thumb bytes], with the photo's size in X-Photo-Bytes.
// Plain JavaScript, no dependencies, no build step.

'use strict';

const PHOTO = { maxSide: 2000, target: 450 * 1024, limit: 950 * 1024 };
const THUMB = { maxSide: 480, target: 60 * 1024, limit: 140 * 1024 };
const START_QUALITY = 0.82;
const MIN_QUALITY = 0.5;
const MAX_ATTEMPTS = 10;
const UPLOAD_TIMEOUT_MS = 120 * 1000;

const MESSAGES = {
  unsupported: 'Não foi possível abrir esta imagem. Experimente tirar a fotografia com o botão «Tirar fotografia».',
  network: 'Não foi possível enviar. Verifique a ligação à internet e tente novamente.',
  tooMany: 'Foram enviadas muitas fotografias a partir desta ligação. Tente novamente daqui a alguns minutos.',
  server: 'Não conseguimos receber a fotografia neste momento. Tente novamente mais tarde.',
};

const $ = (selector) => document.querySelector(selector);
const els = {
  steps: document.querySelectorAll('[data-step]'),
  camera: $('[data-camera]'),
  gallery: $('[data-gallery]'),
  preview: $('[data-preview]'),
  send: $('[data-send]'),
  percent: $('[data-percent]'),
  progress: $('[data-progress]'),
  error: $('[data-error]'),
  footer: $('[data-footer]'),
  app: $('[data-app]'),
};

// The page scrolls inside .app, sized to the visible screen. 100svh does that in CSS; this keeps it
// exact when the screen changes (rotating, the browser's bars appearing or going). It reads the
// layout viewport (clientHeight), not innerHeight, which shrinks when someone pinch-zooms.
function fitToScreen() {
  document.documentElement.style.setProperty('--app-height', `${document.documentElement.clientHeight}px`);
}
fitToScreen();
window.addEventListener('resize', fitToScreen);

/** The zine edition, from the address in its QR code: /1, /2… (default 1). */
const edition = (/^\/(\d{1,3})\/?$/.exec(location.pathname) || [])[1] || '1';
$('[data-edition]').textContent = edition;

// The glow in the background. It starts white and rises, so it plays without a poster; a still
// frame is shown instead when the phone asks for less motion or won't autoplay (e.g. Low Power Mode).
const glow = $('[data-glow]');
const showStill = () => {
  glow.poster = '/glow-still.jpg';
};
if (matchMedia('(prefers-reduced-motion: reduce)').matches) showStill();
else glow.play()?.catch(showStill);

/** The photo being sent: { photo: Blob, thumb: Blob, key: string, url: string } */
let current = null;
let sending = false;

function show(step) {
  els.steps.forEach((section) => {
    section.hidden = section.dataset.step !== step;
  });
  els.footer.hidden = step !== 'start'; // the logos and the note: on the welcome step only
  document.body.dataset.screen = step; // lets the CSS lay out each step
  els.app.scrollTop = 0;
}

function showError(message) {
  els.error.textContent = message;
  els.error.hidden = false;
}

function clearError() {
  els.error.hidden = true;
  els.error.textContent = '';
}

function setCurrent(next) {
  if (current) URL.revokeObjectURL(current.url);
  current = next;
}

function newKey() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- getting the photo ---------------------------------------------------------------------

$('[data-take]').addEventListener('click', () => els.camera.click());
$('[data-choose]').addEventListener('click', () => els.gallery.click());
$('[data-retake]').addEventListener('click', () => els.camera.click());
els.camera.addEventListener('change', onFile);
els.gallery.addEventListener('change', onFile);

async function onFile(event) {
  const input = event.target;
  const file = input.files && input.files[0];
  input.value = ''; // so the same file can be chosen again
  if (!file) return;

  clearError();
  show('preparing');
  try {
    const image = await loadImage(file);
    try {
      const photo = await encode(image.element, PHOTO);
      const thumb = await encode(image.element, THUMB);
      setCurrent({ photo, thumb, key: newKey(), url: URL.createObjectURL(photo) });
    } finally {
      image.release();
    }
    els.preview.src = current.url;
    els.send.textContent = 'Enviar';
    show('preview');
  } catch (err) {
    console.error(err);
    show(current ? 'preview' : 'start');
    showError(MESSAGES.unsupported);
  }
}

/** Decodes the file as an <img> (browsers turn it upright from its EXIF orientation). */
function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const element = new Image();
    element.onload = () => resolve({ element, release: () => URL.revokeObjectURL(url) });
    element.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('unsupported'));
    };
    element.src = url;
  });
}

let webpWorks; // Safari can't encode WebP from a canvas: it gets JPEG.

function toBlob(canvas, type, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/**
 * Redraws the image at most `maxSide` px and encodes it, lowering the quality,
 * then the size, until it is under `target` bytes (or at least under `limit`).
 */
async function encode(image, { maxSide, target, limit }) {
  const width = image.naturalWidth;
  const height = image.naturalHeight;
  if (!width || !height) throw new Error('unsupported');
  const longest = Math.max(width, height);
  let side = Math.min(maxSide, longest);
  let quality = START_QUALITY;
  let best = null;

  const canvas = document.createElement('canvas');
  try {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const scale = side / longest;
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);

      let blob = webpWorks !== false ? await toBlob(canvas, 'image/webp', quality) : null;
      if (webpWorks === undefined) webpWorks = Boolean(blob && blob.type === 'image/webp');
      if (!webpWorks) blob = await toBlob(canvas, 'image/jpeg', quality);
      if (!blob) throw new Error('encode failed');

      if (blob.size <= target) return blob;
      if (blob.size <= limit && (!best || blob.size < best.size)) best = blob;
      if (quality > MIN_QUALITY + 0.01) quality -= 0.08;
      else side = Math.round(side * 0.85);
    }
  } finally {
    canvas.width = canvas.height = 0; // free the memory at once (matters on iPhones)
  }
  if (best) return best;
  throw new Error('tooLarge');
}

// ---- sending ---------------------------------------------------------------------------------

els.send.addEventListener('click', send);
window.addEventListener('beforeunload', (event) => {
  if (sending) event.preventDefault();
});

function setProgress(fraction) {
  const percent = Math.round(Math.min(1, fraction) * 100);
  els.percent.textContent = String(percent);
  els.progress.style.width = `${percent}%`;
}

function send() {
  if (!current || sending) return;
  sending = true;
  clearError();
  setProgress(0);
  show('sending');

  const { photo, thumb, key } = current;
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/submissions');
  xhr.timeout = UPLOAD_TIMEOUT_MS;
  xhr.setRequestHeader('Content-Type', 'application/octet-stream');
  xhr.setRequestHeader('X-Photo-Bytes', String(photo.size));
  xhr.setRequestHeader('X-Edition', edition);
  xhr.setRequestHeader('X-Upload-Key', key); // the same key on a retry: never stored twice
  xhr.upload.onprogress = (e) => {
    if (e.lengthComputable) setProgress(e.loaded / e.total);
  };
  xhr.onload = () => {
    sending = false;
    if (xhr.status === 201) {
      setCurrent(null);
      show('done');
      return;
    }
    let code = '';
    try {
      code = JSON.parse(xhr.responseText).error;
    } catch {
      // not JSON: a proxy error page
    }
    failed(code === 'tooMany' ? MESSAGES.tooMany : code === 'unsupported' ? MESSAGES.unsupported : MESSAGES.server);
  };
  xhr.onerror = xhr.ontimeout = () => {
    sending = false;
    failed(MESSAGES.network);
  };
  xhr.send(new Blob([photo, thumb]));
}

/** Back to the preview, with the photo kept and the button saying "Tentar novamente". */
function failed(message) {
  els.send.textContent = 'Tentar novamente';
  show('preview');
  showError(message);
}
