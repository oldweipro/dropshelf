let currentPath = '/';
let currentFiles = [];
let selectedItem = null;
let flashTimer = null;
let uploadResetTimer = null;
let remotePollTimer = null;
let remoteTaskBootstrapDone = false;
const completedRemoteTasks = new Set();
const fileIndexByPath = new Map();
const rowElementsByPath = new Map();
let appliedPendingPath = '';
const CURRENT_PATH_STORAGE_KEY = 'fileio.currentPath';
const TEXT_PREVIEW_LIMIT = 200000;
const dateFormatter = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
});

const uploadState = {
    queue: [],
    activeCount: 0,
    totalFiles: 0,
    totalBytes: 0,
    completedBytes: 0,
    successCount: 0,
    failedCount: 0,
    failedFiles: [],
    activeBytesByTask: new Map(),
    startedAt: 0,
    summaryShown: false,
    concurrency: Math.min(6, Math.max(2, Math.ceil((navigator.hardwareConcurrency || 4) / 2)))
};

const uiState = {
    listBusy: false,
    busyMessage: '',
    pendingPath: '',
    showOverlay: true
};

const previewState = {
    path: '',
    kind: '',
    requestId: 0
};

let remoteTasks = [];

document.addEventListener('DOMContentLoaded', () => {
    currentPath = getInitialCurrentPath();
    bindDialogShortcuts();
    bindFileListEvents();
    resetPreviewDialog();
    initializeApp();
});

async function initializeApp() {
    loadServerInfo();
    loadRemoteTasks();

    const loaded = await refreshCurrentPath();
    if (loaded || currentPath === '/') {
        return;
    }

    const failedPath = currentPath;
    currentPath = '/';
    const fallbackLoaded = await refreshCurrentPath();
    if (fallbackLoaded) {
        showFlash(`上次目录 ${failedPath} 不存在，已返回根目录。`, 'info', 3600);
    }
}

function bindDialogShortcuts() {
    const folderName = document.getElementById('folderName');
    const remoteUrl = document.getElementById('remoteUrl');
    const remoteName = document.getElementById('remoteName');

    folderName.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            mkdir();
        }
    });

    remoteUrl.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            startRemoteDownload();
        }
    });

    remoteName.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            startRemoteDownload();
        }
    });

    document.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') {
            return;
        }

        ['configDialog', 'remoteDownloadDialog', 'mkdirDialog', 'previewDialog'].forEach((dialogId) => {
            const dialog = document.getElementById(dialogId);
            if (!dialog.hidden) {
                closeDialog(dialogId);
            }
        });
    });
}

function bindFileListEvents() {
    const fileList = document.getElementById('fileList');

    fileList.addEventListener('click', (event) => {
        if (uiState.listBusy) {
            return;
        }

        const actionButton = event.target.closest('[data-action]');
        if (actionButton) {
            const row = actionButton.closest('.file-row');
            if (!row) {
                return;
            }

            const path = decodePath(row.dataset.path);
            if (actionButton.dataset.action === 'open') {
                navigateTo(path, path);
                return;
            }

            if (actionButton.dataset.action === 'preview') {
                previewFile(path);
                return;
            }

            if (actionButton.dataset.action === 'download') {
                downloadFile(path);
            }
            return;
        }

        const row = event.target.closest('.file-row');
        if (!row) {
            return;
        }

        selectItem(decodePath(row.dataset.path));
    });

    fileList.addEventListener('dblclick', (event) => {
        if (uiState.listBusy || event.target.closest('[data-action]')) {
            return;
        }

        const row = event.target.closest('.file-row');
        if (!row) {
            return;
        }

        const path = decodePath(row.dataset.path);
        if (row.dataset.dir === 'true') {
            navigateTo(path, path);
            return;
        }

        downloadFile(path);
    });
}

function showFlash(message, kind = 'info', duration = 4000) {
    const flash = document.getElementById('flash');
    flash.hidden = false;
    flash.textContent = message;
    flash.className = `toast ${kind}`;

    if (flashTimer) {
        window.clearTimeout(flashTimer);
    }
    flashTimer = window.setTimeout(() => {
        flash.hidden = true;
    }, duration);
}

function normalizeClientPath(rawPath) {
    const cleaned = String(rawPath || '').trim().replaceAll('\\', '/');
    if (!cleaned) {
        return '/';
    }

    const segments = [];
    const parts = (cleaned.startsWith('/') ? cleaned : `/${cleaned}`).split('/');
    parts.forEach((part) => {
        if (!part || part === '.') {
            return;
        }
        if (part === '..') {
            segments.pop();
            return;
        }
        segments.push(part);
    });

    return segments.length ? `/${segments.join('/')}` : '/';
}

function getInitialCurrentPath() {
    const params = new URLSearchParams(window.location.search);
    const pathFromQuery = params.get('path');
    if (pathFromQuery) {
        return normalizeClientPath(pathFromQuery);
    }
    return readSavedCurrentPath();
}

function readSavedCurrentPath() {
    try {
        return normalizeClientPath(window.localStorage.getItem(CURRENT_PATH_STORAGE_KEY));
    } catch (err) {
        return '/';
    }
}

function persistCurrentPath() {
    try {
        window.localStorage.setItem(CURRENT_PATH_STORAGE_KEY, currentPath);
    } catch (err) {
        // ignore storage failures and continue updating the URL
    }

    const url = new URL(window.location.href);
    if (currentPath === '/') {
        url.searchParams.delete('path');
    } else {
        url.searchParams.set('path', currentPath);
    }
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
}

function nextFrame() {
    return new Promise((resolve) => {
        requestAnimationFrame(() => resolve());
    });
}

async function runListAction(message, pendingPath, task, options = {}) {
    if (uiState.listBusy) {
        return;
    }

    uiState.listBusy = true;
    uiState.busyMessage = message;
    uiState.pendingPath = pendingPath || '';
    uiState.showOverlay = options.overlay !== false;
    renderBusyState();

    if (options.beforeFrame !== false) {
        await nextFrame();
    }

    try {
        return await task();
    } finally {
        uiState.listBusy = false;
        uiState.busyMessage = '';
        uiState.pendingPath = '';
        uiState.showOverlay = true;
        renderBreadcrumb();
        renderSelection();
        renderBusyState();
    }
}

async function loadServerInfo() {
    try {
        const response = await fetch('/api/server-info');
        const result = await response.json();

        if (result.code !== 0) {
            showFlash(`读取服务信息失败：${result.message}`, 'error');
            return;
        }

        renderServerInfo(result.data);
    } catch (err) {
        showFlash(`读取服务信息失败：${err.message}`, 'error');
    }
}

function renderServerInfo(info) {
    document.getElementById('heroVersion').textContent = info.version || 'v1.0.0';
    document.getElementById('listenAddrValue').textContent = info.listen || '-';
    document.getElementById('baseDirValue').textContent = info.baseDir || '-';
    document.getElementById('configPathValue').textContent = info.configPath || '未找到，使用默认配置';
    document.getElementById('appVersionValue').textContent = info.version || 'v1.0.0';

    const serverLinks = document.getElementById('serverLinks');
    const urls = Array.isArray(info.urls) ? info.urls : [];
    if (urls.length === 0) {
        serverLinks.innerHTML = '<div class="muted">没有可用的访问地址。</div>';
        return;
    }

    serverLinks.innerHTML = urls.map((url) => {
        const label = url.includes('localhost') || url.includes('127.0.0.1') ? '本机' : '局域网';
        return `
            <div class="address-item">
                <span class="address-label">${label}</span>
                <a class="address-link" href="${url}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a>
                <button class="button button-ghost" type="button" onclick="copyAddress('${url}')">复制</button>
            </div>
        `;
    }).join('');
}

async function copyAddress(url) {
    try {
        await navigator.clipboard.writeText(url);
        showFlash('地址已复制，可以直接发给另一台电脑。', 'success', 2600);
    } catch (err) {
        window.prompt('请手动复制下面的地址', url);
    }
}

async function refreshCurrentPath() {
    return runListAction('正在加载目录...', currentPath, loadCurrentPath, { overlay: true });
}

async function loadCurrentPath() {
    try {
        const response = await fetch(`/api/files?path=${encodeURIComponent(currentPath)}`);
        const result = await response.json();

        if (result.code !== 0) {
            showFlash(`加载目录失败：${result.message}`, 'error');
            return false;
        }

        currentFiles = Array.isArray(result.data) ? result.data : [];
        currentPath = normalizeClientPath(currentPath);
        persistCurrentPath();
        renderBreadcrumb();
        renderFiles(currentFiles);
        renderSelection();
        renderBusyState();
        return true;
    } catch (err) {
        showFlash(`加载目录失败：${err.message}`, 'error');
        return false;
    }
}

function renderBreadcrumb() {
    const breadcrumb = document.getElementById('breadcrumb');
    const parts = currentPath.split('/').filter(Boolean);

    if (parts.length === 0) {
        breadcrumb.innerHTML = '<span class="breadcrumb-current">/</span>';
    } else {
        let path = '';
        breadcrumb.innerHTML = parts.map((part, index) => {
            path += `/${part}`;
            const encoded = encodeURIComponent(path);
            const separator = index === 0 ? '' : '<span class="breadcrumb-separator">/</span>';
            if (index === parts.length - 1) {
                return `${separator}<span class="breadcrumb-current">${escapeHtml(part)}</span>`;
            }
            return `${separator}<button class="button button-ghost" type="button" onclick="navigateFromEncoded('${encoded}')">${escapeHtml(part)}</button>`;
        }).join('');
    }

    document.getElementById('rootButton').disabled = uiState.listBusy;
    document.getElementById('backButton').disabled = uiState.listBusy || currentPath === '/';
    document.getElementById('refreshButton').disabled = uiState.listBusy;
}

function renderFiles(files) {
    const fileList = document.getElementById('fileList');
    const emptyState = document.getElementById('emptyState');
    const directoryCount = files.filter((file) => file.isDir).length;
    const plainFileCount = files.length - directoryCount;

    fileIndexByPath.clear();
    rowElementsByPath.clear();
    files.forEach((file) => {
        fileIndexByPath.set(file.path, file);
    });

    if (selectedItem && !fileIndexByPath.has(selectedItem.path)) {
        selectedItem = null;
    }

    document.getElementById('fileCount').textContent = `共 ${files.length} 项，${directoryCount} 个文件夹，${plainFileCount} 个文件`;

    if (!files.length) {
        fileList.innerHTML = '';
        emptyState.hidden = false;
        fileList.classList.toggle('is-busy', uiState.listBusy);
        return;
    }

    emptyState.hidden = true;
    fileList.innerHTML = files.map((file) => {
        const encodedPath = encodeURIComponent(file.path);
        const selectedClass = selectedItem && selectedItem.path === file.path ? 'selected' : '';
        const pendingClass = uiState.pendingPath === file.path ? 'pending' : '';
        const typeLabel = getFileTypeLabel(file);
        const visual = getFileVisual(file);
        const preview = getPreviewDescriptor(file);

        return `
            <div class="file-row ${selectedClass} ${pendingClass}"
                 data-path="${encodedPath}"
                 data-dir="${file.isDir}">
                <div class="file-name-wrap">
                    <span class="file-icon ${visual.className}">${visual.svg}</span>
                    <div class="name">${escapeHtml(file.name)}</div>
                </div>
                <div class="muted">${escapeHtml(typeLabel)}</div>
                <div class="muted">${file.isDir ? '--' : formatSize(file.size)}</div>
                <div class="muted">${formatDate(getFileTime(file))}</div>
                <div class="file-actions">
                    ${file.isDir
                        ? '<button class="button button-ghost button-small" type="button" data-action="open">打开</button>'
                        : `${preview ? '<button class="button button-ghost button-small" type="button" data-action="preview">预览</button>' : ''}<button class="button button-secondary button-small" type="button" data-action="download">下载</button>`
                    }
                </div>
            </div>
        `;
    }).join('');

    Array.from(fileList.children).forEach((row) => {
        rowElementsByPath.set(decodePath(row.dataset.path), row);
    });
    fileList.classList.toggle('is-busy', uiState.listBusy);
}

function renderSelection() {
    const summary = document.getElementById('selectionSummary');
    const busyText = document.getElementById('listBusyText');

    if (!selectedItem) {
        summary.textContent = '未选择任何项目，可单击选中，双击文件夹进入。';
    } else {
        summary.textContent = selectedItem.isDir
            ? `已选中文件夹：${selectedItem.name}`
            : `已选中文件：${selectedItem.name}`;
    }

    updateSelectionButtons();

    busyText.hidden = !uiState.listBusy;
    busyText.textContent = uiState.busyMessage || '正在加载...';
}

function renderBusyState() {
    const overlay = document.getElementById('fileCardOverlay');
    const overlayText = document.getElementById('fileCardOverlayText');
    overlay.hidden = !(uiState.listBusy && uiState.showOverlay);
    overlayText.textContent = uiState.busyMessage || '正在加载...';

    const busyText = document.getElementById('listBusyText');
    busyText.hidden = !uiState.listBusy;
    busyText.textContent = uiState.busyMessage || '正在加载...';

    updateSelectionButtons();
    document.getElementById('fileList').classList.toggle('is-busy', uiState.listBusy);
    syncPendingRow();

    document.getElementById('rootButton').disabled = uiState.listBusy;
    document.getElementById('backButton').disabled = uiState.listBusy || currentPath === '/';
    document.getElementById('refreshButton').disabled = uiState.listBusy;
}

function updateSelectionButtons() {
    const downloadButton = document.getElementById('downloadButton');
    const deleteButton = document.getElementById('deleteButton');
    const canDownload = !!selectedItem && !selectedItem.isDir;
    const canDelete = !!selectedItem;

    setSelectionButtonState(downloadButton, canDownload, uiState.listBusy || !canDownload);
    setSelectionButtonState(deleteButton, canDelete, uiState.listBusy || !canDelete);
}

function setSelectionButtonState(button, visible, disabled) {
    button.classList.toggle('selection-button-hidden', !visible);
    button.disabled = disabled;
    button.setAttribute('aria-hidden', visible ? 'false' : 'true');
    button.tabIndex = visible ? 0 : -1;
}

function getFileByPath(path) {
    return fileIndexByPath.get(path) || null;
}

function selectItem(path) {
    const file = getFileByPath(path);
    if (!file) {
        return;
    }

    const previousPath = selectedItem ? selectedItem.path : '';
    if (previousPath === file.path) {
        return;
    }

    selectedItem = { path: file.path, isDir: file.isDir, name: file.name };
    syncSelectedRow(previousPath, file.path);
    renderSelection();
}

function syncSelectedRow(previousPath = '', nextPath = selectedItem ? selectedItem.path : '') {
    if (previousPath && rowElementsByPath.has(previousPath)) {
        rowElementsByPath.get(previousPath).classList.remove('selected');
    }
    if (nextPath && rowElementsByPath.has(nextPath)) {
        rowElementsByPath.get(nextPath).classList.add('selected');
    }
}

function syncPendingRow() {
    if (appliedPendingPath && rowElementsByPath.has(appliedPendingPath)) {
        rowElementsByPath.get(appliedPendingPath).classList.remove('pending');
    }

    if (uiState.pendingPath && rowElementsByPath.has(uiState.pendingPath)) {
        rowElementsByPath.get(uiState.pendingPath).classList.add('pending');
    }

    appliedPendingPath = uiState.pendingPath || '';
}

function decodePath(encodedPath) {
    return decodeURIComponent(encodedPath || '');
}

function selectItemFromEncoded(encodedPath) {
    if (uiState.listBusy) {
        return;
    }
    selectItem(decodePath(encodedPath));
}

function openItemFromEncoded(encodedPath, isDir) {
    const path = decodePath(encodedPath);
    if (isDir) {
        navigateTo(path, path);
        return;
    }
    downloadFile(path);
}

function navigateFromEncoded(encodedPath) {
    navigateTo(decodePath(encodedPath));
}

function openFolderFromEncoded(encodedPath) {
    const path = decodePath(encodedPath);
    navigateTo(path, path);
}

function downloadFileFromEncoded(encodedPath) {
    downloadFile(decodePath(encodedPath));
}

function navigateTo(path, pendingPath = '') {
    if (uiState.listBusy) {
        return;
    }

    currentPath = normalizeClientPath(path || '/');
    selectedItem = null;
    renderBreadcrumb();
    renderSelection();
    renderBusyState();
    runListAction('正在进入目录...', pendingPath, loadCurrentPath, { overlay: true });
}

function goBack() {
    if (uiState.listBusy || currentPath === '/') {
        return;
    }

    const parent = currentPath.substring(0, currentPath.lastIndexOf('/')) || '/';
    navigateTo(parent);
}

function getFileExtension(fileName) {
    const index = String(fileName || '').lastIndexOf('.');
    return index >= 0 ? fileName.slice(index + 1).toLowerCase() : '';
}

function getFileTypeLabel(file) {
    if (file.isDir) {
        return '文件夹';
    }

    const ext = getFileExtension(file.name).toUpperCase();
    return ext || 'FILE';
}

function getFileVisual(file) {
    const kind = getFileKind(file);
    return {
        className: `file-icon-${kind}`,
        svg: getFileIconSvg(kind)
    };
}

function getFileKind(file) {
    if (file.isDir) {
        return 'folder';
    }

    const ext = getFileExtension(file.name);

    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'tif', 'tiff'].includes(ext)) {
        return 'image';
    }
    if (['mp4', 'avi', 'mov', 'mkv', 'wmv', 'webm'].includes(ext)) {
        return 'video';
    }
    if (['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a'].includes(ext)) {
        return 'audio';
    }
    if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'].includes(ext)) {
        return 'archive';
    }
    if (['go', 'js', 'ts', 'tsx', 'jsx', 'java', 'py', 'c', 'cpp', 'h', 'hpp', 'cs', 'rs', 'php', 'html', 'css', 'json', 'xml', 'yaml', 'yml', 'toml', 'ini', 'sh', 'bat'].includes(ext)) {
        return 'code';
    }
    if (['xls', 'xlsx', 'csv'].includes(ext)) {
        return 'sheet';
    }
    if (['pdf', 'doc', 'docx', 'txt', 'md', 'rtf', 'ppt', 'pptx'].includes(ext)) {
        return 'doc';
    }

    return 'file';
}

function getPreviewDescriptor(file) {
    if (!file || file.isDir) {
        return null;
    }

    const ext = getFileExtension(file.name);
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'tif', 'tiff', 'avif', 'ico'].includes(ext)) {
        return { kind: 'image', label: '图片' };
    }
    if (['mp4', 'webm', 'mov', 'm4v', 'ogv'].includes(ext)) {
        return { kind: 'video', label: '视频' };
    }
    if (['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a'].includes(ext)) {
        return { kind: 'audio', label: '音频' };
    }
    if (['pdf'].includes(ext)) {
        return { kind: 'pdf', label: 'PDF' };
    }
    if ([
        'txt', 'md', 'log', 'json', 'jsonl', 'csv', 'tsv', 'xml', 'html', 'htm', 'css', 'js', 'ts', 'jsx',
        'tsx', 'yaml', 'yml', 'toml', 'ini', 'conf', 'go', 'py', 'java', 'c', 'cpp', 'h', 'hpp', 'rs',
        'sh', 'bat', 'ps1', 'sql'
    ].includes(ext)) {
        return { kind: 'text', label: '文本' };
    }

    return null;
}

function getFileTime(file) {
    return file?.time || file?.createdTime || file?.modTime || '';
}

function getFileIconSvg(kind) {
    switch (kind) {
        case 'folder':
            return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2h8.5A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5z"></path></svg>';
        case 'image':
            return '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"></rect><circle cx="8.5" cy="10" r="1.5"></circle><path d="M21 15l-4.5-4.5L8 19"></path></svg>';
        case 'video':
            return '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="13" height="14" rx="2"></rect><path d="M16 10l5-3v10l-5-3z"></path></svg>';
        case 'audio':
            return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18V7l10-2v11"></path><circle cx="6" cy="18" r="3"></circle><circle cx="16" cy="16" r="3"></circle></svg>';
        case 'archive':
            return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4h10l1 2v12a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V6z"></path><path d="M9 4v6h6V4"></path><path d="M12 10v6"></path></svg>';
        case 'code':
            return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18l-6-6 6-6"></path><path d="M15 6l6 6-6 6"></path></svg>';
        case 'sheet':
            return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h7l5 5v13H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"></path><path d="M14 3v6h6"></path><path d="M8 11h8"></path><path d="M8 15h8"></path></svg>';
        case 'doc':
            return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h7l5 5v13H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"></path><path d="M14 3v6h6"></path><path d="M9 13h6"></path><path d="M9 17h6"></path></svg>';
        default:
            return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h7l5 5v13H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"></path><path d="M14 3v6h6"></path></svg>';
    }
}

function formatSize(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) {
        return '0 B';
    }

    const base = 1024;
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(base)), units.length - 1);
    const value = bytes / Math.pow(base, exponent);
    return `${parseFloat(value.toFixed(2))} ${units[exponent]}`;
}

function formatSpeed(bytesPerSecond) {
    return `${formatSize(bytesPerSecond)}/s`;
}

function formatDate(value) {
    if (!value) {
        return '--';
    }

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        return '--';
    }

    return dateFormatter.format(date);
}

function formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 1) {
        return '不到 1 秒';
    }

    const totalSeconds = Math.ceil(seconds);
    const minutes = Math.floor(totalSeconds / 60);
    const remainSeconds = totalSeconds % 60;

    if (minutes <= 0) {
        return `${remainSeconds} 秒`;
    }
    return `${minutes} 分 ${remainSeconds} 秒`;
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text ?? '';
    return div.innerHTML;
}

function showUpload() {
    const input = document.getElementById('fileInput');
    input.value = '';
    input.click();
}

function showFolderUpload() {
    const input = document.getElementById('folderInput');
    input.value = '';
    input.click();
}

function resetUploadState() {
    uploadState.queue = [];
    uploadState.activeCount = 0;
    uploadState.totalFiles = 0;
    uploadState.totalBytes = 0;
    uploadState.completedBytes = 0;
    uploadState.successCount = 0;
    uploadState.failedCount = 0;
    uploadState.failedFiles = [];
    uploadState.activeBytesByTask = new Map();
    uploadState.startedAt = 0;
    uploadState.summaryShown = false;
}

function queueUpload(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) {
        return;
    }

    if (uploadResetTimer) {
        window.clearTimeout(uploadResetTimer);
        uploadResetTimer = null;
    }

    const isIdle =
        uploadState.activeCount === 0 &&
        uploadState.queue.length === 0 &&
        uploadState.totalFiles === uploadState.successCount + uploadState.failedCount;

    if (isIdle) {
        resetUploadState();
    }

    if (!uploadState.startedAt) {
        uploadState.startedAt = performance.now();
    }

    const basePath = currentPath;
    const tasks = files.map((file, index) => ({
        id: `${Date.now()}-${index}-${Math.random().toString(16).slice(2)}`,
        file,
        size: file.size || 0,
        basePath,
        relativePath: (file.webkitRelativePath && file.webkitRelativePath.trim()) || file.name
    })).sort((a, b) => b.size - a.size);

    uploadState.queue.push(...tasks);
    uploadState.totalFiles += tasks.length;
    uploadState.totalBytes += tasks.reduce((sum, task) => sum + task.size, 0);

    renderTransfers();
    drainUploadQueue();
}

function drainUploadQueue() {
    while (uploadState.activeCount < uploadState.concurrency && uploadState.queue.length > 0) {
        const task = uploadState.queue.shift();
        uploadState.activeCount += 1;
        uploadSingleTask(task);
    }

    renderTransfers();
}

async function uploadSingleTask(task) {
    try {
        await sendRawUpload(task);
        uploadState.completedBytes += task.size;
        uploadState.successCount += 1;
    } catch (err) {
        uploadState.failedCount += 1;
        uploadState.failedFiles.push(task.relativePath);
    } finally {
        uploadState.activeBytesByTask.delete(task.id);
        uploadState.activeCount -= 1;
        renderTransfers();

        if (uploadState.queue.length > 0) {
            drainUploadQueue();
            return;
        }

        if (uploadState.activeCount === 0) {
            finishUploadBatch();
        }
    }
}

function sendRawUpload(task) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        const url = `/api/upload/raw?path=${encodeURIComponent(task.basePath)}&name=${encodeURIComponent(task.relativePath)}`;

        xhr.open('PUT', url, true);
        xhr.setRequestHeader('Content-Type', task.file.type || 'application/octet-stream');
        xhr.upload.onprogress = (event) => {
            if (!event.lengthComputable) {
                return;
            }
            const previous = uploadState.activeBytesByTask.get(task.id) || 0;
            uploadState.activeBytesByTask.set(task.id, Math.max(previous, event.loaded));
            renderTransfers();
        };

        xhr.onload = () => {
            if (xhr.status < 200 || xhr.status >= 300) {
                reject(new Error(`HTTP ${xhr.status}`));
                return;
            }

            try {
                const result = JSON.parse(xhr.responseText || '{}');
                if (result.code !== 0) {
                    reject(new Error(result.message || '上传失败'));
                    return;
                }
                uploadState.activeBytesByTask.set(task.id, task.size);
                renderTransfers();
                resolve(result.data);
            } catch (err) {
                reject(new Error('服务端返回了无效响应'));
            }
        };

        xhr.onerror = () => reject(new Error('网络异常'));
        xhr.onabort = () => reject(new Error('上传中断'));
        xhr.send(task.file);
    });
}

async function finishUploadBatch() {
    if (uploadState.summaryShown) {
        return;
    }
    uploadState.summaryShown = true;

    await refreshCurrentPath();
    renderTransfers();

    const elapsedSeconds = Math.max((performance.now() - uploadState.startedAt) / 1000, 0.1);
    const averageSpeed = uploadState.completedBytes / elapsedSeconds;

    if (uploadState.failedCount > 0) {
        const preview = uploadState.failedFiles.slice(0, 3).join('、');
        const suffix = uploadState.failedFiles.length > 3 ? ' 等文件' : '';
        showFlash(`上传完成：成功 ${uploadState.successCount} 个，失败 ${uploadState.failedCount} 个。${preview ? `失败项：${preview}${suffix}` : ''}`, 'error', 5500);
    } else {
        showFlash(`上传完成：共 ${uploadState.successCount} 个文件，平均速度 ${formatSpeed(averageSpeed)}。`, 'success', 4500);
    }

    uploadResetTimer = window.setTimeout(() => {
        resetUploadState();
        renderTransfers();
    }, 5000);
}

function renderTransfers() {
    renderUploadPanel();
    renderRemotePanel();

    const transferCard = document.getElementById('transferCard');
    const hasUpload = uploadState.totalFiles > 0;
    const hasRemote = remoteTasks.length > 0;
    transferCard.hidden = !hasUpload && !hasRemote;
}

function renderUploadPanel() {
    const uploadPanel = document.getElementById('uploadPanel');
    if (uploadState.totalFiles === 0) {
        uploadPanel.hidden = true;
        return;
    }

    uploadPanel.hidden = false;

    const activeBytes = Array.from(uploadState.activeBytesByTask.values()).reduce((sum, value) => sum + value, 0);
    const transferredBytes = uploadState.completedBytes + activeBytes;
    const percent = uploadState.totalBytes > 0 ? Math.min(100, (transferredBytes / uploadState.totalBytes) * 100) : 100;
    const remainingBytes = Math.max(uploadState.totalBytes - transferredBytes, 0);
    const elapsedSeconds = Math.max((performance.now() - uploadState.startedAt) / 1000, 0.1);
    const speed = transferredBytes / elapsedSeconds;
    const etaSeconds = speed > 0 ? remainingBytes / speed : 0;

    document.getElementById('uploadTitle').textContent =
        uploadState.activeCount > 0 ? `正在上传 ${uploadState.activeCount} 个任务` : '上传任务已结束';
    document.getElementById('uploadMeta').textContent =
        `总计 ${uploadState.totalFiles} 个文件，成功 ${uploadState.successCount} 个，失败 ${uploadState.failedCount} 个，等待 ${uploadState.queue.length} 个。`;
    document.getElementById('uploadPercent').textContent = `${percent.toFixed(1)}%`;
    document.getElementById('uploadSpeed').textContent = formatSpeed(speed);
    document.getElementById('uploadRemaining').textContent = `剩余 ${formatSize(remainingBytes)}`;
    document.getElementById('uploadEta').textContent = remainingBytes === 0 ? '预计 完成' : `预计 ${formatDuration(etaSeconds)}`;
    document.getElementById('uploadHint').textContent =
        `高速模式：${uploadState.concurrency} 路并发直传，优先保证传输速度与稳定性。`;

    const progressFill = document.getElementById('progressFill');
    progressFill.classList.remove('indeterminate');
    progressFill.style.width = `${percent}%`;

    const badge = document.getElementById('uploadStatusBadge');
    if (uploadState.activeCount > 0 || uploadState.queue.length > 0) {
        setBadgeState(badge, 'warning', '传输中');
    } else if (uploadState.failedCount > 0) {
        setBadgeState(badge, 'error', '部分失败');
    } else {
        setBadgeState(badge, 'success', '已完成');
    }

    const failureNote = document.getElementById('uploadFailures');
    if (uploadState.failedFiles.length > 0) {
        failureNote.hidden = false;
        failureNote.textContent = `失败文件：${uploadState.failedFiles.slice(-3).join('、')}`;
    } else {
        failureNote.hidden = true;
        failureNote.textContent = '';
    }
}

async function loadRemoteTasks() {
    try {
        const response = await fetch('/api/remote-download');
        const result = await response.json();

        if (result.code !== 0) {
            return;
        }

        const nextTasks = Array.isArray(result.data) ? result.data : [];

        if (!remoteTaskBootstrapDone) {
            nextTasks.forEach((task) => {
                if (task.status === 'completed' || task.status === 'failed') {
                    completedRemoteTasks.add(task.id);
                }
            });
            remoteTaskBootstrapDone = true;
        } else {
            nextTasks.forEach((task) => {
                const finished = task.status === 'completed' || task.status === 'failed';
                if (!finished || completedRemoteTasks.has(task.id)) {
                    return;
                }

                completedRemoteTasks.add(task.id);
                if (task.status === 'completed') {
                    showFlash(`远程下载完成：${task.name}`, 'success', 4200);
                    if (task.path === currentPath) {
                        refreshCurrentPath();
                    }
                } else {
                    showFlash(`远程下载失败：${task.name || task.url}，${task.error || '未知错误'}`, 'error', 5200);
                }
            });
        }

        remoteTasks = nextTasks;
        renderTransfers();
        scheduleRemotePolling();
    } catch (err) {
        scheduleRemotePolling();
    }
}

function scheduleRemotePolling() {
    if (remotePollTimer) {
        window.clearTimeout(remotePollTimer);
        remotePollTimer = null;
    }

    const hasActiveTask = remoteTasks.some((task) => task.status === 'queued' || task.status === 'downloading');
    if (!hasActiveTask) {
        return;
    }

    remotePollTimer = window.setTimeout(() => {
        loadRemoteTasks();
    }, 1200);
}

function renderRemotePanel() {
    const remotePanel = document.getElementById('remotePanel');
    if (!remoteTasks.length) {
        remotePanel.hidden = true;
        return;
    }

    remotePanel.hidden = false;

    const activeCount = remoteTasks.filter((task) => task.status === 'queued' || task.status === 'downloading').length;
    const badge = document.getElementById('remoteStatusBadge');
    if (activeCount > 0) {
        setBadgeState(badge, 'warning', `${activeCount} 个进行中`);
    } else {
        setBadgeState(badge, 'success', '全部完成');
    }

    const taskList = document.getElementById('remoteTaskList');
    taskList.innerHTML = remoteTasks.slice(0, 8).map((task) => {
        const progressKnown = task.totalBytes > 0;
        const percent = progressKnown ? Math.min(100, (task.bytesReceived / task.totalBytes) * 100) : 0;
        const status = getTaskStatus(task.status);
        const progressClass = progressKnown ? 'progress-fill' : `progress-fill ${task.status === 'downloading' ? 'indeterminate' : ''}`;
        const progressStyle = progressKnown ? `style="width:${percent}%"` : '';
        const errorLine = task.error ? `<div class="task-meta">错误：${escapeHtml(task.error)}</div>` : '';

        return `
            <div class="task-item">
                <div class="task-header">
                    <div>
                        <div class="task-name">${escapeHtml(task.name)}</div>
                        <div class="task-url">${escapeHtml(task.url)}</div>
                    </div>
                    <span class="status-badge ${status.className}">${status.label}</span>
                </div>
                <div class="task-meta">保存位置：${escapeHtml(task.savedPath)}</div>
                <div class="progress">
                    <div class="${progressClass}" ${progressStyle}></div>
                </div>
                <div class="task-meta">
                    ${progressKnown
                        ? `${formatSize(task.bytesReceived)} / ${formatSize(task.totalBytes)}`
                        : `${formatSize(task.bytesReceived)} / 大小未知`}
                </div>
                ${errorLine}
            </div>
        `;
    }).join('');
}

function getTaskStatus(status) {
    switch (status) {
        case 'queued':
            return { label: '排队中', className: 'warning' };
        case 'downloading':
            return { label: '下载中', className: 'warning' };
        case 'completed':
            return { label: '已完成', className: 'success' };
        case 'failed':
            return { label: '失败', className: 'error' };
        default:
            return { label: status || '未知', className: '' };
    }
}

function setBadgeState(element, kind, label) {
    element.className = `status-badge ${kind || ''}`.trim();
    element.textContent = label;
}

function showMkdirModal() {
    document.getElementById('folderName').value = '';
    openDialog('mkdirDialog');
    document.getElementById('folderName').focus();
}

function showRemoteDownloadModal() {
    document.getElementById('remoteUrl').value = '';
    document.getElementById('remoteName').value = '';
    openDialog('remoteDownloadDialog');
    document.getElementById('remoteUrl').focus();
}

function showConfigModal() {
    openDialog('configDialog');
}

function openDialog(id) {
    document.getElementById(id).hidden = false;
}

function closeDialog(id) {
    document.getElementById(id).hidden = true;
    if (id === 'previewDialog') {
        resetPreviewDialog();
    }
}

function handleBackdropClick(event, id) {
    if (event.target.id === id) {
        closeDialog(id);
    }
}

async function previewFile(path) {
    const file = getFileByPath(path);
    const preview = getPreviewDescriptor(file);
    if (!file || !preview) {
        showFlash('该文件类型暂不支持预览。', 'info', 2600);
        return;
    }

    const requestId = ++previewState.requestId;
    previewState.path = file.path;
    previewState.kind = preview.kind;

    document.getElementById('previewTitle').textContent = file.name;
    document.getElementById('previewMeta').textContent =
        `${preview.label}预览 · ${formatSize(file.size)} · 时间 ${formatDate(getFileTime(file))}`;
    document.getElementById('previewDownloadButton').disabled = false;
    renderPreviewLoading(`正在加载${preview.label}预览...`);
    openDialog('previewDialog');

    const previewUrl = `/api/preview?path=${encodeURIComponent(file.path)}`;

    try {
        switch (preview.kind) {
            case 'image':
                await renderImagePreview(previewUrl, requestId, file.name);
                break;
            case 'video':
                renderMediaPreview('video', previewUrl, requestId);
                break;
            case 'audio':
                renderMediaPreview('audio', previewUrl, requestId);
                break;
            case 'pdf':
                renderPdfPreview(previewUrl, requestId);
                break;
            case 'text':
                await renderTextPreview(previewUrl, requestId);
                break;
            default:
                throw new Error('暂不支持该类型预览');
        }
    } catch (err) {
        if (!isPreviewRequestCurrent(requestId)) {
            return;
        }
        renderPreviewError(err.message || '预览加载失败');
    }
}

function renderPreviewLoading(message) {
    const previewFrame = document.getElementById('previewFrame');
    previewFrame.className = 'preview-frame';
    previewFrame.innerHTML = `
        <div class="preview-placeholder">
            <div class="overlay-spinner" aria-hidden="true"></div>
            <div>${escapeHtml(message || '正在加载预览...')}</div>
        </div>
    `;
}

function renderPreviewError(message) {
    const previewFrame = document.getElementById('previewFrame');
    previewFrame.className = 'preview-frame';
    previewFrame.innerHTML = `<div class="preview-placeholder">${escapeHtml(message || '预览失败')}</div>`;
}

function renderMediaPreview(tagName, previewUrl, requestId) {
    if (!isPreviewRequestCurrent(requestId)) {
        return;
    }

    const previewFrame = document.getElementById('previewFrame');
    previewFrame.className = 'preview-frame';
    previewFrame.innerHTML = '';

    const media = document.createElement(tagName);
    media.className = tagName === 'video' ? 'preview-video' : 'preview-audio';
    media.controls = true;
    media.preload = 'metadata';
    media.src = previewUrl;
    if (tagName === 'video') {
        media.playsInline = true;
    }
    previewFrame.append(media);
}

function renderPdfPreview(previewUrl, requestId) {
    if (!isPreviewRequestCurrent(requestId)) {
        return;
    }

    const previewFrame = document.getElementById('previewFrame');
    previewFrame.className = 'preview-frame';
    previewFrame.innerHTML = '';

    const iframe = document.createElement('iframe');
    iframe.className = 'preview-pdf';
    iframe.src = previewUrl;
    iframe.title = '文件预览';
    previewFrame.append(iframe);
}

async function renderImagePreview(previewUrl, requestId, alt) {
    const image = await new Promise((resolve, reject) => {
        const img = new Image();
        img.className = 'preview-image';
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('图片加载失败'));
        img.src = previewUrl;
        img.alt = alt || '图片预览';
    });

    if (!isPreviewRequestCurrent(requestId)) {
        return;
    }

    const previewFrame = document.getElementById('previewFrame');
    previewFrame.className = 'preview-frame';
    previewFrame.innerHTML = '';
    previewFrame.append(image);
}

async function renderTextPreview(previewUrl, requestId) {
    const response = await fetch(previewUrl);
    if (!response.ok) {
        throw new Error('文本读取失败');
    }

    const rawText = await response.text();
    if (!isPreviewRequestCurrent(requestId)) {
        return;
    }

    const previewFrame = document.getElementById('previewFrame');
    previewFrame.className = 'preview-frame preview-frame-text';
    previewFrame.innerHTML = '';

    const wrap = document.createElement('div');
    wrap.className = 'preview-text-wrap';

    if (rawText.length > TEXT_PREVIEW_LIMIT) {
        const note = document.createElement('div');
        note.className = 'preview-note';
        note.textContent = `文件内容较长，当前仅显示前 ${formatSize(TEXT_PREVIEW_LIMIT)} 左右的文本。`;
        wrap.append(note);
    }

    const pre = document.createElement('pre');
    pre.className = 'preview-text';
    pre.textContent = rawText.slice(0, TEXT_PREVIEW_LIMIT);
    wrap.append(pre);
    previewFrame.append(wrap);
}

function isPreviewRequestCurrent(requestId) {
    return requestId === previewState.requestId && !document.getElementById('previewDialog').hidden;
}

function resetPreviewDialog() {
    previewState.path = '';
    previewState.kind = '';
    previewState.requestId += 1;
    document.getElementById('previewTitle').textContent = '文件预览';
    document.getElementById('previewMeta').textContent = '支持图片、视频、音频、PDF 和常见文本文件预览。';
    document.getElementById('previewDownloadButton').disabled = true;
    const previewFrame = document.getElementById('previewFrame');
    previewFrame.className = 'preview-frame';
    previewFrame.innerHTML = '<div class="preview-placeholder">请选择一个支持预览的文件。</div>';
}

function downloadPreviewedFile() {
    if (!previewState.path) {
        return;
    }
    downloadFile(previewState.path);
}

async function mkdir() {
    const name = document.getElementById('folderName').value.trim();
    if (!name) {
        showFlash('请输入文件夹名称。', 'error');
        return;
    }

    return runListAction('正在创建文件夹...', currentPath, async () => {
        try {
            const response = await fetch('/api/mkdir', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ path: currentPath, name })
            });
            const result = await response.json();

            if (result.code !== 0) {
                showFlash(`创建失败：${result.message}`, 'error');
                return;
            }

            closeDialog('mkdirDialog');
            showFlash('文件夹已创建。', 'success', 2600);
            await loadCurrentPath();
        } catch (err) {
            showFlash(`创建失败：${err.message}`, 'error');
        }
    }, { overlay: true });
}

async function startRemoteDownload() {
    const url = document.getElementById('remoteUrl').value.trim();
    const name = document.getElementById('remoteName').value.trim();

    if (!url) {
        showFlash('请输入下载地址。', 'error');
        return;
    }

    try {
        const response = await fetch('/api/remote-download', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url, path: currentPath, name })
        });
        const result = await response.json();

        if (result.code !== 0) {
            showFlash(`远程下载启动失败：${result.message}`, 'error');
            return;
        }

        closeDialog('remoteDownloadDialog');
        showFlash('远程下载已开始，服务端正在拉取文件。', 'info', 3200);
        await loadRemoteTasks();
    } catch (err) {
        showFlash(`远程下载启动失败：${err.message}`, 'error');
    }
}

function downloadSelected() {
    if (!selectedItem || uiState.listBusy) {
        return;
    }
    if (selectedItem.isDir) {
        showFlash('当前只支持下载单个文件。', 'error');
        return;
    }
    downloadFile(selectedItem.path);
}

function downloadFile(path) {
    window.location.href = `/api/download?path=${encodeURIComponent(path)}`;
}

async function deleteSelected() {
    if (!selectedItem || uiState.listBusy) {
        return;
    }

    const confirmed = window.confirm(`确定删除 ${selectedItem.name} 吗？此操作不可恢复。`);
    if (!confirmed) {
        return;
    }

    const targetPath = selectedItem.path;
    return runListAction('正在删除项目...', targetPath, async () => {
        try {
            const response = await fetch('/api/delete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ path: targetPath })
            });
            const result = await response.json();

            if (result.code !== 0) {
                showFlash(`删除失败：${result.message}`, 'error');
                return;
            }

            selectedItem = null;
            showFlash('删除成功。', 'success', 2600);
            await loadCurrentPath();
        } catch (err) {
            showFlash(`删除失败：${err.message}`, 'error');
        }
    }, { overlay: true });
}
