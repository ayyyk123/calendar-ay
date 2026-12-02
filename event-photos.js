// Calendar v2.146: Firebase Firestore-backed event photos (no Firebase Storage billing required).
// Full image data is in individual, authenticated user photo documents, never the calendar state document.
// Legacy Firebase Storage attachments remain readable when their original Storage access works.
const MAX_PHOTOS = 8;
const MAX_SOURCE_BYTES = 15 * 1024 * 1024;
const MAX_DIMENSION = 2100;
const MAX_PHOTO_DOC_BLOB = 510 * 1024; // data URL < 0.75 MB, safely below Firestore's 1 MiB document limit
const PREPARE_TIMEOUT_MS = 15000;
const UPLOAD_TIMEOUT_MS = 45000;

function photoCancelledError(){
  const err = new Error('사진 업로드를 취소했어요.');
  err.code = 'photo/cancelled';
  return err;
}
function withinDeadline(work, { signal, timeoutMs, onStop, timedOutMessage }){
  return new Promise((resolve, reject) => {
    let finished = false, timer;
    const finish = (fn, result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(result);
    };
    const stop = () => { try { onStop?.(); } catch (_) {} };
    const onAbort = () => { stop(); finish(reject, photoCancelledError()); };
    signal?.addEventListener('abort', onAbort, { once:true });
    if (signal?.aborted) { onAbort(); return; }
    timer = setTimeout(() => {
      stop();
      const error = new Error(timedOutMessage || '사진 업로드 시간이 초과됐어요.');
      error.code = 'photo/timeout';
      finish(reject, error);
    }, timeoutMs);
    Promise.resolve(work).then(value => finish(resolve, value), error => finish(reject, error));
  });
}

const photoId = () => crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;

export function normalizeEventPhotos(items) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  return items.filter(item => item && typeof item.path === 'string'
    && (/^users\/[^/]+\/calendar-attachments\/[^/]+\/[a-zA-Z0-9-]+\.(?:jpe?g|png|webp)$/.test(item.path)
     || /^users\/[^/]+\/calendarPhotos\/[a-zA-Z0-9-]+$/.test(item.path)))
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
  // Preserve small transparent screenshots without lossy conversion.
  if (file.type === 'image/png' && file.size <= MAX_PHOTO_DOC_BLOB) {
    return { blob: file, type: 'image/png', extension: 'png' };
  }
  if (file.type === 'image/jpeg' && file.size <= MAX_PHOTO_DOC_BLOB) {
    return { blob: file, type: 'image/jpeg', extension: 'jpg' };
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(Error('이 사진을 읽을 수 없어요. JPG 또는 PNG로 다시 선택해 주세요.'));
      img.src = url;
    });
    const maxSize = Math.max(img.naturalWidth, img.naturalHeight);
    let scale = Math.min(1, MAX_DIMENSION / maxSize);
    for (let pass = 0; pass < 6; pass++) {
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const context = canvas.getContext('2d');
      if (!context) throw Error('사진 변환을 시작할 수 없어요.');
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(img, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.86, 0.73, 0.60, 0.46]) {
        const blob = await new Promise((resolve, reject) => canvas.toBlob(
          value => value ? resolve(value) : reject(Error('사진 변환에 실패했어요.')), 'image/jpeg', quality));
        if (blob.size <= MAX_PHOTO_DOC_BLOB) {
          return { blob, type: 'image/jpeg', extension: 'jpg' };
        }
      }
      scale *= 0.74;
    }
    throw Error('사진 크기를 충분히 줄일 수 없어요. 다른 사진을 선택해 주세요.');
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function createEventPhotoManager({ currentUser, upload, resolveUrl }) {
  const box = document.getElementById('eventPhotoList');
  const message = document.getElementById('eventPhotoStatus');
  const input = document.getElementById('eventPhotoInput');
  const camera = document.getElementById('eventPhotoCameraInput');
  const viewer = document.getElementById('eventPhotoViewerDlg');
  const image = document.getElementById('eventPhotoViewerImg');
  const viewerTitle = document.getElementById('eventPhotoViewerTitle');
  const stopButton = document.getElementById('eventPhotoUploadCancel');
  const saveWithoutButton = document.getElementById('eventPhotoSaveWithout');
  let existing = [], pending = [], dirty = false, busy = false, formGeneration = 0;
  let controller = null, activeTask = null, lastFailed = false;

  const urls = new Map();

  function say(text = '', isError = false) {
    message.textContent = text;
    message.classList.toggle('error', isError);
  }
  function updateActions() {
    if (stopButton) stopButton.hidden = !busy;
    if (saveWithoutButton) saveWithoutButton.hidden = busy || !lastFailed || !pending.length;
  }
  function cancelUpload() {
    if (!busy) return false;
    controller?.abort();
    try { activeTask?.cancel?.(); } catch (_) {}
    return true;
  }
  function discardPending() {
    if (busy) return false;
    clearPreviewFiles(); dirty = true; lastFailed = false;
    say('업로드되지 않은 사진을 제외했어요. 일정은 저장할 수 있어요.');
    render();
    return true;
  }
  function clearPreviewFiles() {
    pending.forEach(p => URL.revokeObjectURL(p.preview));
    pending = [];
  }
  function reset(photos = []) {
    formGeneration++;
    clearPreviewFiles();
    existing = normalizeEventPhotos(photos);
    dirty = false; busy = false; lastFailed = false;
    controller = null; activeTask = null;
    input.value = ''; camera.value = '';
    say(''); render();
  }
  function close() {
    if (busy) { cancelUpload(); return; }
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
    updateActions();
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
    input.value = ''; camera.value = '';
    lastFailed = false;
    render();
  }
  input.addEventListener('change', e => onFiles(e.target.files || []));
  camera.addEventListener('change', e => onFiles(e.target.files || []));
  document.getElementById('eventPhotoAdd').onclick = () => input.click();
  document.getElementById('eventPhotoCamera').onclick = () => camera.click();
  document.getElementById('eventPhotoViewerClose').onclick = () => viewer.close();
  if (stopButton) stopButton.onclick = () => cancelUpload();
  if (saveWithoutButton) saveWithoutButton.onclick = () => {
    if (discardPending()) document.getElementById('saveEvent')?.click();
  };
  viewer.addEventListener('close', () => { image.removeAttribute('src'); });
  async function uploadPending(eventId) {
    if (!pending.length) return normalizeEventPhotos(existing);
    if (!currentUser()) throw Error('사진을 첨부하려면 캘린더에 로그인해야 해요.');
    busy = true; lastFailed = false;
    controller = new AbortController();
    const signal = controller.signal;
    const committed = [...existing];
    updateActions();
    try {
      for (let i = 0; i < pending.length; i++) {
        if (signal.aborted) throw photoCancelledError();
        const {file} = pending[i];
        say(`사진 준비 중… ${i + 1}/${pending.length}`);
        const prepared = await withinDeadline(prepareImage(file), {
          signal, timeoutMs: PREPARE_TIMEOUT_MS,
          timedOutMessage: '사진 변환이 오래 걸려 중단했어요. 다른 사진을 선택해 주세요.'
        });
        if (signal.aborted) throw photoCancelledError();
        const path = `users/${currentUser().uid}/calendarPhotos/${photoId()}`;
        say(`사진 업로드 중… ${i + 1}/${pending.length}`);
        activeTask = upload(path, prepared.blob, prepared.type);
        const task = activeTask;
        if (typeof task?.on === 'function') {
          task.on('state_changed', snapshot => {
            if (signal.aborted) return;
            const percent = snapshot.totalBytes ? Math.round(snapshot.bytesTransferred / snapshot.totalBytes * 100) : 0;
            say(`사진 업로드 중… ${i + 1}/${pending.length} (${percent}%)`);
          });
        }
        await withinDeadline(task, {
          signal, timeoutMs: UPLOAD_TIMEOUT_MS, onStop: () => task?.cancel?.(),
          timedOutMessage: '사진 서버 저장이 지연되고 있어요. 인터넷이나 Firebase 데이터베이스 연결을 확인해 주세요.'
        });
        activeTask = null;
        if (signal.aborted) throw photoCancelledError();
        const meta = { id: photoId(), path, name: file.name.slice(0, 120),
          type: prepared.type, size: prepared.blob.size, addedAt: new Date().toISOString() };
        committed.push(meta);
        // Successfully uploaded files remain in this draft when later ones fail.
        existing.push(meta);
        URL.revokeObjectURL(pending[i].preview);
        pending[i].preview = '';
      }
      clearPreviewFiles();
      dirty = false; say('사진 업로드 완료');
      return normalizeEventPhotos(committed);
    } catch (error) {
      pending = pending.filter(entry => !!entry.preview);
      lastFailed = true;
      if (error?.code === 'photo/cancelled') {
        say('사진 업로드를 중단했어요. 다시 시도하거나 사진 없이 일정만 저장할 수 있어요.', true);
      } else {
        say(`사진 저장 실패: ${error?.message || '서버 연결을 확인해 주세요.'}`, true);
      }
      throw error;
    } finally {
      controller = null;
      activeTask = null;
      busy = false;
      render();
    }
  }
  return { reset, close, cancelUpload, discardPending,
    isUploading: () => busy, isDirty: () => dirty || pending.length > 0,
    uploadPending, count: () => existing.length + pending.length,
    existing: () => normalizeEventPhotos(existing) };
}
