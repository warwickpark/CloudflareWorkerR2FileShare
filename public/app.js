'use strict';

const PART_CONCURRENCY = 2;
const PART_RETRIES = 3;

const $ = (id) => document.getElementById(id);

// ── 탭 전환 ──────────────────────────────────────────────
const tabs = { send: $('tab-send'), receive: $('tab-receive') };
const panels = { send: $('panel-send'), receive: $('panel-receive') };
for (const name of Object.keys(tabs)) {
  tabs[name].addEventListener('click', () => {
    for (const n of Object.keys(tabs)) {
      tabs[n].classList.toggle('active', n === name);
      tabs[n].setAttribute('aria-selected', String(n === name));
      panels[n].hidden = n !== name;
    }
    hideToast();
  });
}

// ── 공용 헬퍼 ────────────────────────────────────────────
function formatBytes(n) {
  if (n < 1000) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n;
  let i = -1;
  do { v /= 1000; i++; } while (v >= 1000 && i < units.length - 1);
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

const ERROR_MESSAGES = {
  session_limit: '동시 공유는 최대 5개까지예요. 잠시 후 다시 시도해 주세요.',
  quota_exceeded: '남은 저장 용량이 부족해요. 다른 공유가 만료되거나 종료되면 다시 시도해 주세요.',
  too_many_files: '한 번에 보낼 수 있는 파일 개수를 넘었어요.',
  rate_limited: '시도가 너무 많았어요. 1시간 뒤에 다시 시도해 주세요.',
  not_found: '해당 코드의 공유를 찾을 수 없어요. 코드와 만료 시간을 확인해 주세요.',
  unauthorized: '권한이 없어요. 페이지를 새로고침하고 다시 시도해 주세요.',
  size_mismatch: '전송 중 파일이 손상됐어요. 다시 시도해 주세요.',
  bad_state: '요청 상태가 올바르지 않아요. 새로고침 후 다시 시도해 주세요.',
};

async function api(method, path, { json, token } = {}) {
  const headers = {};
  if (json !== undefined) headers['content-type'] = 'application/json';
  if (token) headers['x-upload-token'] = token;
  const res = await fetch(path, {
    method,
    headers,
    body: json !== undefined ? JSON.stringify(json) : undefined,
  });
  let body = null;
  try { body = await res.json(); } catch { /* 비 JSON 응답 */ }
  if (!res.ok) {
    const key = body && body.error;
    throw new Error(ERROR_MESSAGES[key] || `요청에 실패했어요 (HTTP ${res.status})`);
  }
  return body;
}

let toastTimer = null;
function showToast(message) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 6000);
}
function hideToast() { $('toast').hidden = true; }

const countdowns = new Map();
function startCountdown(el, expiresAt, prefix) {
  clearInterval(countdowns.get(el));
  const tick = () => {
    const left = expiresAt - Date.now();
    if (left <= 0) {
      el.textContent = '만료되었어요';
      clearInterval(countdowns.get(el));
      return;
    }
    const m = Math.floor(left / 60000);
    const s = Math.floor((left % 60000) / 1000);
    el.textContent = `${prefix} ${m}분 ${String(s).padStart(2, '0')}초 뒤 자동 삭제`;
  };
  tick();
  countdowns.set(el, setInterval(tick, 1000));
}

// ── 전역 사용량 표시 ─────────────────────────────────────
let remainingBytes = Infinity;

async function loadUsage() {
  try {
    const u = await api('GET', '/api/usage');
    remainingBytes = u.remaining;
    const pct = Math.min(100, (u.used / u.total) * 100);
    $('usage-fill').style.width = `${pct}%`;
    $('usage').classList.toggle('warn', pct >= 90);
    $('usage-label').textContent =
      `${formatBytes(u.used)} / ${formatBytes(u.total)} 사용 중 · ${formatBytes(u.remaining)} 남음 · 공유 ${u.sessions}/${u.maxSessions}`;
    $('usage').hidden = false;
  } catch { /* 표시는 부가 기능 — 실패해도 업로드는 서버가 검증 */ }
}
loadUsage();

// ── 보내기 ──────────────────────────────────────────────
const fileInput = $('file-input');
const dropzone = $('dropzone');
const sendBtn = $('send-btn');
let selectedFiles = [];
let currentShare = null; // { code, token }

function renderFileList() {
  const ul = $('file-list');
  ul.innerHTML = '';
  for (const f of selectedFiles) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = f.name;
    const size = document.createElement('span');
    size.className = 'size';
    size.textContent = formatBytes(f.size);
    li.append(name, size);
    ul.append(li);
  }
  sendBtn.disabled = selectedFiles.length === 0;
}

function addFiles(list) {
  selectedFiles = selectedFiles.concat(Array.from(list));
  renderFileList();
}

fileInput.addEventListener('change', () => { addFiles(fileInput.files); fileInput.value = ''; });
dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('dragover');
  if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
});

/** XHR 기반 업로드 — fetch에는 없는 업로드 진행률 이벤트를 쓴다 */
function xhrPut(url, blob, token, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('x-upload-token', token);
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try { resolve(JSON.parse(xhr.responseText)); } catch { resolve(null); }
      } else {
        reject(new Error(`HTTP ${xhr.status}`));
      }
    };
    xhr.onerror = () => reject(new Error('네트워크 오류'));
    xhr.send(blob);
  });
}

async function uploadWithRetry(url, blob, token, onProgress) {
  let lastError;
  for (let attempt = 1; attempt <= PART_RETRIES; attempt++) {
    try {
      return await xhrPut(url, blob, token, onProgress);
    } catch (err) {
      lastError = err;
      onProgress(0); // 실패한 파트의 진행률 리셋
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
  throw lastError;
}

async function startUpload() {
  const files = selectedFiles;
  const totalBytes = files.reduce((a, f) => a + f.size, 0) || 1;

  // 서버가 최종 검증하지만, 뻔한 초과는 업로드 시작 전에 알려준다
  if (totalBytes > remainingBytes) {
    showToast(`남은 용량(${formatBytes(remainingBytes)})보다 커요. 파일을 줄여 주세요.`);
    return;
  }
  let doneBytes = 0;
  const inflight = new Map();

  const updateProgress = () => {
    let sum = doneBytes;
    for (const v of inflight.values()) sum += v;
    const pct = Math.min(100, (sum / totalBytes) * 100);
    $('progress-fill').style.width = `${pct}%`;
    $('progress-detail').textContent = `${formatBytes(Math.min(sum, totalBytes))} / ${formatBytes(totalBytes)}`;
  };

  $('send-pick').hidden = true;
  $('send-progress').hidden = false;
  hideToast();

  try {
    const session = await api('POST', '/api/sessions');
    currentShare = { code: session.code, token: session.token };
    const base = `/api/sessions/${session.code}`;

    for (const [fi, file] of files.entries()) {
      $('progress-label').textContent = `업로드 중… (${fi + 1}/${files.length}) ${file.name}`;
      const reg = await api('POST', `${base}/files`, {
        token: session.token,
        json: { name: file.name, size: file.size, contentType: file.type || 'application/octet-stream' },
      });
      const fileUrl = `${base}/files/${reg.fileId}`;

      if (!reg.multipart) {
        const key = `${fi}`;
        await uploadWithRetry(`${fileUrl}/content`, file, session.token, (loaded) => {
          inflight.set(key, loaded);
          updateProgress();
        });
        inflight.delete(key);
        doneBytes += file.size;
        await api('POST', `${fileUrl}/complete`, { token: session.token, json: {} });
      } else {
        const partCount = Math.ceil(file.size / reg.partSize);
        const etags = new Array(partCount);
        let nextPart = 0;
        const worker = async () => {
          for (;;) {
            const i = nextPart++;
            if (i >= partCount) return;
            const blob = file.slice(i * reg.partSize, Math.min(file.size, (i + 1) * reg.partSize));
            const key = `${fi}:${i}`;
            const result = await uploadWithRetry(
              `${fileUrl}/parts/${i + 1}`, blob, session.token,
              (loaded) => { inflight.set(key, loaded); updateProgress(); },
            );
            inflight.delete(key);
            doneBytes += blob.size;
            etags[i] = result.etag;
            updateProgress();
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(PART_CONCURRENCY, partCount) }, worker),
        );
        await api('POST', `${fileUrl}/complete`, {
          token: session.token,
          json: { parts: etags.map((etag, i) => ({ partNumber: i + 1, etag })) },
        });
      }
      updateProgress();
    }

    const act = await api('POST', `${base}/activate`, { token: session.token, json: {} });
    $('send-progress').hidden = true;
    $('send-done').hidden = false;
    $('share-code').textContent = session.code;
    startCountdown($('send-expiry'), act.expiresAt, '');
    loadUsage();
  } catch (err) {
    // 실패 시 세션을 정리해 5개 슬롯을 돌려놓는다
    if (currentShare) {
      fetch(`/api/sessions/${currentShare.code}`, {
        method: 'DELETE',
        headers: { 'x-upload-token': currentShare.token },
      }).catch(() => {});
      currentShare = null;
    }
    $('send-progress').hidden = true;
    $('send-pick').hidden = false;
    showToast(err.message);
    loadUsage();
  }
}

sendBtn.addEventListener('click', startUpload);

$('copy-btn').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('share-code').textContent);
    $('copy-btn').textContent = '복사됐어요!';
    setTimeout(() => { $('copy-btn').textContent = '코드 복사'; }, 1500);
  } catch {
    showToast('클립보드 복사에 실패했어요.');
  }
});

$('delete-btn').addEventListener('click', async () => {
  if (!currentShare) return;
  try {
    await api('DELETE', `/api/sessions/${currentShare.code}`, { token: currentShare.token });
  } catch { /* 이미 만료된 경우도 초기 화면으로 */ }
  resetSendPanel();
});

$('new-btn').addEventListener('click', resetSendPanel);

function resetSendPanel() {
  currentShare = null;
  selectedFiles = [];
  renderFileList();
  $('send-done').hidden = true;
  $('send-pick').hidden = false;
  loadUsage();
}

// ── 받기 ────────────────────────────────────────────────
const codeInput = $('code-input');
codeInput.addEventListener('input', () => {
  codeInput.value = codeInput.value.replace(/\D/g, '').slice(0, 6);
});
codeInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('receive-btn').click();
});

$('receive-btn').addEventListener('click', async () => {
  const code = codeInput.value;
  if (!/^\d{6}$/.test(code)) {
    showToast('6자리 숫자 코드를 입력해 주세요.');
    return;
  }
  hideToast();
  try {
    const data = await api('GET', `/api/sessions/${code}`);
    const ul = $('download-list');
    ul.innerHTML = '';
    for (const f of data.files) {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = f.name;
      const size = document.createElement('span');
      size.className = 'size';
      size.textContent = formatBytes(f.size);
      const link = document.createElement('a');
      link.href = `/api/sessions/${code}/files/${f.id}`;
      link.textContent = '다운로드';
      link.setAttribute('download', f.name);
      li.append(name, size, link);
      ul.append(li);
    }
    startCountdown($('receive-expiry'), data.expiresAt, '');
    $('receive-form').hidden = true;
    $('receive-result').hidden = false;
  } catch (err) {
    showToast(err.message);
  }
});

$('receive-back').addEventListener('click', () => {
  $('receive-result').hidden = true;
  $('receive-form').hidden = false;
  codeInput.value = '';
  codeInput.focus();
});
