// Calendar v2.144: authenticated Storage-backed photo attachments.
// Only metadata (not image bytes or download tokens) is stored in Firestore JSON.
const MAX_PHOTOS = 8;
const MAX_SOURCE_BYTES = 15 * 1024 * 1024;
const MAX_DIMENSION = 2300;
const photoId = () => crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;

export function normalizeEventPhotos(items) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  return items.filter(item => item && typeof item.path === 'string'
    && /^users\/[^/]+\/calendar-attachments\/[^/]+\/[a-zA-Z0-9-]+\.(?:jpe?g|png|webp)$/.test(item.path))
    .map(item => ({
      id: String(item.id || photoId()),
      path: item.path,
      name: String(item.name || '사진').slice(0, 120),
      type: String(item.type || 'image/jpeg').slice(0, 40),
      size: Math.max(0, Number(item.size) || 0),
      addedAt: String(item.addedAt || '')
    }))
    .filter(item => { if (seen.has(item.path)) return false; seen.add(item.path); return true; })
    .slice(0, MAX_PHOTOS);
}

async function prepareImage(file) {
  if (file.size > MAX_SOURCE_BYTES) throw Error('사진 한 장은 15MB 이하로 선택해 주세요.');
  if (!file.type.startsWith('image/') && !/\.(heic|heif|jpe?g|png|webp)$/i.test(file.name)) {
    throw Error('사진 파일만 첨부할 수 있어요.');
  }
  // PNG screenshots remain lossless if they are already small enough.
  if (file.type === 'image/png' && file.size <= 2 * 1024 * 1024) {
    return { blob: file, type: 'image/png', extension: 'png' };
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(Error('이 사진을 읽을 수 없어요. JPG 또는 PNG로 다시 선택해 주세요.'));
      img.src = url;
    });
    const ratio = Math.min(1, MAX_DIMENSION / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * ratio));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * ratio));
    const context = canvas.getContext('2d');
    if (!context) throw Error('사진 변환을 시작할 수 없어요.');
    context.fillStyle = '#ffffff'; context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve, reject) => canvas.toBlob(
      value => value ? resolve(value) : reject(Error('사진 변환에 실패했어요.')), 'image/jpeg', .87));
    if (blob.size > 10 * 1024 * 1024) throw Error('사진을 압축해도 너무 커요. 더 작은 사진을 선택해 주세요.');
    return { blob, type: 'image/jpeg', extension: 'jpg' };
  } finally { URL.revokeObjectURL(url); }
}

export function createEventPhotoManager({ currentUser, upload, resolveUrl }) {
  const box = document.getElementById('eventPhotoList');
  const message = document.getElementById('eventPhotoStatus');
  const input = document.getElementById('eventPhotoInput');
  const camera = document.getElementById('eventPhotoCameraInput');
  const viewer = document.getElementById('eventPhotoViewerDlg');
  const image = document.getElementById('eventPhotoViewerImg');
  const viewerTitle = document.getElementById('eventPhotoViewerTitle');
  let existing = [], pending = [], dirty = false, busy = false, formGeneration = 0;
  const urls = new Map();

  function say(text = '', isError = false) {
    message.textContent = text;
    message.classList.toggle('error', isError);
  }
  function clearPreviewFiles() {
    pending.forEach(p => URL.revokeObjectURL(p.preview));
    pending = [];
  }
  function reset(photos = []) {
    formGeneration++;
    clearPreviewFiles();
    existing = normalizeEventPhotos(photos);
    dirty = false; busy = false;
    input.value = ''; camera.value = '';
    say(''); render();
  }
  function close() {
    if (busy) return;
    formGeneration++;
    clearPreviewFiles();
    if (viewer.open) viewer.close();
  }
  async function urlFor(path) {
    if (urls.has(path)) return urls.get(path);
    const url = await resolveUrl(path);
    urls.set(path, url);
    return url;
  }
  function showPhoto(url, name) {
    image.src = url;
    image.alt = name;
    viewerTitle.textContent = name;
    if (!viewer.open) viewer.showModal();
  }
  function render() {
    box.replaceChildren();
    const generation = formGeneration;
    for (const [index, photo] of existing.entries()) {
      const tile = document.createElement('div');
      tile.className = 'eventPhotoTile';
      const preview = document.createElement('button');
      preview.type = 'button'; preview.className = 'eventPhotoPreview';
      preview.title = photo.name; preview.setAttribute('aria-label', `${photo.name} 크게 보기`);
      const thumb = document.createElement('img');
      thumb.alt = photo.name; thumb.loading = 'lazy';
      preview.append(thumb);
      preview.onclick = () => { if (thumb.src) showPhoto(thumb.src, photo.name); };
      const remove = document.createElement('button');
      remove.type = 'button'; remove.className = 'eventPhotoRemove';
      remove.textContent = '×'; remove.title = '사진 첨부 취소';
      remove.setAttribute('aria-label', `${photo.name} 첨부 취소`);
      remove.disabled = busy;
      remove.onclick = () => { if (busy) return; existing.splice(index, 1); dirty = true; render(); };
      tile.append(preview, remove);
      box.append(tile);
      urlFor(photo.path).then(url => {
        if (generation === formGeneration && tile.isConnected) thumb.src = url;
      }).catch(() => {
        if (generation === formGeneration && tile.isConnected) {
          preview.textContent = '사진 열기 실패'; preview.disabled = true;
          preview.classList.add('photoLoadError');
        }
      });
    }
    for (const [index, entry] of pending.entries()) {
      const tile = document.createElement('div'); tile.className = 'eventPhotoTile';
      const preview = document.createElement('button'); preview.type = 'button'; preview.className = 'eventPhotoPreview';
      const img = document.createElement('img'); img.src = entry.preview; img.alt = entry.file.name;
      preview.append(img); preview.onclick = () => showPhoto(entry.preview, entry.file.name);
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'eventPhotoRemove';
      remove.textContent = '×'; remove.title = '사진 첨부 취소'; remove.disabled = busy;
      remove.onclick = () => { if (busy) return; URL.revokeObjectURL(entry.preview); pending.splice(index, 1); dirty = true; render(); };
      tile.append(preview, remove); box.append(tile);
    }
    document.getElementById('eventPhotoCount').textContent = `${existing.length + pending.length}/${MAX_PHOTOS}장`;
  }
  function onFiles(files) {
    if (busy) return;
    const list = [...files];
    for (const file of list) {
      if (existing.length + pending.length >= MAX_PHOTOS) { say(`일정마다 최대 ${MAX_PHOTOS}장까지 첨부할 수 있어요.`, true); break; }
      if (file.size > MAX_SOURCE_BYTES || (!file.type.startsWith('image/') && !/\.(heic|heif|jpe?g|png|webp)$/i.test(file.name))) {
        say('사진 파일만, 한 장당 15MB 이하로 첨부해 주세요.', true); continue;
      }
      pending.push({ file, preview: URL.createObjectURL(file) });
      dirty = true;
    }
    input.value = ''; camera.value = ''; render();
  }
  input.addEventListener('change', e => onFiles(e.target.files || []));
  camera.addEventListener('change', e => onFiles(e.target.files || []));
  document.getElementById('eventPhotoAdd').onclick = () => input.click();
  document.getElementById('eventPhotoCamera').onclick = () => camera.click();
  document.getElementById('eventPhotoViewerClose').onclick = () => viewer.close();
  viewer.addEventListener('close', () => { image.removeAttribute('src'); });
  async function uploadPending(eventId) {
    if (!pending.length) return normalizeEventPhotos(existing);
    if (!currentUser()) throw Error('사진을 첨부하려면 캘린더에 로그인해야 해요.');
    busy = true;
    const committed = [...existing];
    try {
      for (let i = 0; i < pending.length; i++) {
        const {file} = pending[i];
        say(`사진 업로드 중… ${i + 1}/${pending.length}`);
        const prepared = await prepareImage(file);
        const path = `users/${currentUser().uid}/calendar-attachments/${eventId}/${photoId()}.${prepared.extension}`;
        await upload(path, prepared.blob, prepared.type);
        const meta = { id: photoId(), path, name: file.name.slice(0, 120),
          type: prepared.type, size: prepared.blob.size, addedAt: new Date().toISOString() };
        committed.push(meta);
        // Keep successful uploads in this draft if a later upload fails.
        existing.push(meta);
        URL.revokeObjectURL(pending[i].preview);
        pending[i].preview = '';
      }
      clearPreviewFiles();
      dirty = false; say('사진 업로드 완료');
      return normalizeEventPhotos(committed);
    } catch (error) {
      // Successful uploads remain referenced in this draft for the next save attempt.
      pending = pending.filter(entry => !!entry.preview);
      say(`사진 저장 실패: ${error?.message || '서버 연결을 확인해 주세요.'}`, true);
      render();
      throw error;
    } finally { busy = false; render(); }
  }
  return { reset, close, isDirty: () => dirty || pending.length > 0, uploadPending,
    count: () => existing.length + pending.length,
    existing: () => normalizeEventPhotos(existing) };
}
