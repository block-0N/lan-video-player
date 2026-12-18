const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'release', 'portable');

// 1. 先构建 bundle.js
execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });

// 2. 清空并创建输出目录
if (fs.existsSync(OUT)) fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// 3. 复制文件
const files = ['node.exe', 'bundle.js', 'ffmpeg.exe', 'ffprobe.exe', 'config.json'];
for (const f of files) {
  const src = path.join(ROOT, f);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(OUT, f));
}

// 4. 复制 public 目录
fs.cpSync(path.join(ROOT, 'public'), path.join(OUT, 'public'), { recursive: true });

// 5. 创建便携标记
fs.writeFileSync(path.join(OUT, 'portable.txt'), 'portable mode\n');

// 6. 创建启动脚本
fs.writeFileSync(path.join(OUT, '启动.bat'),
  '@echo off\r\n' +
  'cd /d %~dp0\r\n' +
  'title 局域网视频播放器（便携版）\r\n' +
  'echo 正在启动局域网视频播放器...\r\n' +
  'echo.\r\n' +
  'echo 数据目录在本文件夹的 data 子目录下，可随 U 盘移动。\r\n' +
  'echo 关闭此窗口即停止服务。\r\n' +
  'echo.\r\n' +
  'node.exe bundle.js\r\n' +
  'pause\r\n'
);

console.log('便携版已生成: ' + OUT);