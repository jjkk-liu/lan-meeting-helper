const { ipcRenderer } = require('electron');

let localStream = null;
let peerConnections = {}; 
let ws;

const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const exitBtn = document.getElementById('exitBtn');
const localVideo = document.getElementById('localVideo');

ipcRenderer.on('server-url', (event, url) => {
    document.getElementById('url-display').innerText = url;
    ws = new WebSocket('ws://localhost:12345'); 
    ws.onmessage = handleSignalingMessage;
});

exitBtn.addEventListener('click', () => {
    stopCasting(); 
    ipcRenderer.send('exit-app');
});

function stopCasting() {
    if (localStream) {
        localStream.getTracks().forEach(track => track.stop()); 
        localStream = null;
    }
    localVideo.srcObject = null;
    localVideo.style.display = 'none';
    
    startBtn.innerText = '开始投屏 / 切换画面';
    startBtn.style.display = 'inline-block';
    stopBtn.style.display = 'none';

    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'stream-stopped' }));
    }

    for (let id in peerConnections) {
        peerConnections[id].close();
        delete peerConnections[id];
    }
}
stopBtn.addEventListener('click', stopCasting);

startBtn.addEventListener('click', async () => {
    const sourceId = await ipcRenderer.invoke('show-source-menu');
    if (!sourceId) return; 

    stopCasting(); 

    try {
        localStream = await navigator.mediaDevices.getUserMedia({
            audio: false, 
            video: {
                mandatory: {
                    chromeMediaSource: 'desktop',
                    chromeMediaSourceId: sourceId,
                    minWidth: 1920, 
                    minHeight: 1080,
                    minFrameRate: 30, 
                    maxFrameRate: 60
                }
            }
        });

        // 【核心优化 2：注入 ContentHint 文本模式】
        // 明确告诉 WebRTC 这是一个包含大量小字的画面，底层压缩算法会自动保护文字边缘，防止马赛克
        localStream.getVideoTracks().forEach(track => {
            track.contentHint = 'detail'; // 'detail' 代表注重细节和清晰度（适合代码、PPT）
        });

        localVideo.srcObject = localStream;
        localVideo.style.display = 'block';
        
        startBtn.innerText = "切换画面";
        stopBtn.style.display = 'inline-block';

        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'host-started' }));
        }
    } catch (e) {
        console.error('获取画面失败:', e);
        alert('无法获取画面，请重试');
    }
});

async function handleSignalingMessage(event) {
    const data = JSON.parse(event.data);

    if (data.type === 'viewer-left') {
        for (let viewerId in peerConnections) {
            let pc = peerConnections[viewerId];
            if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed' || pc.connectionState === 'closed') {
                pc.close(); 
                delete peerConnections[viewerId]; 
            }
        }
        return;
    }

    if (data.type === 'viewer-joined') {
        if (!localStream) return; 

        const viewerId = data.viewerId;
        const pc = new RTCPeerConnection({ iceServers: [] }); 
        peerConnections[viewerId] = pc;

        localStream.getTracks().forEach(track => {
            const sender = pc.addTrack(track, localStream);
            
            if (track.kind === 'video') {
                const parameters = sender.getParameters();
                if (!parameters.encodings) parameters.encodings = [{}];
                
                parameters.encodings[0].maxBitrate = 20000000; 
                // 【核心优化 3：提升网络优先级】
                // 在 Wi-Fi 拥堵时，优先保证投屏数据包不被丢弃
                parameters.encodings[0].networkPriority = 'high'; 
                
                parameters.degradationPreference = 'maintain-resolution'; 
                
                sender.setParameters(parameters).catch(e => console.error("设置编码参数失败:", e));
            }
        });

        pc.onicecandidate = (e) => {
            if (e.candidate) ws.send(JSON.stringify({ target: viewerId, type: 'candidate', candidate: e.candidate }));
        };

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        ws.send(JSON.stringify({ target: viewerId, type: 'offer', sdp: offer }));
    }

    if (data.type === 'answer' && peerConnections[data.sender]) {
        await peerConnections[data.sender].setRemoteDescription(new RTCSessionDescription(data.sdp));
    }
    if (data.type === 'candidate' && peerConnections[data.sender]) {
        await peerConnections[data.sender].addIceCandidate(new RTCIceCandidate(data.candidate));
    }
}