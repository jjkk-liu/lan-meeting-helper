// 内置 TURN/STUN 中继：解决跨路由器 / 跨网段 / NAT 下 WebRTC 直连失败（画面、语音都走这里转发）
const dgram = require('dgram');
const crypto = require('crypto');
const os = require('os');
const net = require('net');
const dns = require('dns');
const Turn = require('node-turn');

const LAN_TURN_PORT = 12347;
// 外部中继控制端口复用 HTTPS 端口号（UDP 12346；HTTPS 用的是 TCP 12346，互不冲突），
// 这样路由器已有的「外网端口 -> 内网 12346 TCP&UDP」映射可直接复用
const WAN_TURN_PORT = 12346;
const PUBLIC_STUN_URLS = [
    'stun:stun.chat.bilibili.com:3478',
    'stun:stun.miwifi.com:3478',
    'stun:stun.qq.com:3478',
    'stun:stun.cloudflare.com:3478'
];
const STUN_PROBE_HOSTS = [
    ['stun.chat.bilibili.com', 3478],
    ['stun.miwifi.com', 3478],
    ['stun.qq.com', 3478],
    ['stun.cloudflare.com', 3478]
];

function isPrivateIp(ip) {
    if (!ip) return true;
    return /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip) || /^127\./.test(ip) || ip === '0.0.0.0';
}

function isLocalAddress(ip) {
    if (!ip) return false;
    const a = String(ip).replace(/^::ffff:/, '');
    if (a === '127.0.0.1' || a === '::1' || a === 'localhost') return true;
    try {
        const ifaces = os.networkInterfaces();
        for (const name of Object.keys(ifaces)) {
            for (const it of (ifaces[name] || [])) {
                if (it && it.address && String(it.address).replace(/^::ffff:/, '') === a) return true;
            }
        }
    } catch (e) { /* ignore */ }
    return false;
}

// 发送 STUN Binding 请求，拿到本机出口公网 IP（仅作为无法从访问请求得知外部地址时的兜底）
function stunQuery(host, port, timeoutMs) {
    return new Promise((resolve) => {
        const req = Buffer.alloc(20);
        req.writeUInt16BE(0x0001, 0);
        req.writeUInt32BE(0x2112A442, 4);
        for (let i = 8; i < 20; i++) req[i] = Math.floor(Math.random() * 256);
        const sock = dgram.createSocket('udp4');
        let done = false;
        const finish = (val) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { sock.close(); } catch (e) { /* ignore */ }
            resolve(val);
        };
        const timer = setTimeout(() => finish(null), timeoutMs);
        sock.on('error', () => finish(null));
        sock.on('message', (msg) => {
            try {
                if (msg.length < 20 || msg.readUInt16BE(0) !== 0x0101) return finish(null);
                let off = 20;
                while (off + 4 <= msg.length) {
                    const type = msg.readUInt16BE(off);
                    const len = msg.readUInt16BE(off + 2);
                    const v = msg.subarray(off + 4, off + 4 + len);
                    if ((type === 0x0020 || type === 0x0001) && len >= 8) {
                        const fam = v[1];
                        if (fam === 1) {
                            let ip;
                            if (type === 0x0020) {
                                ip = [0, 1, 2, 3].map(i => v[4 + i] ^ req[4 + i]).join('.');
                            } else {
                                ip = [0, 1, 2, 3].map(i => v[4 + i]).join('.');
                            }
                            return finish(ip);
                        }
                    }
                    off += 4 + len + ((4 - (len % 4)) % 4);
                }
                finish(null);
            } catch (e) { finish(null); }
        });
        try {
            sock.send(req, port, host, (err) => { if (err) finish(null); });
        } catch (e) { finish(null); }
    });
}

async function discoverExternalIp(totalTimeoutMs) {
    const deadline = Date.now() + (totalTimeoutMs || 1800);
    const per = Math.max(500, Math.min(1200, totalTimeoutMs || 1200));
    for (const [host, port] of STUN_PROBE_HOSTS) {
        const left = deadline - Date.now();
        if (left <= 200) break;
        const ip = await stunQuery(host, port, Math.min(per, left));
        if (ip && !isPrivateIp(ip)) return ip;
    }
    return null;
}

function createTurnInstance(cfg) {
    try {
        const srv = new Turn({
            authMech: 'long-term',
            credentials: { [cfg.username]: cfg.credential },
            realm: 'lan-meeting',
            listeningIps: [cfg.hostIp],
            relayIps: [cfg.hostIp],
            listeningPort: cfg.port,
            minPort: cfg.minPort,
            maxPort: cfg.maxPort,
            externalIps: cfg.publicIp ? { [cfg.hostIp]: cfg.publicIp } : null,
            debugLevel: 'OFF',
            debug: () => {}
        });
        srv.start();
        console.log('[turn] listening udp/' + cfg.port + (cfg.publicIp ? ' external=' + cfg.publicIp : ''));
        return srv;
    } catch (e) {
        console.error('[turn] 启动失败 port=' + cfg.port + ':', e && e.message);
        return null;
    }
}

// 启动内置中继：
//  - LAN 实例（12347）给同局域网/多级路由内网使用，中继地址为 192.168.x.x
//  - WAN 实例（12348）给通过外部地址访问的客户端使用，中继地址为「客户端实际访问本程序用的地址」
//    （例如路由器把外部地址 10.114.61.173 映射过来时，就用 10.114.61.173，而不是 STUN 探测到的公网出口）
function startTurnRelays(opts) {
    const hostIp = opts.hostIp;
    const username = opts.username || 'lanmeet';
    const credential = opts.credential || crypto.randomBytes(12).toString('hex');
    let lan = null;
    let wan = null;
    let wanExternal = null;
    let wanExternalPort = WAN_TURN_PORT;
    let preferredExternal = null; // 由 /ice-config 请求的 Host 学到的“客户端访问地址”
    let publicIp = null;          // STUN 探测到的出口公网 IP（兜底）

    function ensureWan(ip) {
        if (!ip || ip === hostIp) return;
        if (wan && wanExternal === ip) return;
        if (wan) {
            try { wan.stop(); } catch (e) { /* ignore */ }
            wan = null;
            wanExternal = null;
        }
        wan = createTurnInstance({
            hostIp,
            port: WAN_TURN_PORT,
            minPort: 50100,
            maxPort: 50199,
            username,
            credential,
            publicIp: ip
        });
        if (wan) wanExternal = ip;
    }

    lan = createTurnInstance({
        hostIp, port: LAN_TURN_PORT, minPort: 50000, maxPort: 50099,
        username, credential, publicIp: null
    });

    return {
        hostIp,
        username,
        credential,
        lanPort: LAN_TURN_PORT,
        wanPort: WAN_TURN_PORT,
        get hasLan() { return !!lan; },
        get hasWan() { return !!wan; },
        get publicIp() { return wanExternal || publicIp; },
        get externalAccessIp() { return wanExternal; },
        setPublicIp(ip) {
            // 仅记录 STUN 探测到的公网出口 IP；WAN 中继实例等真正收到外部 /ice-config 请求时，
            // 用客户端实际访问的地址来启动（避免地址不一致和重复重启端口）
            publicIp = ip;
        },
        async resolveHost(host) {
            if (!host) return null;
            let h = String(host).trim();
            if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
            if (net.isIP(h)) return h;
            try {
                const r = await dns.promises.lookup(h);
                return r && r.address ? r.address : null;
            } catch (e) { return null; }
        },
        // 外部客户端通过某个地址访问本程序（/ice-config 的 Host）时调用：以该地址作为 WAN 中继的外部地址
        noteExternalHost(ip, port) {
            if (!ip || !net.isIP(ip) || isLocalAddress(ip)) return;
            preferredExternal = ip;
            if (port && port > 0 && port < 65536) wanExternalPort = port;
            ensureWan(ip);
        },
        iceServers(opts) {
            const local = !opts || opts.local !== false;
            const list = [];
            if (local && lan) {
                list.push({
                    urls: ['turn:' + hostIp + ':' + LAN_TURN_PORT + '?transport=udp'],
                    username, credential
                });
                list.push({ urls: ['stun:' + hostIp + ':' + LAN_TURN_PORT] });
            }
            const ext = wanExternal || publicIp;
            if (wan && ext) {
                const extPort = wanExternal ? wanExternalPort : WAN_TURN_PORT;
                list.push({
                    urls: ['turn:' + ext + ':' + extPort + '?transport=udp'],
                    username, credential
                });
            }
            PUBLIC_STUN_URLS.forEach((u) => list.push({ urls: [u] }));
            return list;
        },
        stop() {
            if (lan) { try { lan.stop(); } catch (e) { /* ignore */ } lan = null; }
            if (wan) { try { wan.stop(); } catch (e) { /* ignore */ } wan = null; wanExternal = null; }
        }
    };
}

module.exports = { startTurnRelays, discoverExternalIp, isLocalAddress, LAN_TURN_PORT, WAN_TURN_PORT };
