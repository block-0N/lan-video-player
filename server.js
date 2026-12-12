const express = require('express');
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

const app = express();
const ROOT = __dirname;

const CONFIG_PATH = path.join(__dirname, 'config.json');

let config = { port: 3000, videoDir: 'videos' };
try {
  const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
  config = { ...config, ...JSON.parse(raw) };
} catch (e) {
  console.warn('未找到或无法解析 config.json，使用默认配置');
}

const PORT = config.port || 3000;
// 相对路径基于项目根目录解析，绝对路径直接使用
const VIDEO_DIR = path.resolve(__dirname, config.videoDir || 'videos');
const TEMP_DIR = path.join(ROOT, 'temp');
const FFMPEG = path.join(ROOT, 'ffmpeg.exe');
const FFPROBE = path.join(ROOT, 'ffprobe.exe');

// 确保目录存在
if (!fs.existsSync(VIDEO_DIR)) fs.mkdirSync(VIDEO_DIR, { recursive: true });
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

// 启动前检查 ffmpeg / ffprobe
if (!fs.existsSync(FFMPEG) || !fs.existsSync(FFPROBE)) {
  console.error('缺少 ffmpeg.exe 或 ffprobe.exe，请放到项目根目录');
  process.exit(1);
}

app.use(express.static(path.join(ROOT, 'public')));
app.use('/temp', (req, res, next) => {
  const ext = path.extname(req.path).toLowerCase();
  if (ext === '.m3u8') {
    res.type('application/vnd.apple.mpegurl');
  } else if (ext === '.ts') {
    res.type('video/mp2t');
  }
  next();
}, express.static(TEMP_DIR));

// 缓存：相对路径 -> 编码（h264 / hevc / ...）
const codecCache = new Map();
// 转码状态：相对路径 -> 'pending' | 'done' | 'error'
const transcodeState = new Map();

const VIDEO_EXT = /\.(mp4|mkv|mov|webm)$/i;

// ---------- 工具函数 ----------

// 安全拼接：确保解析后的路径仍在 base 目录内
function safeJoin(base, name) {
  if (!name) return null;
  const full = path.resolve(base, name);
  const rel = path.relative(base, full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return full;
}

// 递归扫描视频目录，返回相对路径（统一用 / 分隔）
function walkDir(dir, baseDir = dir) {
  const result = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return result;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...walkDir(fullPath, baseDir));
    } else if (entry.isFile() && VIDEO_EXT.test(entry.name)) {
      const rel = path.relative(baseDir, fullPath).split(path.sep).join('/');
      result.push(rel);
    }
  }
  return result;
}

function probeCodec(filePath) {
  return new Promise((resolve) => {
    execFile(
      FFPROBE,
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=codec_name',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        filePath
      ],
      { timeout: 10000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve('unknown');
        resolve(stdout.trim().toLowerCase() || 'unknown');
      }
    );
  });
}

function getTranscodeState(name, codec) {
  if (codec === 'h264') return 'direct';
  const m3u8 = path.join(TEMP_DIR, name, 'index.m3u8');
  if (fs.existsSync(m3u8)) return 'ready';
  return transcodeState.get(name) || 'not_started';
}

// H.264：支持 Range 的流式返回
function streamFile(req, res, filePath) {
  const stat = fs.statSync(filePath);
  const range = req.headers.range;

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
    if (start >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': 'video/mp4'
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': stat.size,
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes'
    });
    fs.createReadStream(filePath).pipe(res);
  }
}

// ---------- 编码参数 ----------

function buildVideoArgs() {
  // 强制软编码，保证稳定性
  return ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23'];
}

// 启动 H.265 -> HLS(H.264+AAC) 转码
function startTranscode(name, filePath) {
  const outDir = safeJoin(TEMP_DIR, name);
  if (!outDir) {
    console.error(`[转码错误] 非法路径: ${name}`);
    transcodeState.set(name, 'error');
    return;
  }
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  const m3u8 = path.join(outDir, 'index.m3u8');
  const segPattern = path.join(outDir, 'seg_%03d.ts');

  transcodeState.set(name, 'pending');
  console.log(`[转码开始] ${name}`);

  const args = [
    '-y',
    '-hwaccel', 'auto',
    '-i', filePath,
    ...buildVideoArgs(),
    '-pix_fmt', 'yuv420p',

    // 强制关键帧与 HLS 分片对齐
    '-force_key_frames', 'expr:gte(t,n_forced*2)',
    '-sc_threshold', '0',
    '-g', '48',
    '-keyint_min', '48',

    // 音频时间戳归零，避免 hls.js bufferAppend 卡住
    '-avoid_negative_ts', 'make_zero',

    '-c:a', 'aac',
    '-profile:a', 'aac_low',
    '-b:a', '128k',

    '-f', 'hls',
    '-hls_time', '2',
    '-hls_list_size', '0',
    '-hls_flags', 'independent_segments',
    '-hls_segment_filename', segPattern,
    m3u8
  ];

  const ff = spawn(FFMPEG, args, { windowsHide: true });

  ff.stderr.on('data', () => { });

  ff.on('error', (err) => {
    console.error(`[转码错误] ${name}:`, err.message);
    transcodeState.set(name, 'error');
  });

  ff.on('close', (code) => {
    if (code === 0 && fs.existsSync(m3u8)) {
      console.log(`[转码完成] ${name}`);
      transcodeState.set(name, 'done');
    } else {
      console.error(`[转码失败] ${name}, 退出码 ${code}`);
      transcodeState.set(name, 'error');
    }
  });
}

// ---------- 接口 ----------

// 1) 视频列表（含编码与转码状态），支持子目录
app.get('/api/videos', async (req, res) => {
  try {
    const files = walkDir(VIDEO_DIR);
    const videos = [];
    for (const name of files) {
      let codec = codecCache.get(name);
      if (!codec) {
        codec = await probeCodec(path.join(VIDEO_DIR, name));
        codecCache.set(name, codec);
      }
      videos.push({
        name,
        codec,
        status: getTranscodeState(name, codec),
        url: `/api/video/${encodeURIComponent(name)}`
      });
    }
    res.json(videos);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 2) 播放入口：H.264 直接流式；其他触发转码并返回 202
app.get('/api/video/:name', async (req, res) => {
  const name = decodeURIComponent(req.params.name);
  const filePath = safeJoin(VIDEO_DIR, name);
  if (!filePath || !fs.existsSync(filePath)) return res.status(404).send('视频不存在');

  let codec = codecCache.get(name);
  if (!codec) {
    codec = await probeCodec(filePath);
    codecCache.set(name, codec);
  }

  if (codec === 'h264') {
    return streamFile(req, res, filePath);
  }

  // 非 H.264：确保转码已开始
  const tempPath = safeJoin(TEMP_DIR, name);
  if (!tempPath) return res.status(400).send('非法路径');
  const m3u8 = path.join(tempPath, 'index.m3u8');
  if (!fs.existsSync(m3u8)) {
    const s = transcodeState.get(name);
    if (s !== 'pending') startTranscode(name, filePath);
  }
  res.status(202).json({ status: 'transcoding', name });
});

// 3) 转码状态查询：就绪后返回 HLS 地址
app.get('/api/status/:name', (req, res) => {
  const name = decodeURIComponent(req.params.name);
  const tempPath = safeJoin(TEMP_DIR, name);
  if (!tempPath) return res.status(400).json({ status: 'error' });
  const m3u8 = path.join(tempPath, 'index.m3u8');

  if (fs.existsSync(m3u8)) {
    return res.json({
      status: 'ready',
      url: `/temp/${encodeURIComponent(name)}/index.m3u8`
    });
  }
  const s = transcodeState.get(name) || 'not_started';
  res.json({ status: s });
});

// ---------- 启动 ----------
app.listen(PORT, '0.0.0.0', () => {
  console.log(`服务已启动: http://localhost:${PORT}`);
  console.log(`视频目录: ${VIDEO_DIR}`);
  console.log(`局域网访问: http://<本机IP>:${PORT}`);
});