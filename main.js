const { app, BrowserWindow, ipcMain, desktopCapturer, Menu, session, shell, dialog } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');
const express = require('express');
const http = require('http');
const https = require('https');
const WebSocket = require('ws');
const forge = require('./node_modules/node-forge');
const signaling = require('./signaling');
const { startTurnRelays, discoverExternalIp, isLocalAddress } = require('./turn-relay');

// 保留硬件加速，榨干 GPU 性能，降低 CPU 负载
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
app.commandLine.appendSwitch('enable-hardware-overlays');
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('log-level', '3');
Menu.setApplicationMenu(null);

let mainWindow;
let pickerWindow = null;
let pendingDisplayCallback = null;
let capturedSources = [];
let autoCaptureMainWindow = false; // 本地录制「无人共享时录制本程序界面」：跳过选择器直接采集主窗口

function closePickerWindow() {
    const win = pickerWindow;
    pickerWindow = null;
    if (win && !win.isDestroyed()) win.close();
}

// Electron 窗口内点「开始共享屏幕」时弹出选择器，可指定某个屏幕或某个软件窗口
// 注意：Electron 的 desktopCapturer 不提供系统音频，需要声音请用 Chrome/Edge 通过 HTTPS 地址加入
app.on('ready', () => {
    session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
        // 本地录制控制台界面：直接采集本程序窗口，不弹选择器
        if (autoCaptureMainWindow) {
            autoCaptureMainWindow = false;
            desktopCapturer.getSources({
                types: ['screen', 'window'],
                thumbnailSize: { width: 0, height: 0 },
                fetchWindowIcons: false
            }).then((sources) => {
                let src = null;
                let targetId = null;
                try {
                    targetId = (mainWindow && !mainWindow.isDestroyed() && mainWindow.getMediaSourceId)
                        ? mainWindow.getMediaSourceId() : null;
                    if (targetId) src = sources.find(s => s.id === targetId) || null;
                } catch (e) { /* ignore */ }
                if (!src) {
                    // 优先找本程序的窗口（按标题匹配），找不到再退到主屏幕，避免选到无关窗口
                    src = sources.find(s => /局域网会议|投屏助手|会议控制台/.test(s.name || '')) ||
                        sources.find(s => s.id.startsWith('screen:')) ||
                        sources[0] || null;
                }
                console.log('[capture-self] picked=' + (src && (src.id + ' / ' + src.name)));
                callback(src ? { video: src } : {});
            }).catch(() => callback({}));
            return;
        }
        desktopCapturer.getSources({
            types: ['screen', 'window'],
            thumbnailSize: { width: 320, height: 180 },
            fetchWindowIcons: false
        }).then((sources) => {
            capturedSources = sources;
            if (pickerWindow && !pickerWindow.isDestroyed()) {
                if (pendingDisplayCallback) pendingDisplayCallback({});
                pendingDisplayCallback = null;
                pickerWindow.close();
            }
            pendingDisplayCallback = callback;
            pickerWindow = new BrowserWindow({
                width: 760,
                height: 580,
                resizable: false,
                title: '选择要共享的屏幕或窗口',
                webPreferences: { nodeIntegration: true, contextIsolation: false }
            });
            pickerWindow.loadFile(path.join(__dirname, 'picker.html'));
            pickerWindow.webContents.on('did-finish-load', () => {
                const items = sources.map(s => ({
                    id: s.id,
                    name: s.name,
                    kind: s.id.startsWith('screen:') ? 'screen' : 'window',
                    thumb: s.thumbnail ? s.thumbnail.toDataURL() : ''
                }));
                if (pickerWindow && !pickerWindow.isDestroyed()) {
                    pickerWindow.webContents.executeJavaScript('window.setSources(' + JSON.stringify(items) + ')');
                }
            });
            pickerWindow.on('closed', () => {
                pickerWindow = null;
                if (pendingDisplayCallback) {
                    const cb = pendingDisplayCallback;
                    pendingDisplayCallback = null;
                    cb({});
                }
            });
        }).catch(() => callback({}));
    });
});

ipcMain.on('pick-source', (event, sourceId) => {
    const cb = pendingDisplayCallback;
    pendingDisplayCallback = null;
    const source = sourceId ? capturedSources.find(s => s.id === sourceId) : null;
    closePickerWindow();
    if (cb) cb(source ? { video: source } : {});
});

// 单实例锁：重复双击时只激活已有窗口，避免端口冲突弹错
if (!app.requestSingleInstanceLock()) {
    app.quit();
    process.exit(0);
}
app.on('second-instance', () => {
    if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
    }
});

const HTTP_PORT = 12345;
const HTTPS_PORT = 12346;

function getLocalIP() {
    const interfaces = os.networkInterfaces();
    let bestIP = '127.0.0.1';

    for (const name of Object.keys(interfaces)) {
        const lowerName = name.toLowerCase();
        if (lowerName.includes('wsl') || lowerName.includes('virtual') ||
            lowerName.includes('vme') || lowerName.includes('vethernet') ||
            lowerName.includes('tailscale') || lowerName.includes('zerotier')) {
            continue;
        }

        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                if (iface.address.startsWith('192.168.')) return iface.address;
                bestIP = iface.address;
            }
        }
    }
    return bestIP;
}

const HOST_IP = getLocalIP();
const HTTP_URL = 'http://' + HOST_IP + ':' + HTTP_PORT;
const HTTPS_URL = 'https://' + HOST_IP + ':' + HTTPS_PORT;
const LOCAL_HTTPS_URL = 'https://127.0.0.1:' + HTTPS_PORT;

// 若系统开启了 HTTP 代理（如 Clash / VPN），把本机局域网 IP 追加到代理绕过列表，
// 否则浏览器访问 https://<本机IP>:12346 会被代理劫持导致打不开
function ensureProxyBypass(ip) {
    if (process.platform !== 'win32' || !ip || ip === '127.0.0.1') return;
    try {
        const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
        const readReg = (name) => {
            const out = execFileSync('reg', ['query', key, '/v', name], {
                encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
            });
            const m = out.match(new RegExp('^\\s*' + name + '\\s+REG_[A-Z_]+\\s+(.*)$', 'm'));
            return m ? m[1].trim() : '';
        };
        if (readReg('ProxyEnable') !== '1') return;
        const parts = readReg('ProxyOverride').split(';').map(s => s.trim()).filter(Boolean);
        const netPrefix = ip.split('.').slice(0, 2).join('.') + '.*';
        if (parts.includes(ip) || parts.includes(netPrefix)) return;
        parts.push(ip);
        execFileSync('reg', ['add', key, '/v', 'ProxyOverride', '/t', 'REG_SZ', '/d', parts.join(';'), '/f'], {
            windowsHide: true, stdio: 'ignore'
        });
        try {
            execFileSync('rundll32', ['wininet.dll,InternetSetOptionW', '0', '39', '0', '0'], {
                windowsHide: true, stdio: 'ignore'
            });
        } catch (e) { /* 忽略刷新通知失败 */ }
        console.log('已将本机 IP 加入代理绕过列表:', ip);
    } catch (e) {
        console.error('代理绕过设置失败:', e.message);
    }
}

// 生成本机 IP 对应的自签名证书（缓存到用户目录，避免每次重启重新生成）
function ensureCertificate(ip) {
    const dir = path.join(app.getPath('userData'), 'certs');
    fs.mkdirSync(dir, { recursive: true });
    const keyPath = path.join(dir, 'server.key');
    const certPath = path.join(dir, 'server.crt');
    const metaPath = path.join(dir, 'meta.json');
    try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (meta.ip === ip && fs.existsSync(keyPath) && fs.existsSync(certPath)) {
            return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
        }
    } catch (e) { /* 需要重新生成 */ }

    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = '01' + crypto.randomBytes(8).toString('hex');
    cert.validity.notBefore = new Date(Date.now() - 86400000);
    cert.validity.notAfter = new Date(Date.now() + 5 * 365 * 86400000);
    const attrs = [
        { name: 'commonName', value: ip },
        { name: 'organizationName', value: 'LAN Meeting' }
    ];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.setExtensions([
        { name: 'basicConstraints', cA: true },
        { name: 'keyUsage', keyCertSign: true, digitalSignature: true, keyEncipherment: true },
        { name: 'subjectAltName', altNames: [
            { type: 7, ip: ip },
            { type: 7, ip: '127.0.0.1' },
            { type: 2, value: 'localhost' }
        ]}
    ]);
    cert.sign(keys.privateKey, forge.md.sha256.create());

    const key = forge.pki.privateKeyToPem(keys.privateKey);
    const crt = forge.pki.certificateToPem(cert);
    fs.writeFileSync(keyPath, key);
    fs.writeFileSync(certPath, crt);
    fs.writeFileSync(metaPath, JSON.stringify({ ip: ip }));
    return { key: key, cert: crt };
}

let turnRelay = null;
let turnReady = Promise.resolve();

const webApp = express();
webApp.get('/ice-config', async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    let iceServers = [];
    try {
        if (!turnRelay) { try { await turnReady; } catch (e) { /* ignore */ } }
        if (turnRelay) {
            // 根据客户端实际访问使用的 Host 判断：局域网地址给内网中继；外部/映射地址给外部中继（并用该地址作为中继外部 IP）
            const rawHost = String(req.headers.host || '');
            let reqHost = rawHost;
            let reqPort = 0;
            const mm = rawHost.match(/^\[([^\]]+)\](?::(\d+))?$/) || rawHost.match(/^([^:]+)(?::(\d+))?$/);
            if (mm) { reqHost = mm[1]; reqPort = mm[2] ? parseInt(mm[2], 10) : 0; }
            const reqIp = await turnRelay.resolveHost(reqHost);
            const isLocalReq = isLocalAddress(reqHost) || isLocalAddress(reqIp);
            if (!isLocalReq && reqIp) turnRelay.noteExternalHost(reqIp, reqPort);
            iceServers = turnRelay.iceServers({ local: isLocalReq });
        }
    } catch (e) { /* ignore */ }
    res.json({ iceServers });
});
webApp.use(express.static(path.join(__dirname, 'public'), {
    etag: true,
    lastModified: true,
    setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache')
}));
const httpServer = http.createServer(webApp);
const httpWss = new WebSocket.Server({ server: httpServer });
signaling.attach(httpWss);

function onServerError(err) {
    console.error('服务启动失败:', err);
    const msg = err && err.code === 'EADDRINUSE'
        ? '端口 ' + (err.port || HTTP_PORT) + ' 已被占用。\n可能已有本程序在运行，或其他软件占用了 12345 / 12346 端口。\n请先关闭相关程序后重试。'
        : '服务启动失败：' + (err && err.message ? err.message : String(err));
    dialog.showErrorBox('局域网会议投屏助手', msg);
    app.quit();
}

function startServers() {
    httpServer.on('error', onServerError);
    httpServer.listen(HTTP_PORT, '0.0.0.0');

    // 浏览器调用 getDisplayMedia 需要安全上下文
    try {
        const tlsOptions = ensureCertificate(HOST_IP);
        const httpsServer = https.createServer(tlsOptions, webApp);
        httpsServer.on('error', onServerError);
        const httpsWss = new WebSocket.Server({ server: httpsServer });
        signaling.attach(httpsWss);
        httpsServer.listen(HTTPS_PORT, '0.0.0.0');
    } catch (e) {
        console.error('HTTPS 服务启动失败:', e);
    }
}

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1080,
        height: 720,
        minWidth: 900,
        minHeight: 600,
        title: '局域网会议投屏助手 · 控制台',
        icon: path.join(__dirname, 'build/icon.ico'),
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false
        }
    });

    mainWindow.loadFile(path.join(__dirname, 'public', 'index.html'));

    // MP4 转换期间阻止关闭窗口，避免留下不完整的视频文件
    mainWindow.on('close', (e) => {
        if (activeConversions > 0) {
            e.preventDefault();
            if (!mainWindow.isDestroyed()) {
                if (mainWindow.isMinimized()) mainWindow.restore();
                mainWindow.focus();
                mainWindow.webContents.send('recording-converting-notice');
            }
        }
    });

    mainWindow.webContents.on('did-finish-load', () => {
        mainWindow.webContents.executeJavaScript(`
            window.__MEETING_URL__ = ${JSON.stringify(HTTPS_URL)};
            window.__HTTPS_URL__ = ${JSON.stringify(HTTPS_URL)};
            window.__HTTP_URL__ = ${JSON.stringify(HTTP_URL)};
            window.__IS_ELECTRON__ = true;
        `);
    });
}

// 允许主窗口与参会页面使用麦克风/摄像头等本地媒体能力（仅本程序自身页面）
app.whenReady().then(() => {
    const allowedPermissions = new Set([
        'media', 'audioCapture', 'videoCapture', 'display-capture', 'fullscreen',
        'clipboard-read', 'clipboard-sanitized-write', 'pointerLock', 'speaker-selection'
    ]);
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
        callback(allowedPermissions.has(permission));
    });
    session.defaultSession.setPermissionCheckHandler((webContents, permission) => {
        return allowedPermissions.has(permission);
    });
    ensureProxyBypass(HOST_IP);
    // 启动内置 TURN/STUN 中继（跨路由器 / 跨网段 / NAT 时转发画面与语音）
    turnRelay = startTurnRelays({ hostIp: HOST_IP });
    turnReady = discoverExternalIp(1800).then((publicIp) => {
        if (turnRelay && publicIp) turnRelay.setPublicIp(publicIp);
        console.log('[turn] ready lan=' + (turnRelay && turnRelay.hasLan) + ' wan=' + (turnRelay && turnRelay.hasWan) + ' external=' + (turnRelay && turnRelay.publicIp));
    }).catch((e) => { /* 忽略，保留内网中继 */ });
    startServers();
    createWindow();
});

ipcMain.handle('get-meeting-url', () => HTTPS_URL);
ipcMain.handle('set-auto-capture-main-window', (event, on) => {
    autoCaptureMainWindow = !!on;
    return true;
});

// 用系统默认浏览器打开会议页面（程序窗口只作为控制台，本机参会走浏览器以支持共享系统音频）
function openMeetingInBrowser() {
    ensureProxyBypass(HOST_IP);
    try {
        shell.openExternal(HTTPS_URL);
        console.log('已用默认浏览器打开会议页面:', HTTPS_URL);
    } catch (e) {
        console.error('打开浏览器失败:', e.message);
    }
}
ipcMain.on('open-in-browser', () => openMeetingInBrowser());
ipcMain.on('open-local-browser', () => {
    try { shell.openExternal(LOCAL_HTTPS_URL); } catch (e) { /* ignore */ }
});

// 主持人本地录制：默认保存到执行者桌面，文件名用本地时间戳，可自行改位置
function makeRecordingName() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return '会议录制_' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
        '_' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.mp4';
}

ipcMain.handle('choose-recording-path', async () => {
    const result = await dialog.showSaveDialog(mainWindow, {
        title: '选择录屏保存位置',
        defaultPath: path.join(app.getPath('desktop'), makeRecordingName()),
        filters: [{ name: 'MP4 视频', extensions: ['mp4'] }]
    });
    return result.canceled ? null : result.filePath;
});

ipcMain.handle('init-recording-file', (event, filePath) => {
    fs.writeFileSync(filePath, Buffer.alloc(0));
    return true;
});

ipcMain.handle('append-recording-chunk', (event, filePath, chunk) => {
    fs.appendFileSync(filePath, Buffer.from(chunk));
    return true;
});

// 本地录制：MediaRecorder（Electron 28）只能输出 WebM/Opus，停止后用随包的 ffmpeg 转成通用 MP4（H.264 + AAC）
function findFfmpeg() {
    const exeDir = path.dirname(process.execPath);
    const candidates = [
        path.join(process.resourcesPath || '', 'ffmpeg.exe'),
        path.join(exeDir, 'ffmpeg.exe'),
        path.join(exeDir, 'resources', 'ffmpeg.exe')
    ];
    (process.env.PATH || '').split(path.delimiter).forEach(dir => { if (dir) candidates.push(path.join(dir, 'ffmpeg.exe')); });
    for (const p of candidates) {
        try { if (p && fs.existsSync(p)) return p; } catch (e) { /* ignore */ }
    }
    return null;
}

ipcMain.handle('recording-encoder-status', () => ({ available: !!findFfmpeg() }));

let activeConversions = 0;
let quitAfterConversions = false;

ipcMain.handle('finalize-recording', (event, opts) => {
    const webmPath = opts && opts.webmPath;
    const mp4Path = opts && opts.mp4Path;
    if (!webmPath || !mp4Path) return { ok: false, error: '参数无效' };
    if (!fs.existsSync(webmPath)) return { ok: false, error: '未找到录制临时文件' };
    const ffmpeg = findFfmpeg();
    if (!ffmpeg) return { ok: false, error: '未找到 ffmpeg.exe' };
    // 先写到临时文件，转换成功后再改名为目标 MP4：转换过程中/失败时目标路径不会留下半截文件
    const tmpMp4 = mp4Path + '.converting.mp4';
    try { if (fs.existsSync(tmpMp4)) fs.unlinkSync(tmpMp4); } catch (e) { /* ignore */ }
    activeConversions++;
    return new Promise((resolve) => {
        let finished = false;
        const finish = (result) => {
            if (finished) return;
            finished = true;
            activeConversions = Math.max(0, activeConversions - 1);
            resolve(result);
            if (activeConversions === 0 && quitAfterConversions) {
                quitAfterConversions = false;
                app.quit();
            }
        };
        const args = [
            '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
            '-i', webmPath,
            '-map', '0:v:0', '-map', '0:a:0?',
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
            '-max_muxing_queue_size', '4096',
            '-movflags', '+faststart',
            tmpMp4
        ];
        let p;
        try {
            p = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        } catch (e) {
            finish({ ok: false, error: e.message });
            return;
        }
        let err = '';
        p.stderr.on('data', (d) => { err += d.toString(); if (err.length > 4000) err = err.slice(-4000); });
        p.on('error', (e) => {
            try { if (fs.existsSync(tmpMp4)) fs.unlinkSync(tmpMp4); } catch (e2) { /* ignore */ }
            finish({ ok: false, error: e.message });
        });
        p.on('close', (code) => {
            if (code === 0) {
                try {
                    fs.renameSync(tmpMp4, mp4Path);
                    try { fs.unlinkSync(webmPath); } catch (e) { /* ignore */ }
                    finish({ ok: true });
                } catch (e) {
                    try { if (fs.existsSync(tmpMp4)) fs.unlinkSync(tmpMp4); } catch (e2) { /* ignore */ }
                    finish({ ok: false, error: '保存 MP4 文件失败：' + e.message });
                }
            } else {
                try { if (fs.existsSync(tmpMp4)) fs.unlinkSync(tmpMp4); } catch (e) { /* ignore */ }
                finish({ ok: false, error: (err.trim() || ('ffmpeg 退出码 ' + code)).slice(-600) });
            }
        });
    });
});
ipcMain.on('exit-app', () => app.quit());
app.on('before-quit', (e) => {
    if (activeConversions > 0) {
        e.preventDefault();
        quitAfterConversions = true;
        return;
    }
    if (turnRelay) {
        try { turnRelay.stop(); } catch (err) { /* ignore */ }
        turnRelay = null;
    }
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
