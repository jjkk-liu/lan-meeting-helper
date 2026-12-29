const WebSocket = require('ws');
const os = require('os');

// 判断连接是否来自运行本程序的这台电脑（回环地址，或通过本机局域网 IP 连回自己）
function isLocalConnection(ws) {
    let addr = '';
    try { addr = (ws._socket && ws._socket.remoteAddress) || ''; } catch (e) { /* ignore */ }
    addr = String(addr).replace(/^::ffff:/, '');
    if (!addr) return false;
    if (addr === '127.0.0.1' || addr === '::1') return true;
    try {
        const ifaces = os.networkInterfaces();
        for (const name of Object.keys(ifaces)) {
            for (const it of (ifaces[name] || [])) {
                if (it && it.address && String(it.address).replace(/^::ffff:/, '') === addr) return true;
            }
        }
    } catch (e) { /* ignore */ }
    return false;
}

// 会议状态（HTTP 与 HTTPS 信令服务共享同一状态）
// clients: ws -> { id, name }
const clients = new Map();
let nextUserId = 1;
let presenterId = null;
let presenterName = null;
const servers = [];

function allSockets() {
    const list = [];
    servers.forEach(wss => list.push(...Array.from(wss.clients)));
    return list;
}

function send(ws, obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(obj));
    }
}

function broadcast(obj, exceptWs) {
    allSockets().forEach((client) => {
        if (client !== exceptWs && client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify(obj));
        }
    });
}

function statePayload() {
    const all = Array.from(clients.values());
    return {
        // 控制台录制端（role=recorder）不出现在参会列表，但共享者和开麦者需要向它发送媒体流
        participants: all.filter(c => !c.recorder).map(c => ({ id: c.id, name: c.name, mic: !!c.mic, local: !!c.local })),
        recorders: all.filter(c => c.recorder).map(c => ({ id: c.id })),
        presenter: presenterId ? { id: presenterId, name: presenterName } : null
    };
}

function broadcastState() {
    broadcast(Object.assign({ type: 'state' }, statePayload()));
}

function findWsById(id) {
    for (const [ws, info] of clients.entries()) {
        if (info.id === id) return ws;
    }
    return null;
}

function releasePresenter(reason) {
    if (!presenterId) return;
    const oldId = presenterId;
    presenterId = null;
    presenterName = null;
    broadcast({ type: 'presenter-stopped', presenterId: oldId, reason: reason || 'stopped' });
}

function attach(wss) {
    servers.push(wss);
    wss.on('connection', (ws) => {
        let info = null;

        ws.on('message', (raw) => {
            let msg;
            try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
            if (!msg || typeof msg.type !== 'string') return;

            // 加入会议（必须提供名称）
            if (msg.type === 'join') {
                if (info) return;
                const isRecorder = msg.role === 'recorder';
                const name = isRecorder ? '控制台录制' : String(msg.name || '').trim().slice(0, 30);
                if (!name) {
                    send(ws, { type: 'join-error', message: '请输入参会名称' });
                    return;
                }
                info = { id: 'u' + (nextUserId++), name: name, mic: false, local: isLocalConnection(ws), recorder: isRecorder };
                clients.set(ws, info);
                send(ws, Object.assign({ type: 'joined', selfId: info.id, selfLocal: info.local, recorder: !!info.recorder }, statePayload()));
                broadcastState();
                return;
            }

            if (!info) return;

            // 录制端退出（控制台停止录制时发送；之后仍可重新以 recorder 身份加入）
            if (msg.type === 'leave') {
                const oldInfo = info;
                info = null;
                clients.delete(ws);
                if (presenterId === oldInfo.id) releasePresenter('stopped');
                broadcastState();
                return;
            }

            // 录制端不能申请共享 / 开麦
            if (info.recorder && (msg.type === 'request-share' || msg.type === 'mic-state' || msg.type === 'presenter-started')) {
                if (msg.type === 'request-share') send(ws, { type: 'share-denied', presenterName: presenterName });
                return;
            }

            // 申请互斥共享权（先占锁，避免两人同时抢）
            if (msg.type === 'request-share') {
                if (presenterId && presenterId !== info.id) {
                    send(ws, { type: 'share-denied', presenterName: presenterName });
                    return;
                }
                presenterId = info.id;
                presenterName = info.name;
                send(ws, { type: 'share-granted' });
                broadcastState();
                return;
            }

            // 已获得媒体流，正式开始推流
            if (msg.type === 'presenter-started') {
                if (presenterId !== info.id) {
                    send(ws, { type: 'stop-share' });
                    return;
                }
                broadcast({
                    type: 'presenter-started',
                    presenterId: info.id,
                    presenterName: info.name,
                    hasAudio: !!msg.hasAudio
                }, ws);
                return;
            }

            // 停止共享
            if (msg.type === 'stop-share') {
                if (presenterId === info.id) {
                    releasePresenter('stopped');
                    broadcastState();
                }
                return;
            }

            // 麦克风开/关状态，随参会列表广播给所有人
            if (msg.type === 'mic-state') {
                info.mic = !!msg.on;
                broadcastState();
                return;
            }

            // 麦克风语音的 WebRTC 信令（任意成员之间点对点纯音频连接）
            if (msg.type === 'mic-offer' || msg.type === 'mic-answer' || msg.type === 'mic-candidate') {
                const targetId = msg.target;
                if (!targetId || targetId === info.id) return;
                const targetWs = findWsById(targetId);
                if (!targetWs) return;
                const relay = { type: msg.type, sender: info.id, target: targetId };
                if (msg.sdp) relay.sdp = msg.sdp;
                if (msg.candidate) relay.candidate = msg.candidate;
                if (msg.chan === 'send' || msg.chan === 'recv') relay.chan = msg.chan;
                send(targetWs, relay);
                return;
            }

            // WebRTC 信令转发（强制校验发送者身份）
            if (msg.type === 'offer' || msg.type === 'answer' || msg.type === 'candidate') {
                const isPresenter = (presenterId === info.id);
                if (msg.type === 'offer' && !isPresenter) return;      // 仅共享者发起 offer
                if (msg.type === 'answer' && isPresenter) return;      // 仅观看者回复 answer
                const targetId = (msg.type === 'offer' || (msg.type === 'candidate' && isPresenter))
                    ? msg.target : presenterId;
                if (!targetId || targetId === info.id) return;
                const targetWs = findWsById(targetId);
                const relay = Object.assign({}, msg, { sender: info.id, target: targetId });
                send(targetWs, relay);
            }
        });

        ws.on('close', () => {
            if (!info) return;
            clients.delete(ws);
            if (presenterId === info.id) {
                releasePresenter('disconnected');
            }
            broadcastState();
        });
    });
}

module.exports = { attach };
