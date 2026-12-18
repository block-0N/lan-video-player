const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, spawn } = require('child_process');

const app = express();
const ROOT = __dirname;

// ---------- 数据目录（用户可写） ----------
// ---------- 数据目录：便携模式 vs 安装模式 ----------
const PORTABLE_MARKER = path.join(__dirname, 'portable.txt');
const IS_PORTABLE = fs.existsSync(PORTABLE_MARKER);

const DATA_DIR = IS_PORTABLE
  ? path.join(__dirname, 'data')
  : path.join(os.homedir(), 'Documents', 'lan-video-player');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- 配置 ----------
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const LEGACY_CONFIG = path.join(__dirname, 'config.json');

let config = { port: 3000, videoDir: 'videos' };
try {
  let raw = null;
  if (fs.existsSync(CONFIG_PATH)) {
    raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
  } else if (fs.existsSync(LEGACY_CONFIG)) {
    raw = fs.readFileSync(LEGACY_CONFIG, 'utf-8');
    fs.writeFileSync(CONFIG_PATH, raw, 'utf-8');
  }
  if (raw) config = { ...config, ...JSON.parse(raw) };
} catch (e) {
  console.warn('读取 config.json 失败，使用默认配置:', e.message);
}

const PORT = config.port || 3000;
const VIDEO_DIR = path.isAbsolute(config.videoDir)
  ? config.videoDir
  : path.join(DATA_DIR, config.videoDir || 'videos');
const TEMP_DIR = config.tempDir
  ? path.resolve(config.tempDir)
  : path.join(DATA_DIR, 'temp');
const FFMPEG = path.join(ROOT, 'ffmpeg.exe');
const FFPROBE = path.join(ROOT, 'ffprobe.exe');

if (!fs.existsSync(VIDEO_DIR)) fs.mkdirSync(VIDEO_DIR, { recursive: true });
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

if (!fs.existsSync(FFMPEG) || !fs.existsSync(FFPROBE)) {
  console.error('缺少 ffmpeg.exe 或 ffprobe.exe，请放到项目根目录');
  process.exit(1);
}

// ---------- 静态服务 ----------
app.use(express.static(path.join(ROOT, 'public')));
app.use('/temp', (req, res, next) => {
  const ext = path.extname(req.path).toLowerCase();
  if (ext === '.m3u8') res.type('application/vnd.apple.mpegurl');
  else if (ext === '.ts') res.type('video/mp2t');
  next();
}, express.static(TEMP_DIR));

// ---------- 编码 / 时长缓存（持久化） ----------
const CODEC_CACHE_PATH = path.join(DATA_DIR, 'codec-cache.json');
let codecCache = {}; // name -> { codec, duration, mtime, size }
try {
  if (fs.existsSync(CODEC_CACHE_PATH)) {
    codecCache = JSON.parse(fs.readFileSync(CODEC_CACHE_PATH, 'utf-8'));
  }
} catch (e) {
  console.warn('读取编码缓存失败:', e.message);
}

let codecCacheTimer = null;
function scheduleSaveCodecCache() {
  if (codecCacheTimer) clearTimeout(codecCacheTimer);
  codecCacheTimer = setTimeout(() => {
    try {
      fs.writeFileSync(CODEC_CACHE_PATH, JSON.stringify(codecCache), 'utf-8');
    } catch (e) {
      console.warn('写入编码缓存失败:', e.message);
    }
  }, 1000);
}

const transcodeState = new Map();    // name -> 'pending' | 'done' | 'error'
const transcodeProgress = new Map(); // name -> 0-100

const VIDEO_EXT = /\.(mp4|mkv|mov|webm)$/i;

// ---------- 工具函数 ----------
function safeJoin(base, name) {
  if (!name) return null;
  const full = path.resolve(base, name);
  const rel = path.relative(base, full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return full;
}

function walkDir(dir, baseDir = dir) {
  const result = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    console.error(`[walkDir] 读取失败: ${dir}`, e.message);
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

function probeMedia(filePath) {
  return new Promise((resolve) => {
    execFile(FFPROBE, [
      '-v', 'error',
      '-show_entries', 'stream=codec_name:format=duration',
      '-of', 'json',
      filePath
    ], { timeout: 10000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve({ codec: 'unknown', duration: 0 });
      try {
        const data = JSON.parse(stdout);
        const codec = ((data.streams && data.streams[0] && data.streams[0].codec_name) || 'unknown').toLowerCase();
        const duration = parseFloat(data.format && data.format.duration) || 0;
        resolve({ codec, duration });
      } catch {
        resolve({ codec: 'unknown', duration: 0 });
      }
    });
  });
}

async function getCodecCached(name, filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { codec: 'unknown', duration: 0 };
  }
  const cached = codecCache[name];
  if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) {
    return { codec: cached.codec, duration: cached.duration || 0 };
  }
  const { codec, duration } = await probeMedia(filePath);
  codecCache[name] = { codec, duration, mtime: stat.mtimeMs, size: stat.size };
  scheduleSaveCodecCache();
  return { codec, duration };
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

// 边转边播：m3u8 存在即认为可播；是否完成由 transcodeState 区分
function isTranscodeReady(name) {
  const tempPath = safeJoin(TEMP_DIR, name);
  if (!tempPath) return false;
  return fs.existsSync(path.join(tempPath, 'index.m3u8'));
}

function isTranscodeDone(name) {
  if (transcodeState.get(name) === 'done') return true;
  const tempPath = safeJoin(TEMP_DIR, name);
  if (!tempPath) return false;
  const m3u8 = path.join(tempPath, 'index.m3u8');
  if (!fs.existsSync(m3u8)) return false;
  try {
    return fs.readFileSync(m3u8, 'utf-8').includes('#EXT-X-ENDLIST');
  } catch {
    return false;
  }
}

function getTranscodeState(name, codec) {
  if (codec === 'h264') return 'direct';
  if (isTranscodeDone(name)) return 'done';
  if (isTranscodeReady(name)) return 'playing';
  return transcodeState.get(name) || 'not_started';
}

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

// ---------- 编码参数（速度优先） ----------
function buildVideoArgs() {
  return [
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-crf', '28',
    '-tune', 'zerolatency',
    '-threads', '0'
  ];
}

// ---------- 边转边播 ----------
function startTranscode(name, filePath, totalDuration) {
  const outDir = safeJoin(TEMP_DIR, name);
  if (!outDir) {
    transcodeState.set(name, 'error');
    return;
  }
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  // 清掉旧产物，避免半成品干扰
  for (const f of fs.readdirSync(outDir)) {
    try { fs.unlinkSync(path.join(outDir, f)); } catch { }
  }

  const m3u8 = path.join(outDir, 'index.m3u8');
  const segPattern = path.join(outDir, 'seg_%03d.ts');

  transcodeState.set(name, 'pending');
  transcodeProgress.set(name, 0);
  console.log(`[转码开始] ${name} (时长 ${totalDuration.toFixed(1)}s)`);

  const args = [
    '-y',
    '-fflags', '+genpts',
    '-i', filePath,
    ...buildVideoArgs(),
    '-pix_fmt', 'yuv420p',
    '-force_key_frames', 'expr:gte(t,n_forced*2)',
    '-sc_threshold', '0',
    '-g', '48',
    '-keyint_min', '48',
    '-avoid_negative_ts', 'make_zero',
    '-c:a', 'aac',
    '-profile:a', 'aac_low',
    '-b:a', '128k',
    '-ar', '44100',
    '-f', 'hls',
    '-hls_time', '2',
    '-hls_list_size', '0',
    '-hls_flags', 'independent_segments',
    '-hls_segment_filename', segPattern,
    m3u8
  ];

  const ff = spawn(FFMPEG, args, { windowsHide: true });

  ff.stderr.on('data', (d) => {
    const text = d.toString();
    // 打印关键进度行
    if (text.includes('time=') || text.includes('Error') || text.includes('error')) {
      process.stdout.write(text);
    }
    const m = text.match(/time=(\d+):(\d+):(\d+\.\d+)/);
    if (m && totalDuration > 0) {
      const sec = (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
      const pct = Math.min(99, Math.round((sec / totalDuration) * 100));
      transcodeProgress.set(name, pct);
    }
  });

  ff.on('error', (err) => {
    console.error(`[转码错误] ${name}:`, err.message);
    transcodeState.set(name, 'error');
  });

  ff.on('close', (code) => {
    if (code === 0 && fs.existsSync(m3u8)) {
      console.log(`[转码完成] ${name}`);
      transcodeState.set(name, 'done');
      transcodeProgress.set(name, 100);
    } else {
      console.error(`[转码失败] ${name}, 退出码 ${code}`);
      transcodeState.set(name, 'error');
    }
  });
}

// ---------- 接口 ----------
app.get('/api/videos', async (req, res) => {
  try {
    const files = walkDir(VIDEO_DIR);
    const videos = await mapWithConcurrency(files, 8, async (name) => {
      const { codec } = await getCodecCached(name, path.join(VIDEO_DIR, name));
      return {
        name,
        codec,
        status: getTranscodeState(name, codec),
        url: `/api/video/${encodeURIComponent(name)}`
      };
    });
    res.json(videos);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/video/:name', async (req, res) => {
  const name = decodeURIComponent(req.params.name);
  const filePath = safeJoin(VIDEO_DIR, name);
  if (!filePath || !fs.existsSync(filePath)) return res.status(404).send('视频不存在');

  const { codec, duration } = await getCodecCached(name, filePath);

  if (codec === 'h264') {
    return streamFile(req, res, filePath);
  }

  // H.265：触发转码（如果还没开始）
  if (!isTranscodeReady(name)) {
    const s = transcodeState.get(name);
    if (s !== 'pending') startTranscode(name, filePath, duration);
  }
  res.status(202).json({ status: 'transcoding', name });
});

app.get('/api/status/:name', (req, res) => {
  const name = decodeURIComponent(req.params.name);
  const tempPath = safeJoin(TEMP_DIR, name);
  if (!tempPath) return res.status(400).json({ status: 'error' });

  const cached = codecCache[name];
  const duration = cached ? cached.duration || 0 : 0;
  const progress = transcodeProgress.get(name) || 0;
  const done = isTranscodeDone(name);

  if (isTranscodeReady(name)) {
    return res.json({
      status: done ? 'done' : 'playing',
      url: `/temp/${encodeURIComponent(name)}/index.m3u8`,
      duration,
      progress: done ? 100 : progress
    });
  }

  const s = transcodeState.get(name) || 'not_started';
  res.json({ status: s, progress, duration });
});

// ---------- 启动 ----------
app.listen(PORT, '0.0.0.0', () => {
  console.log(`服务已启动: http://localhost:${PORT}`);
  console.log(`运行模式: ${IS_PORTABLE ? '便携模式（U 盘）' : '安装模式'}`);
  console.log(`数据目录: ${DATA_DIR}`);
  console.log(`视频目录: ${VIDEO_DIR}`);
  console.log(`配置文件: ${CONFIG_PATH}`);
  console.log(`局域网访问: http://<本机IP>:${PORT}`);
});